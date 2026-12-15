import {bool, cleanEnv, makeValidator, num, port, str} from 'envalid';

const secret = makeValidator<string>(value => {
    if (!value) throw new Error('must not be empty');
    return value;
});

const count = makeValidator<number>(value => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1) throw new Error('must be a whole number of at least 1');
    return n;
});

export const environment = cleanEnv(process.env, {
    // 0.0.0.0 so the pod is reachable on its cluster address; the token guards it.
    HOST: str({default: '0.0.0.0'}),
    PORT: port({default: 3000}),

    // Every request carries it as X-Proxy-Token.
    NEWS_PROXY_TOKEN: secret(),

    // Engine used when a request does not name one. `axios` is a plain forward.
    BROWSER_ENGINE: str({choices: ['axios', 'puppeteer', 'cloak'], default: 'axios'}),

    DEBUG: bool({default: false}),

    // Comma-separated hostnames that may resolve to private addresses (self-hosted targets).
    ALLOWED_PRIVATE_HOSTS: str({default: ''}),

    // How long a browser engine waits for a challenge to clear.
    RESPONSE_TIMEOUT: num({default: 5000}),
    // Upper bound on X-Proxy-Timeout.
    RESPONSE_TIMEOUT_CAP: num({default: 120_000}),
    // Upper bound on X-Proxy-Max-Retries.
    MAX_RETRIES_CAP: num({default: 3}),
    // Per-attempt navigation/request timeout.
    NAV_TIMEOUT: num({default: 30_000}),

    // Concurrent browser-engine requests, each holding its own Chrome, and how many more
    // may wait for one before the rest are refused with 503.
    BROWSER_CONCURRENCY: count({default: 4}),
    BROWSER_QUEUE: num({default: 32}),
    // The same for the axios engine, each request holding up to MAX_BODY_BYTES.
    AXIOS_CONCURRENCY: count({default: 16}),
    AXIOS_QUEUE: num({default: 128}),
    // Decompressed size.
    MAX_BODY_BYTES: num({default: 20 * 1024 * 1024}),

    // Sent upstream unless a request overrides them with X-C-<Header>.
    FORWARD_USER_AGENT: str({default: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:144.0) Gecko/20100101 Firefox/144.0'}),
    FORWARD_ACCEPT: str({default: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'}),
    FORWARD_ACCEPT_LANGUAGE: str({default: 'en-US,en;q=0.5'}),
});

export const FORWARD_HEADERS: Record<string, string> = {
    'User-Agent': environment.FORWARD_USER_AGENT,
    'Accept': environment.FORWARD_ACCEPT,
    'Accept-Language': environment.FORWARD_ACCEPT_LANGUAGE,
};

// Per-country pools: one PROXIES_<CC> per country, so they cannot be declared statically.
// Value is the pool inline or a path to one.
export const countryPoolVars = (): {country: string; value: string}[] =>
    Object.entries(process.env)
        .map(([key, value]) => ({match: /^PROXIES_([A-Za-z]{2})$/.exec(key), value}))
        .filter((e): e is {match: RegExpExecArray; value: string} => Boolean(e.match && e.value?.trim()))
        .map(e => ({country: e.match[1].toLowerCase(), value: e.value}));
