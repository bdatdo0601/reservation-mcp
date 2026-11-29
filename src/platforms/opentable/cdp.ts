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

export interface BrowseCaptureOptions {
  matchGqlOps?: string[];
  waitSelector?: string;
  timeoutMs?: number;
}

export interface DomRestaurantCard {
  rid?: string;
  name: string;
  neighborhood?: string;
  cuisine?: string;
  priceRange?: string;
  rating?: number;
  url?: string;
}

export interface DomTimeSlot {
  time: string;
  seatingType?: string;
}

export interface BrowseCaptureResult {
  status: number;
  contentType: string;
  url: string;
  html: string;
  capturedGql: Array<{ opname: string; data: unknown }>;
  domRestaurants: DomRestaurantCard[];
  domSlots: DomTimeSlot[];
}

export interface OpenTableCdpSession {
  fetchSameOrigin(pathOrUrl: string, init?: CdpFetchInit): Promise<CdpFetchResult>;
  getActiveTabStatus(): Promise<{ connected: boolean; pageUrl?: string }>;
  getCsrfToken?(): Promise<string | undefined>;
  setCsrfToken?(token: string): void;
  browseAndCapture?(pathOrUrl: string, options?: BrowseCaptureOptions): Promise<BrowseCaptureResult>;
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

  /**
   * Loads an OpenTable page in a temporary tab inside the signed-in Chrome context,
   * capturing live GraphQL responses, CSRF headers, and rendered DOM cards/slots
   * without touching the user's open tabs.
   */
  async browseAndCapture(
    pathOrUrl: string,
    options: BrowseCaptureOptions = {},
  ): Promise<BrowseCaptureResult> {
    const targetUrl = pathOrUrl.startsWith("http")
      ? new URL(pathOrUrl)
      : new URL(pathOrUrl, this.baseUrl);

    if (targetUrl.origin !== this.allowedOrigin) {
      throw new ReservationError(
        "VALIDATION_ERROR",
        `Blocked non-OpenTable origin in CDP browse: ${targetUrl.origin}`,
        { platform: "opentable" },
      );
    }

    const basePage = await this.ensurePage();
    const context = basePage.context();
    let tempPage: Page | null = null;
    const startMs = Date.now();
    const timeoutMs = Math.min(options.timeoutMs ?? this.timeoutMs, 15_000);
    const capturedGql: Array<{ opname: string; data: unknown }> = [];
    const matchOps = new Set((options.matchGqlOps ?? []).map((s) => s.toLowerCase()));

    let resolveMatched: (() => void) | undefined;
    const matchedPromise = new Promise<void>((resolve) => {
      resolveMatched = resolve;
    });

    try {
      tempPage = await context.newPage();

      tempPage.on("request", (req) => {
        const hdrs = req.headers();
        if (hdrs["x-csrf-token"]) {
          this.setCsrfToken(hdrs["x-csrf-token"]);
        }
      });

      tempPage.on("response", (res) => {
        const resUrl = res.url();
        if (!resUrl.includes("/dapi/fe/gql") || !res.ok()) return;
        let opname = "";
        try {
          opname = new URL(resUrl).searchParams.get("opname") ?? "";
        } catch {
          return;
        }
        void res
          .json()
          .then((json: unknown) => {
            capturedGql.push({ opname, data: json });
            if (matchOps.size > 0 && matchOps.has(opname.toLowerCase())) {
              resolveMatched?.();
            }
          })
          .catch(() => {});
      });

      let navResponse: Awaited<ReturnType<Page["goto"]>>;
      try {
        navResponse = await tempPage.goto(targetUrl.toString(), {
          waitUntil: "domcontentloaded",
          timeout: timeoutMs,
        });
      } catch (navErr) {
        const msg = navErr instanceof Error ? navErr.message : String(navErr);
        const isTransientNetworkChange =
          msg.includes("ERR_NETWORK_CHANGED") || msg.includes("ERR_ABORTED");
        if (!isTransientNetworkChange) {
          throw navErr;
        }
        await new Promise((r) => setTimeout(r, 500));
        navResponse = await tempPage.goto(targetUrl.toString(), {
          waitUntil: "domcontentloaded",
          timeout: timeoutMs,
        });
      }

      const status = navResponse?.status() ?? 200;
      const contentType = navResponse?.headers()["content-type"] ?? "text/html";

      if (status < 400) {
        const waitPromises: Promise<unknown>[] = [
          new Promise((r) => setTimeout(r, 4_000)),
        ];
        if (matchOps.size > 0) {
          waitPromises.push(matchedPromise);
        }
        if (options.waitSelector) {
          waitPromises.push(
            tempPage
              .waitForSelector(options.waitSelector, { timeout: 4_000 })
              .catch(() => {}),
          );
        }
        await Promise.race(waitPromises);
        await new Promise((r) => setTimeout(r, 800));
      }

      const html = await tempPage.content();
      const extracted = await tempPage
        .evaluate(() => {
          const domRestaurants: Array<{
            rid?: string;
            name: string;
            neighborhood?: string;
            cuisine?: string;
            priceRange?: string;
            rating?: number;
            url?: string;
          }> = [];
          const seenKeys = new Set<string>();

          const cardEls = Array.from(
            document.querySelectorAll(
              '[data-test*="restaurant-card"], [data-rid], [data-restaurant-id]',
            ),
          );
          const cards =
            cardEls.length > 0
              ? cardEls
              : Array.from(
                  document.querySelectorAll('a[href*="/r/"], a[href*="/restaurant/profile/"]'),
                );
          for (const el of cards) {
            const linkEl =
              el.tagName === "A"
                ? (el as HTMLAnchorElement)
                : el.querySelector('a[href*="/r/"], a[href*="/restaurant/profile/"]');
            const href = (linkEl as HTMLAnchorElement | null)?.getAttribute("href") ?? undefined;
            const ridAttr =
              el.getAttribute("data-rid") ??
              el.getAttribute("data-restaurant-id") ??
              el.closest("[data-rid], [data-restaurant-id]")?.getAttribute("data-rid") ??
              el.closest("[data-restaurant-id]")?.getAttribute("data-restaurant-id") ??
              undefined;
            const heading =
              el.querySelector("h2, h3, [data-test*='restaurant-name']")?.textContent?.trim() ??
              (el.tagName === "A" ? el.textContent?.trim() : undefined);

            const name = heading?.replace(/\s+/g, " ").trim();
            if (!name || name.length < 2 || name.length > 120) continue;

            const dedupeKey = ridAttr ?? href ?? name;
            if (seenKeys.has(dedupeKey)) continue;
            seenKeys.add(dedupeKey);

            domRestaurants.push({
              rid: ridAttr || undefined,
              name,
              url: href,
            });
            if (domRestaurants.length >= 25) break;
          }

          const domSlots: Array<{ time: string; seatingType?: string }> = [];
          const slotEls = Array.from(
            document.querySelectorAll('[data-test*="time-slot"], button[data-time], a[data-time]'),
          );
          for (const el of slotEls) {
            const raw = (el.getAttribute("data-time") ?? el.textContent ?? "").trim();
            const m = /(\d{1,2}):(\d{2})\s*(AM|PM)?/i.exec(raw);
            if (!m) continue;
            let hour = Number(m[1]);
            const min = m[2]!;
            const ampm = m[3]?.toUpperCase();
            if (ampm === "PM" && hour < 12) hour += 12;
            if (ampm === "AM" && hour === 12) hour = 0;
            const time = `${String(hour).padStart(2, "0")}:${min}`;
            if (!domSlots.some((s) => s.time === time)) {
              domSlots.push({ time });
            }
          }

          return { domRestaurants, domSlots };
        })
        .catch(() => ({ domRestaurants: [], domSlots: [] }));

      logStderr("info", "OpenTable CDP browseAndCapture", {
        platform: "opentable",
        path: targetUrl.pathname,
        status,
        captured_gql_ops: capturedGql.map((g) => g.opname),
        dom_restaurants: extracted.domRestaurants.length,
        dom_slots: extracted.domSlots.length,
        duration_ms: Date.now() - startMs,
      });

      return {
        status,
        contentType,
        url: tempPage.url(),
        html,
        capturedGql,
        domRestaurants: extracted.domRestaurants,
        domSlots: extracted.domSlots,
      };
    } catch (err) {
      if (err instanceof ReservationError) {
        throw err;
      }
      throw new ReservationError(
        "CDP_UNAVAILABLE",
        `OpenTable CDP browse failed: ${err instanceof Error ? err.message : String(err)}`,
        { platform: "opentable", cause: err },
      );
    } finally {
      if (tempPage && !tempPage.isClosed()) {
        await tempPage.close().catch(() => {});
      }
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
