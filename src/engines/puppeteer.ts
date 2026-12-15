import { Browser, BrowserContext, Page, Target } from 'puppeteer';
import puppeteer, { PuppeteerExtra } from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import { BROWSER_ARGS } from './egress.js';
import { debug } from '../log.js';
import { AcquiredPage, BrowserEngine } from './types.js';

// A page a fetched site opens is closed at once: only the request's own page is read.
const closePopups = (context: BrowserContext, page: Page) => {
    context.on('targetcreated', (target: Target) => {
        if (target.type() !== 'page') return;
        target.page()
            .then(p => p && p !== page ? p.close() : undefined)
            .catch(() => {});
    });
};

// One shared headless Chrome for the whole process; each request gets its own
// browser context (so per-request proxies and site data stay isolated).
const chrome = (puppeteer as any as PuppeteerExtra).use(StealthPlugin());

class PuppeteerEngine implements BrowserEngine {
    public readonly name = 'puppeteer' as const;
    private browser?: Browser;
    private launching?: Promise<Browser>;

    public async init(): Promise<void> {
        await this.shared();
        debug('Puppeteer shared browser ready (headless=true)');
    }

    // Launched again when the last one crashed or lost its connection, once for every
    // request waiting on it.
    private shared(): Promise<Browser> {
        if (this.browser?.connected) return Promise.resolve(this.browser);
        return this.launching ??= this.launch().finally(() => { this.launching = undefined; });
    }

    private async launch(): Promise<Browser> {
        const browser = await chrome.launch({
            executablePath: '/usr/bin/google-chrome',
            headless: true,
            timeout: 60_000,
            args: [
                // Chromium's sandbox needs CAP_SYS_ADMIN, which Pod Security baseline forbids; cloak runs without it too.
                '--no-sandbox',
                '--disable-dev-shm-usage',
                '--disable-blink-features=AutomationControlled',
                '--lang=en-US',
                ...BROWSER_ARGS,
            ],
        });
        browser.once('disconnected', () => {
            console.log('Puppeteer shared browser disconnected, relaunching on the next request');
            if (this.browser === browser) this.browser = undefined;
            try { browser.process()?.kill('SIGKILL'); } catch { /* already gone */ }
        });
        this.browser = browser;
        return browser;
    }

    public async acquire(proxyServer: string, userAgent?: string): Promise<AcquiredPage> {
        const browser = await this.shared();
        const context: BrowserContext = await browser.createBrowserContext({
            proxyServer,
            // Chrome would otherwise send loopback traffic around the proxy.
            proxyBypassList: ['<-loopback>'],
            downloadBehavior: { policy: 'deny' },
        });

        try {
            const page = await context.newPage();
            await this.setupPage(page, userAgent);
            closePopups(context, page);
            // Closing the context closes its pages and drops its cookies, storage and cache.
            return { page, dispose: () => context.close() };
        } catch (err: unknown) {
            // The caller owns nothing until acquire returns, so anything opened here is
            // closed here or it is leaked for the life of the shared browser.
            await context.close().catch(() => {});
            throw err;
        }
    }

    private async setupPage(page: Page, userAgent?: string): Promise<void> {
        if (userAgent) await page.setUserAgent(userAgent);
        await page.setViewport({ width: 1080, height: 1024 });
        await page.evaluateOnNewDocument(() => {
            Object.defineProperty(navigator, 'webdriver', { get: () => false });
        });
    }
}

export const puppeteerEngine = new PuppeteerEngine();
