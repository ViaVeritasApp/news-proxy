import http from 'node:http';
import net from 'node:net';
import { HttpProxyAgent } from 'http-proxy-agent';
import { Proxies, Proxy } from '../proxies.js';
import { assertHost, checkedLookup, isRefusal, RefusedDestination } from '../destination.js';
import { environment } from '../environment.js';
import { debug } from '../log.js';

// A forward proxy on loopback that one browser request's traffic goes through: every
// connection the page makes (navigations, redirects, subresources, popups, workers,
// websockets) has its destination checked when it is opened, and the upstream proxy's
// credentials are added here, so the browser never holds them.
export interface Egress {
    server: string;
    refused(hostname: string): boolean;
    close(): Promise<void>;
}

// WebRTC's UDP would leave without the proxy.
export const BROWSER_ARGS = ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'];

const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

const MAX_PROXY_RESPONSE_HEAD = 16 * 1024;

const directAgent = new http.Agent({ lookup: checkedLookup });

const bare = (hostname: string) => hostname.replace(/^\[|\]$/g, '').toLowerCase();

const withDeadline = (socket: net.Socket, reject: (err: Error) => void) => {
    socket.setTimeout(environment.NAV_TIMEOUT, () => {
        socket.destroy();
        reject(new Error('connect timed out'));
    });
};

const connectDirect = (hostname: string, port: number): Promise<net.Socket> =>
    new Promise((resolve, reject) => {
        const socket = net.connect({ host: hostname, port, lookup: checkedLookup });
        withDeadline(socket, reject);
        socket.once('error', reject);
        socket.once('connect', () => {
            socket.setTimeout(0);
            socket.off('error', reject);
            resolve(socket);
        });
    });

const connectThrough = (upstream: Proxy, authority: string): Promise<net.Socket> =>
    new Promise((resolve, reject) => {
        const socket = net.connect({ host: upstream.host, port: upstream.port });
        withDeadline(socket, reject);
        socket.once('error', reject);

        let head = Buffer.alloc(0);
        const onData = (chunk: Buffer) => {
            head = Buffer.concat([head, chunk]);
            const end = head.indexOf('\r\n\r\n');
            if (end === -1) {
                if (head.length > MAX_PROXY_RESPONSE_HEAD) {
                    socket.destroy();
                    reject(new Error('upstream proxy sent an oversized response'));
                }
                return;
            }
            socket.off('data', onData);
            const status = /^HTTP\/1\.[01] (\d{3})/.exec(head.subarray(0, end).toString('latin1'))?.[1];
            if (status !== '200') {
                socket.destroy();
                reject(new Error(`upstream proxy answered ${status ?? 'garbage'}`));
                return;
            }
            const rest = head.subarray(end + 4);
            if (rest.length) socket.unshift(rest);
            socket.setTimeout(0);
            socket.off('error', reject);
            resolve(socket);
        };
        socket.on('data', onData);

        const auth = upstream.auth
            ? `Proxy-Authorization: Basic ${Buffer.from(`${upstream.auth.username}:${upstream.auth.password}`).toString('base64')}\r\n`
            : '';
        socket.once('connect', () => socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth}\r\n`));
    });

export const openEgress = async (upstream: Proxy | undefined): Promise<Egress> => {
    const refusedHosts = new Set<string>();
    const sockets = new Set<net.Socket>();
    const track = (socket: net.Socket) => {
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
        return socket;
    };
    const failed = (hostname: string, err: unknown): boolean => {
        if (!isRefusal(err)) {
            debug(`egress: ${hostname} failed — ${err instanceof Error ? err.message : err}`);
            return false;
        }
        refusedHosts.add(bare(hostname));
        debug(`egress: refused ${hostname}`);
        return true;
    };

    const server = http.createServer(async (req, res) => {
        let target: URL | undefined;
        try {
            target = new URL(req.url ?? '');
            if (target.protocol !== 'http:') throw new RefusedDestination(target.protocol);
            await assertHost(target.hostname);

            const headers = { ...req.headers };
            for (const name of HOP_BY_HOP) delete headers[name];

            const outgoing = http.request(target, {
                method: req.method,
                headers,
                agent: upstream ? new HttpProxyAgent(Proxies.toProxyUrl(upstream)) : directAgent,
                timeout: environment.NAV_TIMEOUT,
            });
            outgoing.on('response', incoming => {
                const responseHeaders = { ...incoming.headers };
                delete responseHeaders['connection'];
                delete responseHeaders['keep-alive'];
                res.writeHead(incoming.statusCode ?? 502, responseHeaders);
                incoming.pipe(res);
            });
            outgoing.on('timeout', () => outgoing.destroy(new Error('timed out')));
            res.once('close', () => outgoing.destroy());
            outgoing.on('error', err => {
                const refused = failed(target?.hostname ?? '', err);
                if (!res.headersSent) res.writeHead(refused ? 403 : 502).end();
                else res.destroy();
            });
            req.pipe(outgoing);
        } catch (err: unknown) {
            const refused = failed(target?.hostname ?? '', err);
            res.writeHead(refused ? 403 : 400).end();
        }
    });

    server.on('connection', track);

    server.on('connect', (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
        track(client);
        const authority = req.url ?? '';
        let hostname = '';
        let port = 443;
        try {
            const parsed = new URL(`http://${authority}`);
            hostname = parsed.hostname;
            port = parsed.port ? Number(parsed.port) : 443;
        } catch {
            client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
            return;
        }

        assertHost(hostname)
            .then(() => upstream ? connectThrough(upstream, authority) : connectDirect(bare(hostname), port))
            .then(remote => {
                track(remote);
                if (client.destroyed) return remote.destroy();
                client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
                if (head.length) remote.write(head);
                remote.on('error', () => client.destroy());
                client.on('error', () => remote.destroy());
                remote.once('close', () => client.destroy());
                client.once('close', () => remote.destroy());
                remote.pipe(client);
                client.pipe(remote);
            })
            .catch((err: unknown) => {
                const refused = failed(hostname, err);
                if (!client.destroyed) client.end(`HTTP/1.1 ${refused ? '403 Forbidden' : '502 Bad Gateway'}\r\n\r\n`);
            });
    });

    // Chrome tunnels websockets with CONNECT; an upgrade here is not one of its requests.
    server.on('upgrade', (_req: http.IncomingMessage, socket: net.Socket) => socket.destroy());

    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            resolve();
        });
    });
    const { port } = server.address() as net.AddressInfo;

    return {
        server: `http://127.0.0.1:${port}`,
        refused: (hostname: string) => refusedHosts.has(bare(hostname)),
        close: () => new Promise<void>(resolve => {
            server.close(() => resolve());
            for (const socket of sockets) socket.destroy();
        }),
    };
};
