import { HTTPResponse, Page, Protocol, TimeoutError } from 'puppeteer';
import { CHALLENGE_TITLE, isChallenge, isHardBlock } from '../cloudflare.js';
import { debug, redact } from '../log.js';
import { Proxy } from '../proxies.js';
import { BrowserEngine, FetchOutcome, FetchRequest, RequestEngine } from './types.js';
import { applyHeaders, withScoped } from './headers.js';
import { withTimeout } from './lifecycle.js';
import { createGate } from './gate.js';
import { environment } from '../environment.js';
import { isRefusal, RefusedDestination } from '../destination.js';
import { Egress, openEgress } from './egress.js';

// Every in-flight browser request holds a Chrome, and Chrome is what the memory limit is
// spent on. A cap queues the surplus instead of launching it.
const gate = createGate('browser', environment.BROWSER_CONCURRENCY, environment.BROWSER_QUEUE);

const CALLER_GONE: FetchOutcome = { status: 503, body: 'caller-gone', blocked: false };

// Settles when the caller leaves, so a page nobody will read gives its browser slot back.
const callerGone = (signal: AbortSignal | undefined): Promise<FetchOutcome> => new Promise(resolve => {
    if (signal?.aborted) resolve(CALLER_GONE);
    else signal?.addEventListener('abort', () => resolve(CALLER_GONE), { once: true });
});

// Wraps a page-based engine as a RequestEngine. The challenge handling lives here
// because clearing an interstitial needs the live page.
export const asRequestEngine = (engine: BrowserEngine): RequestEngine => ({
    name: engine.name,
    init: engine.init?.bind(engine),

    fetch(req: FetchRequest, proxy: Proxy | undefined): Promise<FetchOutcome> {
        return gate(async () => req.signal?.aborted
            ? CALLER_GONE
            : browserFetch(engine, req, proxy));
    },
});

class TooLarge extends Error {
    constructor() {
        super(`response over ${environment.MAX_BODY_BYTES} bytes`);
    }
}

// Measured in the page, so an oversized document never crosses into this process.
const content = async (page: Page): Promise<string> => {
    const length = await page.evaluate(() => document.documentElement?.outerHTML.length ?? 0);
    if (length > environment.MAX_BODY_BYTES) throw new TooLarge();
    return page.content();
};

