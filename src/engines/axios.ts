import http from 'node:http';
import https from 'node:https';
import axios, { AxiosResponse } from 'axios';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { Proxies, Proxy } from '../proxies.js';
import { isChallenge, isHardBlock } from '../cloudflare.js';
import { debug, redact } from '../log.js';
import { FetchOutcome, FetchRequest, RequestEngine } from './types.js';
import { environment } from '../environment.js';
import { checkDestination, checkedLookup, isRefusal } from '../destination.js';
import { CROSS_ORIGIN_SAFE } from './headers.js';
import { createGate } from './gate.js';

const MAX_REDIRECTS = 20;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

const gate = createGate('axios', environment.AXIOS_CONCURRENCY, environment.AXIOS_QUEUE);

const DIRECT = {
    proxy: false as const,
    httpAgent: new http.Agent({ keepAlive: true, lookup: checkedLookup }),
    httpsAgent: new https.Agent({ keepAlive: true, lookup: checkedLookup }),
};

// The default engine: a plain HTTP forward, no browser.
class AxiosEngine implements RequestEngine {
    public readonly name = 'axios' as const;

    public fetch(req: FetchRequest, proxy: Proxy | undefined): Promise<FetchOutcome> {
        return gate(() => this.attempt(req, proxy));
    }

    private async attempt(req: FetchRequest, proxy: Proxy | undefined): Promise<FetchOutcome> {
        try {
            const response = await this.follow(req, proxy);

            const body = Buffer.from(response.data).toString('utf8');
            const contentType = response.headers['content-type'];

            // A plain client cannot solve a challenge, so any challenge page is terminal
            // for this engine — but it is still worth another IP, which is what `blocked`
            // asks the caller for. A source that keeps hitting this wants a browser engine.
            const blocked = isHardBlock(body) || isChallenge(body);
            if (blocked) debug(`axios: challenge/block markers in ${body.length}-byte body`);

            return {
                status: response.status,
                body,
                contentType: typeof contentType === 'string' ? contentType : undefined,
                blocked,
            };
        } catch (err: unknown) {
            if (isRefusal(err)) throw err;
            if (axios.isAxiosError(err) && err.message.startsWith('maxContentLength')) {
                return { status: 502, body: 'response-too-large', blocked: false };
            }
            debug(`axios: transport error — ${redact(err instanceof Error ? err.message : String(err))}`);
            return { status: 503, body: 'upstream-error', blocked: true };
        }
    }

    // Redirects are followed here rather than by axios, so every hop's destination is
    // checked before it is requested.
    private async follow(req: FetchRequest, proxy: Proxy | undefined): Promise<AxiosResponse> {
        const origin = new URL(req.url).origin;
        const crossOrigin = Object.fromEntries(
            Object.entries(req.headers).filter(([name]) => CROSS_ORIGIN_SAFE.has(name.toLowerCase())));

        // One deadline for every hop and the whole body: axios' own timeout stops counting
        // once the response headers arrive.
        const signal = AbortSignal.any([AbortSignal.timeout(environment.NAV_TIMEOUT), ...(req.signal ? [req.signal] : [])]);

        let url = req.url;
        for (let hop = 0; ; hop++) {
            const target = await checkDestination(url);
            if (!target) throw new Error(`invalid redirect target ${url}`);

            const response = await axios.request({
                url,
                method: 'GET',
                // The caller's other headers are for the origin it named, not one a redirect picked.
                headers: target.origin === origin ? req.headers : crossOrigin,
                timeout: environment.NAV_TIMEOUT,
                signal,
                maxRedirects: 0,
                maxContentLength: environment.MAX_BODY_BYTES,
                responseType: 'arraybuffer',
                // Report the target's status rather than throwing: a 404 or 410 is a real
                // answer the caller needs to see, not a reason to burn a proxy rotation.
                validateStatus: () => true,
                ...this.agents(proxy),
            });

            const location = response.headers['location'];
            if (!REDIRECTS.has(response.status) || typeof location !== 'string' || hop >= MAX_REDIRECTS) return response;
            url = new URL(location, url).href;
        }
    }

    // axios' own `proxy` option does not CONNECT-tunnel https, so it must be an agent.
    private agents(proxy: Proxy | undefined) {
        if (!proxy) return DIRECT;

        const url = Proxies.toProxyUrl(proxy);
        return {
            proxy: false as const,
            httpAgent: new HttpProxyAgent(url),
            httpsAgent: new HttpsProxyAgent(url),
        };
    }
}

export const axiosEngine = new AxiosEngine();
