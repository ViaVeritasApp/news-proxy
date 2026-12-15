import dns from 'node:dns';
import net from 'node:net';
import { environment } from './environment.js';

export class RefusedDestination extends Error {
    constructor(target: string) {
        super(`destination refused: ${target}`);
        this.name = 'RefusedDestination';
    }
}

const SCHEMES = new Set(['http:', 'https:']);

const subnets = (list: [string, number][], type: 'ipv4' | 'ipv6', into: net.BlockList) => {
    for (const [address, prefix] of list) into.addSubnet(address, prefix, type);
    return into;
};

// IPv4-mapped IPv6 addresses (::ffff:a.b.c.d) are checked against the IPv4 rules.
const NOT_PUBLIC = subnets([
    ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64],
    ['2001::', 32], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10],
    ['fec0::', 10], ['ff00::', 8],
], 'ipv6', subnets([
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
    ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
    ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
], 'ipv4', new net.BlockList()));

// Refused even for ALLOWED_PRIVATE_HOSTS.
const METADATA = subnets([['fd00:ec2::254', 128]], 'ipv6',
    subnets([['169.254.169.254', 32], ['100.100.100.200', 32]], 'ipv4', new net.BlockList()));

const normalize = (hostname: string) => hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');

const PRIVATE_HOSTS = new Set(environment.ALLOWED_PRIVATE_HOSTS.split(',').map(h => normalize(h.trim())).filter(Boolean));

const matches = (list: net.BlockList, address: string): boolean => {
    const family = net.isIP(address);
    if (family === 0) return true;
    return list.check(address, family === 4 ? 'ipv4' : 'ipv6');
};

export const permitted = (hostname: string, address: string): boolean => {
    if (matches(METADATA, address)) return false;
    return PRIVATE_HOSTS.has(normalize(hostname)) || !matches(NOT_PUBLIC, address);
};

// Undefined when the target is not a URL at all.
export const parseTarget = (url: string): URL | undefined => {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return undefined;
    }
    if (!SCHEMES.has(parsed.protocol)) throw new RefusedDestination(parsed.protocol);
    return parsed;
};

// Checks every address the host resolves to now. A name that does not resolve here is
// left to the connection, which fails or goes through an upstream proxy that resolves it.
export const assertHost = async (hostname: string): Promise<void> => {
    const host = normalize(hostname);
    if (net.isIP(host)) {
        if (!permitted(host, host)) throw new RefusedDestination(host);
        return;
    }
    const addresses = await dns.promises.lookup(host, { all: true }).catch(() => []);
    if (addresses.some(a => !permitted(host, a.address))) throw new RefusedDestination(host);
};

export const checkDestination = async (url: string): Promise<URL | undefined> => {
    const target = parseTarget(url);
    if (target) await assertHost(target.hostname);
    return target;
};

// For the agents of direct connections: the address checked is the one connected to,
// so a name that resolves differently the second time is still caught.
export const checkedLookup = ((hostname: string, options: dns.LookupOptions, callback: (...args: unknown[]) => void) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
        if (err) return callback(err);
        if (addresses.some(a => !permitted(hostname, a.address))) return callback(new RefusedDestination(hostname));
        if (options.all) return callback(null, addresses);
        callback(null, addresses[0].address, addresses[0].family);
    });
}) as unknown as net.LookupFunction;

export const isRefusal = (err: unknown): boolean =>
    err instanceof RefusedDestination || (err instanceof Error && err.cause instanceof RefusedDestination);
