import { logStderr, ReservationError } from "../../errors.js";
import type { TokenBucketRateLimiter } from "../../rate-limit.js";
import type {
  BrowseCaptureOptions,
  BrowseCaptureResult,
  CdpFetchResult,
  OpenTableCdpSession,
} from "./cdp.js";
import {
  assertNoPersistedQueryError,
  buildPersistedQueryBody,
  type OpenTableOperation,
} from "./persisted-queries.js";

const CHALLENGE_MARKERS = [
  "access denied",
  "ak_bmsc",
  "sec-if-cpt",
  "challenge-platform",
  "verify you are human",
  "cf-challenge",
  "g-recaptcha",
  "hcaptcha",
];

export function buildOpenTableBookingUrl(params: {
  baseUrl?: string;
  rid: string | number;
  date: string;
  time?: string;
  partySize: number;
}): string {
  const base = (params.baseUrl ?? "https://www.opentable.com").replace(/\/+$/, "");
  const cleanTime = (params.time ?? "19:00").slice(0, 5);
  const url = new URL(`${base}/booking/experiences-availability`);
  url.searchParams.set("rid", String(params.rid));
  url.searchParams.set("datetime", `${params.date}T${cleanTime}`);
  url.searchParams.set("covers", String(params.partySize));
  return url.toString();
}

export function detectChallengeResponse(
  result: CdpFetchResult,
  options: { expectJson: boolean; bookingUrl?: string; hasCsrfToken?: boolean },
): void {
  const lowerBody = result.bodyText.toLowerCase();
  const lowerType = result.contentType.toLowerCase();
  const isHtml = lowerType.includes("text/html") || lowerBody.trimStart().startsWith("<");
  const hasChallengeMarker = CHALLENGE_MARKERS.some((marker) => lowerBody.includes(marker));
  const challengeDetails: Record<string, unknown> = {
    content_type: result.contentType || "unknown",
    is_html: isHtml,
    ...(options.hasCsrfToken !== undefined ? { csrf_present: options.hasCsrfToken } : {}),
    ...(!isHtml && result.bodyText.trim()
      ? { body_preview: result.bodyText.trim().slice(0, 160) }
      : {}),
  };

  if (result.status === 403 || hasChallengeMarker) {
    throw new ReservationError(
      "CHALLENGE_REQUIRED",
      "OpenTable returned a security/Akamai challenge or HTTP 403. Stopping immediately without retrying; complete this action in Chrome.",
      {
        platform: "opentable",
        httpStatus: result.status,
        bookingUrl: options.bookingUrl,
        details: challengeDetails,
      },
    );
  }

  if (options.expectJson && lowerType.includes("text/html")) {
    throw new ReservationError(
      "CHALLENGE_REQUIRED",
      "OpenTable returned an HTML page instead of JSON (likely an interstitial or expired session). Complete this action in Chrome.",
      {
        platform: "opentable",
        httpStatus: result.status,
        bookingUrl: options.bookingUrl,
        details: challengeDetails,
      },
    );
  }

  if (result.status === 401) {
    throw new ReservationError(
      "AUTH_EXPIRED",
      "OpenTable session is not signed in or has expired (HTTP 401). Sign into opentable.com in Chrome.",
      {
        platform: "opentable",
        httpStatus: 401,
        bookingUrl: options.bookingUrl,
      },
    );
  }

  if (result.status === 429) {
    throw new ReservationError(
      "RATE_LIMITED",
      "OpenTable rate limit reached (HTTP 429). Please wait before retrying.",
      {
        platform: "opentable",
        httpStatus: 429,
        bookingUrl: options.bookingUrl,
      },
    );
  }
}

/**
 * Extracts embedded SSR JSON state (`window.__INITIAL_STATE__ = {...};` or `<script id="__NEXT_DATA__">`).
 */
export function extractSsrState(html: string): Record<string, unknown> | null {
  for (const scriptId of ["initial-state", "__NEXT_DATA__"]) {
    const scriptRegex = new RegExp(
      `<script[^>]+id=["']${scriptId}["'][^>]*>([\\s\\S]*?)<\\/script>`,
      "i",
    );
    const scriptMatch = scriptRegex.exec(html);
    if (scriptMatch?.[1]) {
      try {
        return JSON.parse(scriptMatch[1]) as Record<string, unknown>;
      } catch {
        // fall through
      }
    }
  }

  const marker = "window.__INITIAL_STATE__";
  const markerIdx = html.indexOf(marker);
  if (markerIdx === -1) return null;

  const eqIdx = html.indexOf("=", markerIdx);
  if (eqIdx === -1) return null;

  const startBrace = html.indexOf("{", eqIdx);
  if (startBrace === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = startBrace; i < html.length; i++) {
    const ch = html[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        const jsonSlice = html.slice(startBrace, i + 1);
        try {
          return JSON.parse(jsonSlice) as Record<string, unknown>;
        } catch {
          return null;
        }
      }
    }
  }

  return null;
}

