import { chromium, type Browser, type Page } from "playwright-core";
import { resolveCdpEndpoint } from "../../auth/cdp-endpoint.js";
import { logStderr, ReservationError } from "../../errors.js";
import { extractCsrfTokenFromHtml } from "./client.js";

export interface CdpFetchInit {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
}

export interface CdpFetchResult {
  status: number;
  contentType: string;
  url: string;
  bodyText: string;
}

export interface OpenTableCdpSession {
  fetchSameOrigin(pathOrUrl: string, init?: CdpFetchInit): Promise<CdpFetchResult>;
  getActiveTabStatus(): Promise<{ connected: boolean; pageUrl?: string }>;
  getCsrfToken?(): Promise<string | undefined>;
  setCsrfToken?(token: string): void;
  close(): Promise<void>;
}

export interface PlaywrightCdpOptions {
  cdpUrl: string;
  baseUrl: string;
  timeoutMs: number;
}

/**
 * Connect-only Chrome DevTools Protocol client.
 * Never downloads a browser and never launches stealth wrappers; attaches strictly
 * to the user's existing Chrome remote-debugging endpoint.
 */
export class PlaywrightCdpSession implements OpenTableCdpSession {
  private readonly cdpUrl: string;
  private readonly baseUrl: string;
  private readonly allowedOrigin: string;
  private readonly timeoutMs: number;
  private browser: Browser | null = null;
  private page: Page | null = null;
  private ownsPage = false;
  private csrfToken?: string;

  constructor(options: PlaywrightCdpOptions) {
    this.cdpUrl = options.cdpUrl;
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.allowedOrigin = new URL(this.baseUrl).origin;
    this.timeoutMs = options.timeoutMs;
  }

  private async ensurePage(): Promise<Page> {
    if (this.page && !this.page.isClosed()) {
      return this.page;
    }

    let browser: Browser;
    try {
      const resolved = await resolveCdpEndpoint(this.cdpUrl, {
        timeoutMs: Math.min(this.timeoutMs, 5_000),
      });
      browser = await chromium.connectOverCDP(resolved.wsEndpoint, {
        timeout: Math.min(this.timeoutMs, 15_000),
      });
    } catch (err) {
      if (err instanceof ReservationError) {
        throw err;
      }
      throw new ReservationError(
        "CDP_UNAVAILABLE",
        `Cannot connect to Chrome CDP at ${this.cdpUrl}. Launch Chrome with --remote-debugging-port=9222 or enable chrome://inspect/#remote-debugging, and sign into opentable.com.`,
        { platform: "opentable", cause: err },
      );
    }

    this.browser = browser;

    // Look for an already-open OpenTable tab without bringing it to front or disrupting user focus.
    for (const ctx of browser.contexts()) {
      for (const existingPage of ctx.pages()) {
        if (existingPage.isClosed()) continue;
        try {
          const parsed = new URL(existingPage.url());
          if (parsed.hostname.endsWith("opentable.com")) {
            this.page = existingPage;
            this.ownsPage = false;
            return existingPage;
          }
        } catch {
          // Ignore non-HTTP pages (about:blank, chrome://)
        }
      }
    }

    const context = browser.contexts()[0] ?? (await browser.newContext());
    const createdPage = await context.newPage();
    this.ownsPage = true;
    try {
      await createdPage.goto(this.baseUrl, {
        waitUntil: "domcontentloaded",
        timeout: this.timeoutMs,
      });
    } catch (err) {
      await createdPage.close().catch(() => {});
      this.ownsPage = false;
      throw new ReservationError(
        "CDP_UNAVAILABLE",
        `Connected to Chrome CDP at ${this.cdpUrl}, but failed to load ${this.baseUrl}.`,
        { platform: "opentable", cause: err },
      );
    }

    this.page = createdPage;
    return createdPage;
  }

  async getActiveTabStatus(): Promise<{ connected: boolean; pageUrl?: string }> {
    const page = await this.ensurePage();
    return {
      connected: true,
      pageUrl: page.url(),
    };
  }

  setCsrfToken(token: string): void {
    const trimmed = token.trim();
    if (trimmed) {
      this.csrfToken = trimmed;
    }
  }

