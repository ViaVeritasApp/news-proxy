import { Page } from 'puppeteer';
import { ensureBinary } from 'cloakbrowser';
import { launch as cloakLaunch } from 'cloakbrowser/puppeteer';
import { environment } from '../environment.js';
import { BROWSER_ARGS } from './egress.js';
import { closeBrowser } from './lifecycle.js';
import { AcquiredPage, BrowserEngine } from './types.js';

// Stealth Chromium. Its proxy (the request's egress) is fixed at launch (no per-context
// proxy), so we launch a fresh browser per request and close it afterwards. Runs headful
// (needs Xvfb in Docker).
class CloakEngine implements BrowserEngine {
    public readonly name = 'cloak' as const;
    private binary?: Promise<string>;

    public async init(): Promise<void> {
        if (environment.BROWSER_ENGINE === 'cloak') await this.ensureBinary();
    }

    public async acquire(proxyServer: string, userAgent?: string): Promise<AcquiredPage> {
        await this.ensureBinary();
        const browser = await cloakLaunch({
            headless: false,
            humanize: true,
            // Chrome would otherwise send loopback traffic around the proxy.
            proxy: { server: proxyServer, bypass: '<-loopback>' },
            args: BROWSER_ARGS,
            launchOptions: { downloadBehavior: { policy: 'deny' } },
        });

        try {
            // cloak returns a puppeteer-core Page; identical at runtime to puppeteer's Page.
            const page = await browser.newPage() as unknown as Page;
            await this.setupPage(page, userAgent);
            return { page, dispose: () => closeBrowser(browser, this.name) };
        } catch (err: unknown) {
            // The caller owns nothing until acquire returns, so a browser opened here is
            // closed here or it is leaked with no handle left to close it.
            await closeBrowser(browser, this.name);
            throw err;
        }
    }

    // cloak downloads its Chromium on the first launch that finds the cache empty, and
    // launches that arrive together would each download and extract into the same directory.
    private ensureBinary(): Promise<string> {
        return this.binary ??= ensureBinary().catch((err: unknown) => {
            this.binary = undefined;
            throw err;
        });
    }

    // Cloak handles anti-detection at the binary level, so we add no webdriver shim here
    // (a naive shim would only introduce a detectable inconsistency).
    private async setupPage(page: Page, userAgent?: string): Promise<void> {
        if (userAgent) await page.setUserAgent(userAgent);
        await page.setViewport({ width: 1080, height: 1024 });
    }
}

export const cloakEngine = new CloakEngine();