export function extractCsrfTokenFromHtml(html: string): string | undefined {
  const metaMatch =
    /<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']+)["']/i.exec(html) ??
    /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']csrf-token["']/i.exec(html);
  if (metaMatch?.[1]?.trim()) {
    return metaMatch[1].trim();
  }

  const windowCsrfMatch = /window\.__CSRF_TOKEN__\s*=\s*["']([^"']+)["']/i.exec(html);
  if (windowCsrfMatch?.[1]?.trim()) {
    return windowCsrfMatch[1].trim();
  }

  const primaryVarsMatch = /<script[^>]+id=["']primary-window-vars["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (primaryVarsMatch?.[1]) {
    try {
      const vars = JSON.parse(primaryVarsMatch[1]) as Record<string, unknown>;
      if (typeof vars.csrfToken === "string" && vars.csrfToken.trim()) {
        return vars.csrfToken.trim();
      }
    } catch {
      // ignore
    }
  }

  const inlineJsonMatch = /["']csrfToken["']\s*:\s*["']([^"']+)["']/i.exec(html);
  if (inlineJsonMatch?.[1]?.trim()) {
    return inlineJsonMatch[1].trim();
  }

  const state = extractSsrState(html);
  if (state) {
    if (typeof state.csrfToken === "string" && state.csrfToken.trim()) {
      return state.csrfToken.trim();
    }
    const sec = state.security;
    if (sec && typeof sec === "object" && typeof (sec as Record<string, unknown>).csrfToken === "string") {
      const tok = ((sec as Record<string, unknown>).csrfToken as string).trim();
      if (tok) return tok;
    }
  }
  return undefined;
}

export interface JsonLdRestaurant {
  rid?: string;
  name: string;
  neighborhood?: string;
  cuisine?: string;
  priceRange?: string;
  rating?: number;
  url?: string;
}

export function extractJsonLdRestaurants(html: string): JsonLdRestaurant[] {
  const results: JsonLdRestaurant[] = [];
  const regex = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;

  const pushRestaurant = (obj: Record<string, unknown>) => {
    const typeVal = String(obj["@type"] ?? "").toLowerCase();
    if (typeVal !== "restaurant" && typeVal !== "foodestablishment") return;
    const name = typeof obj.name === "string" ? obj.name.trim() : undefined;
    if (!name) return;

    const url = typeof obj.url === "string" ? obj.url.trim() : undefined;
    const ridMatch = url ? /(?:rid=|\/r\/[^?#]*?-)(\d+)(?:[/?#]|$)/.exec(url) : null;
    const address = obj.address && typeof obj.address === "object" ? (obj.address as Record<string, unknown>) : undefined;
    const agg = obj.aggregateRating && typeof obj.aggregateRating === "object" ? (obj.aggregateRating as Record<string, unknown>) : undefined;
    const ratingVal = agg && typeof agg.ratingValue === "number"
      ? agg.ratingValue
      : agg && typeof agg.ratingValue === "string"
        ? Number(agg.ratingValue)
        : undefined;

    results.push({
      rid: ridMatch?.[1],
      name,
      neighborhood: typeof address?.addressLocality === "string" ? address.addressLocality : undefined,
      cuisine: Array.isArray(obj.servesCuisine)
        ? obj.servesCuisine.map(String).join(", ")
        : typeof obj.servesCuisine === "string"
          ? obj.servesCuisine
          : undefined,
      priceRange: typeof obj.priceRange === "string" ? obj.priceRange : undefined,
      rating: Number.isFinite(ratingVal) ? ratingVal : undefined,
      url,
    });
  };

  while ((match = regex.exec(html)) !== null) {
    const raw = match[1]?.trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as unknown;
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        if (String(rec["@type"] ?? "").toLowerCase() === "itemlist" && Array.isArray(rec.itemListElement)) {
          for (const el of rec.itemListElement) {
            if (el && typeof el === "object") {
              const elRec = el as Record<string, unknown>;
              const inner = elRec.item && typeof elRec.item === "object" ? (elRec.item as Record<string, unknown>) : elRec;
              pushRestaurant(inner);
            }
          }
        } else {
          pushRestaurant(rec);
        }
      }
    } catch {
      // ignore invalid JSON-LD script blocks
    }
  }

  return results;
}

export interface OpenTableAutocompleteItem {
  rid?: number | string;
  id?: number | string;
  name?: string;
  neighborhood?: string;
  neighborhoodName?: string;
  cuisine?: string;
  primaryCuisine?: string;
  priceBand?: { name?: string };
  statistics?: { reviews?: { ratings?: { overall?: { rating?: number } } } };
  urls?: { profileLink?: { link?: string } };
  url?: string;
}

export interface OpenTableTimeslot {
  timeOffsetMinutes?: number;
  dateTime?: string;
  slotAvailabilityToken?: string;
  slotHash?: string;
  pointsValue?: number;
  isMandatoryCreditCard?: boolean;
  creditCardRequired?: boolean;
  type?: string;
  attributes?: string[];
  depositAmount?: number;
  cancellationFee?: number;
}

export interface OpenTableClientOptions {
  baseUrl: string;
  cdpSession: OpenTableCdpSession;
  rateLimiter: TokenBucketRateLimiter;
  env?: NodeJS.ProcessEnv;
}

export class OpenTableClient {
  private readonly baseUrl: string;
  private readonly cdp: OpenTableCdpSession;
  private readonly rateLimiter: TokenBucketRateLimiter;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: OpenTableClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.cdp = options.cdpSession;
    this.rateLimiter = options.rateLimiter;
    this.env = options.env ?? process.env;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  hasBrowseAndCapture(): boolean {
    return typeof this.cdp.browseAndCapture === "function";
  }

  async browseAndCapture(
    path: string,
    options: BrowseCaptureOptions = {},
    bookingUrl?: string,
  ): Promise<BrowseCaptureResult> {
    if (!this.cdp.browseAndCapture) {
      throw new ReservationError(
        "CDP_UNAVAILABLE",
        "CDP browseAndCapture is not supported by this session.",
        { platform: "opentable", bookingUrl },
      );
    }

    this.rateLimiter.consumeOrThrow("opentable");
    const res = await this.cdp.browseAndCapture(path, options);
    detectChallengeResponse(
      {
        status: res.status,
        contentType: res.contentType,
        url: res.url,
        bodyText: res.html,
      },
      { expectJson: false, bookingUrl },
    );

    const extractedCsrf = extractCsrfTokenFromHtml(res.html);
    if (extractedCsrf) {
      this.cdp.setCsrfToken?.(extractedCsrf);
    }
    return res;
  }

  async checkCdpHealth(): Promise<{ connected: boolean; signedIn: boolean; details: string }> {
    const tab = await this.cdp.getActiveTabStatus();
    this.rateLimiter.consumeOrThrow("opentable");
    const dashboardResp = await this.cdp.fetchSameOrigin("/user/dining-dashboard", {
      method: "GET",
      headers: { Accept: "text/html" },
    });

    detectChallengeResponse(dashboardResp, { expectJson: false });

    const lower = dashboardResp.bodyText.toLowerCase();
    const redirectedToLogin =
      dashboardResp.url.includes("/signin") ||
      dashboardResp.url.includes("/login") ||
      (lower.includes("sign in") && !lower.includes("dining-dashboard") && !lower.includes("upcoming"));

    return {
      connected: tab.connected,
      signedIn: !redirectedToLogin,
      details: redirectedToLogin
        ? "Chrome CDP connected, but opentable.com is not signed in. Please sign in to OpenTable in Chrome."
        : "Chrome CDP connected and opentable.com session is active.",
    };
  }

  async graphql<T>(
    operation: OpenTableOperation,
    variables: Record<string, unknown>,
    bookingUrl?: string,
  ): Promise<T> {
    this.rateLimiter.consumeOrThrow("opentable");
    const body = JSON.stringify(buildPersistedQueryBody(operation, variables, this.env));
    const csrfToken = await this.cdp.getCsrfToken?.();

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "ot-page-type": "restprofile",
    };
    if (csrfToken) {
      headers["x-csrf-token"] = csrfToken;
    }

    const resp = await this.cdp.fetchSameOrigin(`/dapi/fe/gql?opname=${operation}`, {
      method: "POST",
      headers,
      body,
    });

    logStderr("info", "OpenTable GraphQL request", {
      platform: "opentable",
      operation,
      status: resp.status,
      csrf_present: Boolean(csrfToken),
    });

    detectChallengeResponse(resp, {
      expectJson: true,
      bookingUrl,
      hasCsrfToken: Boolean(csrfToken),
    });

    let parsed: unknown;
    try {
      parsed = JSON.parse(resp.bodyText);
    } catch {
      throw new ReservationError(
        "PLATFORM_ERROR",
        `OpenTable ${operation} returned non-JSON response (HTTP ${resp.status}).`,
        { platform: "opentable", httpStatus: resp.status, bookingUrl },
      );
    }

    assertNoPersistedQueryError(parsed, operation);

    if (resp.status >= 400) {
      throw new ReservationError(
        "PLATFORM_ERROR",
        `OpenTable ${operation} failed with HTTP ${resp.status}.`,
        { platform: "opentable", httpStatus: resp.status, bookingUrl },
      );
    }

    return parsed as T;
  }

  async fetchSsrPage(path: string, bookingUrl?: string): Promise<{
    url: string;
    html: string;
    state: Record<string, unknown> | null;
  }> {
    this.rateLimiter.consumeOrThrow("opentable");
    const resp = await this.cdp.fetchSameOrigin(path, {
      method: "GET",
      headers: { Accept: "text/html,application/xhtml+xml" },
    });

    detectChallengeResponse(resp, { expectJson: false, bookingUrl });

    if (resp.status >= 400) {
      throw new ReservationError(
        "PLATFORM_ERROR",
        `OpenTable SSR page ${path} returned HTTP ${resp.status}.`,
        { platform: "opentable", httpStatus: resp.status, bookingUrl },
      );
    }

    const extractedCsrf = extractCsrfTokenFromHtml(resp.bodyText);
    if (extractedCsrf) {
      this.cdp.setCsrfToken?.(extractedCsrf);
    }

    return {
      url: resp.url,
      html: resp.bodyText,
      state: extractSsrState(resp.bodyText),
    };
  }

  async postBookingJson<T>(
    path: string,
    payload: Record<string, unknown>,
    bookingUrl: string,
  ): Promise<T> {
    this.rateLimiter.consumeOrThrow("opentable");
    const csrfToken = await this.cdp.getCsrfToken?.();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (csrfToken) {
      headers["x-csrf-token"] = csrfToken;
    }

    const resp = await this.cdp.fetchSameOrigin(path, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });

    logStderr("info", "OpenTable booking POST", {
      platform: "opentable",
      path,
      status: resp.status,
      csrf_present: Boolean(csrfToken),
    });

    detectChallengeResponse(resp, {
      expectJson: true,
      bookingUrl,
      hasCsrfToken: Boolean(csrfToken),
    });

    let parsed: unknown;
    try {
      parsed = JSON.parse(resp.bodyText);
    } catch {
      throw new ReservationError(
        "CHALLENGE_REQUIRED",
        "OpenTable returned an unexpected non-JSON booking response. Complete booking in Chrome.",
        { platform: "opentable", httpStatus: resp.status, bookingUrl },
      );
    }

    if (resp.status === 409 || resp.status === 410) {
      throw new ReservationError(
        "SLOT_GONE",
        "This OpenTable time slot is no longer available.",
        { platform: "opentable", httpStatus: resp.status, bookingUrl },
      );
    }

    if (resp.status >= 400) {
      const msg = extractOpenTableErrorMessage(parsed) ?? `OpenTable booking returned HTTP ${resp.status}`;
      const lowerMsg = msg.toLowerCase();
      if (lowerMsg.includes("card") || lowerMsg.includes("payment") || lowerMsg.includes("cvv")) {
        throw new ReservationError("CARD_REQUIRED", `${msg} Complete payment/card verification in Chrome.`, {
          platform: "opentable",
          httpStatus: resp.status,
          bookingUrl,
        });
      }
      if (lowerMsg.includes("unavailable") || lowerMsg.includes("no longer available")) {
        throw new ReservationError("SLOT_GONE", msg, {
          platform: "opentable",
          httpStatus: resp.status,
          bookingUrl,
        });
      }
      throw new ReservationError("PLATFORM_ERROR", msg, {
        platform: "opentable",
        httpStatus: resp.status,
        bookingUrl,
      });
    }

    return parsed as T;
  }
}

// Type guard note: CdpFetchResult doesn't have okStatus, let's check resp.status directly.
function extractOpenTableErrorMessage(parsed: unknown): string | undefined {
  if (!parsed || typeof parsed !== "object") return undefined;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.errorMessage === "string") return obj.errorMessage;
  if (typeof obj.message === "string") return obj.message;
  if (Array.isArray(obj.errors) && obj.errors[0] && typeof obj.errors[0] === "object") {
    const first = obj.errors[0] as Record<string, unknown>;
    if (typeof first.message === "string") return first.message;
  }
  return undefined;
}