const decodedSize = (page: Page): Promise<number> => page.evaluate(() =>
    (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.decodedBodySize ?? 0);

// HTML takes the rendered DOM; response.text() is the pre-script body. Feeds stay raw,
// since page.content() would wrap them in Chrome's XML viewer.
const read = async (page: Page, response: HTTPResponse | null): Promise<string> => {
    const contentType = response?.headers()['content-type'];
    if (!response || !contentType || /html|xml\+xhtml/i.test(contentType)) return content(page);

    const declared = Number(response.headers()['content-length']) || 0;
    if (Math.max(declared, await decodedSize(page)) > environment.MAX_BODY_BYTES) throw new TooLarge();
    const text = await response.text().catch(() => content(page));
    if (Buffer.byteLength(text) > environment.MAX_BODY_BYTES) throw new TooLarge();
    return text;
};

// response.text() waits for the body to end, which a server can put off forever.
const readBody = (page: Page, response: HTTPResponse | null): Promise<string> =>
    withTimeout(read(page, response), environment.NAV_TIMEOUT);

const NAVIGATED = /execution context was destroyed|cannot find context/i;

// A challenge that clears navigates the page, which can happen while its body is being
// read. The document that replaces it is the one to return.
const readSettled = async (page: Page, current: () => HTTPResponse | null): Promise<string> => {
    for (let attempt = 1; ; attempt++) {
        try {
            return await readBody(page, current());
        } catch (err: unknown) {
            if (attempt === 3 || !(err instanceof Error) || !NAVIGATED.test(err.message)) throw err;
            debug('browser: page navigated while being read, reading the new document');
            await page.waitForFunction(() => document.readyState === 'complete', { timeout: environment.NAV_TIMEOUT });
        }
    }
};

const WEB_SCHEMES = new Set(['http:', 'https:']);
const SUBRESOURCE_SCHEMES = new Set(['http:', 'https:', 'data:', 'blob:']);

const protocolOf = (url: string): string => {
    try {
        return new URL(url).protocol;
    } catch {
        return '';
    }
};

// Navigations of the page itself go to http(s) only, and their hosts are noted so a
// navigation the egress refused is reported as refused. The caller's scoped headers go on
// requests to the target's origin only. A session of our own rather than puppeteer's
// interception, which answers every auth challenge with Chrome's default.
const guardRequests = async (
    page: Page,
    navigatedHosts: Set<string>,
    targetOrigin: string,
    scoped: Record<string, string>,
): Promise<void> => {
    const session = await page.createCDPSession();
    const { frameTree } = await session.send('Page.getFrameTree');
    const mainFrameId = frameTree.frame.id;

    session.on('Fetch.requestPaused', (event: Protocol.Fetch.RequestPausedEvent) => {
        const { requestId, request, resourceType, frameId } = event;
        const protocol = protocolOf(request.url);
        const topLevel = resourceType === 'Document' && frameId === mainFrameId;

        if (topLevel && WEB_SCHEMES.has(protocol)) navigatedHosts.add(new URL(request.url).hostname);
        if ((topLevel && !WEB_SCHEMES.has(protocol)) || !SUBRESOURCE_SCHEMES.has(protocol)) {
            debug(`browser: refused a ${protocol} request`);
            session.send('Fetch.failRequest', { requestId, errorReason: 'AccessDenied' }).catch(() => {});
            return;
        }
        const ownOrigin = WEB_SCHEMES.has(protocol) && new URL(request.url).origin === targetOrigin;
        const headers = ownOrigin && Object.keys(scoped).length ? withScoped(request.headers, scoped) : undefined;
        session.send('Fetch.continueRequest', { requestId, headers }).catch(() => {});
    });

    // Only a site asks: the upstream proxy's credentials live in the egress. The site's
    // 401 is what the caller gets.
    session.on('Fetch.authRequired', ({ requestId }: Protocol.Fetch.AuthRequiredEvent) => {
        session.send('Fetch.continueWithAuth', { requestId, authChallengeResponse: { response: 'CancelAuth' } }).catch(() => {});
    });

    await session.send('Fetch.enable', { patterns: [{ urlPattern: '*' }], handleAuthRequests: true });
};

const parsed = (page: Page): Promise<boolean> =>
    withTimeout(page.evaluate(() => document.readyState !== 'loading'), 2000).catch(() => false);

const visit = async (page: Page, req: FetchRequest, name: string): Promise<FetchOutcome> => {
    // A cleared challenge navigates again, and that document is the one to return.
    let lastNav: HTTPResponse | null = null;
    page.on('response', r => {
        if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) lastNav = r;
    });

    const navResponse = await page.goto(req.url, { waitUntil: req.waitUntil, timeout: environment.NAV_TIMEOUT })
        .catch(async (err: unknown) => {
            // One advert that never answers holds `load` back: a document that is all there is still the answer.
            if (!(err instanceof TimeoutError) || !lastNav || !await parsed(page)) throw err;
            debug(`${name}: ${req.waitUntil} never came, reading the document as it is`);
            return lastNav;
        });
    const current = (): HTTPResponse | null => lastNav ?? navResponse;

    let body = await readSettled(page, current);
    let status = current()?.status() ?? 200;
    let contentType = current()?.headers()['content-type'];

    if (isHardBlock(body)) {
        // Terminal Cloudflare ban — no point waiting, rotate to another IP.
        debug(`${name}: hard block (Cloudflare IP ban) — failing fast`);
        return { status, body, contentType, blocked: true };
    }

    if (isChallenge(body)) {
        debug(`${name}: challenge detected, waiting up to ${req.responseTimeout}ms`);
        const challenge = current();
        try {
            await page.waitForFunction(
                (pattern: string) => !new RegExp(pattern, 'i').test(document.title || ''),
                { timeout: req.responseTimeout, polling: 500 },
                CHALLENGE_TITLE.source,
            );
            await page.waitForNetworkIdle({ idleTime: 500, timeout: req.responseTimeout }).catch(() => {});
        } catch { /* still challenged after the wait budget */ }

        body = await readSettled(page, current);
        contentType = current()?.headers()['content-type'];
        if (isHardBlock(body) || CHALLENGE_TITLE.test(await page.title())) {
            debug(`${name}: challenge NOT cleared`);
            return { status: 503, body, contentType, blocked: true };
        }

        debug(`${name}: challenge cleared`);
        // The article behind a challenge can still be a 404. One cleared in place has no answer of its own.
        const cleared = current();
        status = cleared && cleared !== challenge ? cleared.status() : 200;
    }

    return { status, body, contentType, blocked: false };
};

const browserFetch = async (
    engine: BrowserEngine,
    req: FetchRequest,
    proxy: Proxy | undefined,
): Promise<FetchOutcome> => {
    let dispose: () => Promise<void> = async () => {};
    let egress: Egress | undefined;
    const navigatedHosts = new Set<string>();
    const navigationRefused = () => [...navigatedHosts].some(host => egress?.refused(host));

    try {
        egress = await openEgress(proxy);
        const acquired = await engine.acquire(egress.server, req.headers['User-Agent']);
        const page = acquired.page;
        dispose = acquired.dispose;

        const { dropped, scoped } = await applyHeaders(page, req.headers);
        await guardRequests(page, navigatedHosts, new URL(req.url).origin, scoped);
        if (dropped.length) debug(`${engine.name}: Chrome manages these, not sent — ${dropped.join(', ')}`);

        const visiting = visit(page, req, engine.name);
        // Closing the page under it rejects a visit that lost the race.
        visiting.catch(() => {});
        const outcome = await Promise.race([visiting, callerGone(req.signal)]);
        if (navigationRefused()) throw new RefusedDestination(req.url);
        return outcome;
    } catch (err: unknown) {
        if (isRefusal(err) || navigationRefused()) throw new RefusedDestination(req.url);
        if (err instanceof TooLarge) return { status: 502, body: 'response-too-large', blocked: false };
        debug(`${engine.name}: error — ${redact(err instanceof Error ? err.message : String(err))}`);
        return { status: 503, body: 'upstream-error', blocked: true };
    } finally {
        // A failed dispose must not replace the outcome, but it must be visible: what it
        // leaves behind is a live browser.
        await dispose().catch((err: unknown) =>
            debug(`${engine.name}: dispose failed — ${err instanceof Error ? err.message : err}`));
        await egress?.close();
    }
};