  async getCsrfToken(): Promise<string | undefined> {
    if (this.csrfToken) {
      return this.csrfToken;
    }

    const page = await this.ensurePage();
    try {
      const fromDom = await page.evaluate(() => {
        const meta = document.querySelector('meta[name="csrf-token"]')?.getAttribute("content");
        if (meta && meta.trim()) return meta.trim();

        const primaryVars = document.getElementById("primary-window-vars")?.textContent;
        if (primaryVars) {
          try {
            const parsed = JSON.parse(primaryVars) as { csrfToken?: unknown };
            if (typeof parsed.csrfToken === "string" && parsed.csrfToken.trim()) {
              return parsed.csrfToken.trim();
            }
          } catch {
            // ignore
          }
        }

        const win = window as unknown as {
          __CSRF_TOKEN__?: unknown;
          __INITIAL_STATE__?: { csrfToken?: unknown; security?: { csrfToken?: unknown } };
          OT?: { csrfToken?: unknown };
        };
        for (const candidate of [
          win.__CSRF_TOKEN__,
          win.__INITIAL_STATE__?.csrfToken,
          win.__INITIAL_STATE__?.security?.csrfToken,
          win.OT?.csrfToken,
        ]) {
          if (typeof candidate === "string" && candidate.trim()) {
            return candidate.trim();
          }
        }

        const html = document.documentElement?.innerHTML ?? "";
        const match = /["']csrfToken["']\s*:\s*["']([^"']+)["']/i.exec(html);
        if (match?.[1]) return match[1].trim();

        for (const part of document.cookie.split(";")) {
          const [rawName, ...rest] = part.trim().split("=");
          const lower = rawName?.toLowerCase();
          if (lower === "csrftoken" || lower === "ot_csrf" || lower === "x-csrf-token") {
            const val = decodeURIComponent(rest.join("=")).trim();
            if (val) return val;
          }
        }
        return undefined;
      });
      if (fromDom) {
        this.csrfToken = fromDom;
        return fromDom;
      }
    } catch {
      // Fall back to fetching / HTML below
    }

    try {
      const homeResp = await this.fetchSameOrigin("/", {
        method: "GET",
        headers: { Accept: "text/html,application/xhtml+xml" },
      });
      const extracted = extractCsrfTokenFromHtml(homeResp.bodyText);
      if (extracted) {
        this.csrfToken = extracted;
        return extracted;
      }
    } catch {
      // Return undefined gracefully
    }

    return undefined;
  }

  async fetchSameOrigin(pathOrUrl: string, init: CdpFetchInit = {}): Promise<CdpFetchResult> {
    const targetUrl = pathOrUrl.startsWith("http")
      ? new URL(pathOrUrl)
      : new URL(pathOrUrl, this.baseUrl);

    if (targetUrl.origin !== this.allowedOrigin) {
      throw new ReservationError(
        "VALIDATION_ERROR",
        `Blocked non-OpenTable origin in CDP fetch: ${targetUrl.origin}`,
        { platform: "opentable" },
      );
    }

    const page = await this.ensurePage();
    const startMs = Date.now();

    try {
      const result = await page.evaluate(
        async ({ url, method, headers, body }) => {
          const response = await fetch(url, {
            method,
            headers,
            body,
            credentials: "include",
          });
          const bodyText = await response.text();
          return {
            status: response.status,
            contentType: response.headers.get("content-type") ?? "",
            url: response.url,
            bodyText,
          };
        },
        {
          url: targetUrl.toString(),
          method: init.method ?? "GET",
          headers: init.headers ?? {},
          body: init.body,
        },
      );

      logStderr("info", "OpenTable CDP same-origin fetch", {
        platform: "opentable",
        method: init.method ?? "GET",
        path: targetUrl.pathname,
        status: result.status,
        duration_ms: Date.now() - startMs,
      });

      return result;
    } catch (err) {
      this.page = null;
      throw new ReservationError(
        "CDP_UNAVAILABLE",
        `OpenTable CDP request failed: ${err instanceof Error ? err.message : String(err)}`,
        { platform: "opentable", cause: err },
      );
    }
  }

  async close(): Promise<void> {
    if (this.ownsPage && this.page && !this.page.isClosed()) {
      await this.page.close().catch(() => {});
    }
    this.page = null;
    this.ownsPage = false;
    this.csrfToken = undefined;

    if (this.browser) {
      // Closing a connectOverCDP Browser disconnects the CDP client without closing the user's Chrome.
      await this.browser.close().catch(() => {});
      this.browser = null;
    }
  }
}
