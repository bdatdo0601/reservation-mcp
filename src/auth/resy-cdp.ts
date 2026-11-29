import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { logStderr } from "../errors.js";
import { resolveCdpEndpoint, type CdpEndpointSource } from "./cdp-endpoint.js";

export interface CdpCookieLike {
  name: string;
  value: string;
  domain?: string;
}

export interface StorageEntryLike {
  key: string;
  value: string;
}

export interface ResyTokenCandidate {
  token: string;
  sourceKind: "cookie" | "storage" | "network_header";
  keyName: string;
  domain?: string;
  isJwt: boolean;
  jwtExpIso?: string;
  isExpired: boolean;
  priority: number;
}

const EXACT_AUTH_NAMES = new Set([
  "x-resy-auth-token",
  "resy_auth_token",
  "auth_token",
  "authtoken",
]);

const TOKEN_STORAGE_KEYS = [
  "x-resy-auth-token",
  "resy_auth_token",
  "auth_token",
  "authtoken",
  "token",
  "auth",
  "user",
];

const IGNORED_COOKIE_PREFIXES = [
  "_ga",
  "_gid",
  "_fbp",
  "_gcl_",
  "ajs_",
  "intercom",
  "datadome",
  "__cf",
  "cf_",
  "optanon",
  "forter",
  "amplitude",
  "mp_",
  "segment",
  "g_state",
];

function isIgnoredCookieName(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower.includes("refresh_token") || lower.includes("refreshtoken")) {
    return true;
  }
  return IGNORED_COOKIE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function isJwtString(value: string): boolean {
  const parts = value.trim().split(".");
  return value.trim().startsWith("eyJ") && parts.length === 3 && parts.every((p) => p.length > 0);
}

export function inspectJwtExpiry(
  token: string,
  nowMs = Date.now(),
): { isJwt: boolean; jwtExpIso?: string; isExpired: boolean } {
  if (!isJwtString(token)) {
    return { isJwt: false, isExpired: false };
  }

  try {
    const payloadB64 = token.trim().split(".")[1]!;
    const decoded = Buffer.from(payloadB64, "base64url").toString("utf8");
    const parsed = JSON.parse(decoded) as { exp?: unknown };
    if (typeof parsed.exp === "number" && Number.isFinite(parsed.exp)) {
      const expMs = parsed.exp * 1000;
      return {
        isJwt: true,
        jwtExpIso: new Date(expMs).toISOString(),
        isExpired: nowMs >= expMs,
      };
    }
  } catch {
    // Non-JSON payload or malformed base64url
  }
  return { isJwt: true, isExpired: false };
}

function looksLikeJwtOrToken(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 20) return false;
  if (isJwtString(trimmed)) {
    return true;
  }
  return !/\s/.test(trimmed) && trimmed.length >= 24;
}

function tryExtractTokenFromString(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      for (const field of ["auth_token", "authToken", "token", "x-resy-auth-token", "legacy_token"]) {
        const candidate = obj[field];
        if (typeof candidate === "string" && looksLikeJwtOrToken(candidate)) {
          return candidate.trim();
        }
      }
      if (obj.user && typeof obj.user === "object") {
        const nested = tryExtractTokenFromString(JSON.stringify(obj.user));
        if (nested) return nested;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  const unquoted = trimmed.replace(/^"|"$/g, "");
  return looksLikeJwtOrToken(unquoted) ? unquoted : undefined;
}

function decodeCookieValue(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Collects, ranks, and deduplicates Resy auth token candidates from cookies + web storage.
 * Priority:
 *  1 - non-expired exact auth cookie/storage name (authToken, auth_token, x-resy-auth-token, etc.)
 *  2 - non-expired storage entry with auth/resy/token key or JSON field
 *  3 - non-expired 3-part JWT cookie on *.resy.com (excluding analytics/WAF cookies)
 *  4 - expired candidates (kept last for explicit diagnostics)
 */
export function findResyTokenCandidates(
  cookies: CdpCookieLike[],
  storageEntries: StorageEntryLike[],
  nowMs = Date.now(),
): ResyTokenCandidate[] {
  const candidates: ResyTokenCandidate[] = [];
  const resyCookies = cookies.filter(
    (c) => !c.domain || c.domain.toLowerCase().includes("resy.com"),
  );

  for (const cookie of resyCookies) {
    if (isIgnoredCookieName(cookie.name)) continue;
    const lower = cookie.name.toLowerCase();
    const decoded = decodeCookieValue(cookie.value);
    const isExactName =
      EXACT_AUTH_NAMES.has(lower) || (lower.includes("resy") && lower.includes("auth"));

    if (isExactName) {
      const token = tryExtractTokenFromString(decoded);
      if (token) {
        const jwt = inspectJwtExpiry(token, nowMs);
        candidates.push({
          token,
          sourceKind: "cookie",
          keyName: cookie.name,
          domain: cookie.domain,
          isJwt: jwt.isJwt,
          jwtExpIso: jwt.jwtExpIso,
          isExpired: jwt.isExpired,
          priority: jwt.isExpired ? 4 : 1,
        });
        continue;
      }
    }

    const cleaned = decoded.trim().replace(/^"|"$/g, "");
    if (isJwtString(cleaned)) {
      const jwt = inspectJwtExpiry(cleaned, nowMs);
      candidates.push({
        token: cleaned,
        sourceKind: "cookie",
        keyName: cookie.name,
        domain: cookie.domain,
        isJwt: true,
        jwtExpIso: jwt.jwtExpIso,
        isExpired: jwt.isExpired,
        priority: jwt.isExpired ? 4 : 3,
      });
    }
  }

  for (const entry of storageEntries) {
    const lowerKey = entry.key.toLowerCase();
    const matchesKey = TOKEN_STORAGE_KEYS.some(
      (k) => lowerKey === k || lowerKey.includes("resy") || lowerKey.includes("auth"),
    );
    if (!matchesKey) continue;

    const token = tryExtractTokenFromString(entry.value);
    if (!token) continue;

    const jwt = inspectJwtExpiry(token, nowMs);
    const isExact = EXACT_AUTH_NAMES.has(lowerKey);
    candidates.push({
      token,
      sourceKind: "storage",
      keyName: entry.key,
      isJwt: jwt.isJwt,
      jwtExpIso: jwt.jwtExpIso,
      isExpired: jwt.isExpired,
      priority: jwt.isExpired ? 4 : isExact ? 1 : 2,
    });
  }

  const byToken = new Map<string, ResyTokenCandidate>();
  for (const cand of candidates) {
    const prev = byToken.get(cand.token);
    if (!prev || cand.priority < prev.priority) {
      byToken.set(cand.token, cand);
    }
  }

  return [...byToken.values()].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.isExpired !== b.isExpired) return a.isExpired ? 1 : -1;
    return 0;
  });
}

/**
 * Pure extraction helper returning the highest-priority token candidate.
 */
export function findResyTokenInStorage(
  cookies: CdpCookieLike[],
  storageEntries: StorageEntryLike[],
  nowMs = Date.now(),
): string | undefined {
  const ranked = findResyTokenCandidates(cookies, storageEntries, nowMs);
  return ranked.find((c) => !c.isExpired)?.token ?? ranked[0]?.token;
}

export interface ResyCdpExtractOptions {
  timeoutMs?: number;
  excludeTokens?: Set<string>;
}

export interface ResyCdpExtractResult {
  token?: string;
  candidates: ResyTokenCandidate[];
  endpointSource?: CdpEndpointSource;
  foundResyTab: boolean;
  resyCookieCount: number;
  resyCookieNames: string[];
  resyStorageKeys: string[];
  error?: string;
}

async function captureResyTokenFromTempTab(
  context: BrowserContext,
  timeoutMs: number,
  excludeTokens?: Set<string>,
): Promise<ResyTokenCandidate | undefined> {
  let tempPage: Page | null = null;
  const captureBudgetMs = Math.min(timeoutMs, 12_000);

  try {
    tempPage = await context.newPage();
    let resolveCaptured!: (cand: ResyTokenCandidate | undefined) => void;
    const capturedPromise = new Promise<ResyTokenCandidate | undefined>((resolve) => {
      resolveCaptured = resolve;
    });

    let settled = false;
    let fallbackCandidate: ResyTokenCandidate | undefined;

    const toCandidate = (rawToken: string, keyName: string): ResyTokenCandidate | undefined => {
      const cleaned = rawToken.trim();
      if (!looksLikeJwtOrToken(cleaned)) return undefined;
      if (excludeTokens?.has(cleaned)) return undefined;
      const jwt = inspectJwtExpiry(cleaned);
      return {
        token: cleaned,
        sourceKind: "network_header",
        keyName,
        isJwt: jwt.isJwt,
        jwtExpIso: jwt.jwtExpIso,
        isExpired: jwt.isExpired,
        priority: jwt.isExpired ? 4 : 0,
      };
    };

    const acceptVerifiedToken = (rawToken: string, keyName: string) => {
      if (settled) return;
      const cand = toCandidate(rawToken, keyName);
      if (!cand) return;
      settled = true;
      resolveCaptured(cand);
    };

    tempPage.on("request", (req) => {
      const reqUrl = req.url();
      if (!reqUrl.includes("api.resy.com")) return;
      const headers = req.headers();
      const authHeader = headers["x-resy-auth-token"] ?? headers["x-resy-universal-auth"];
      if (authHeader && !fallbackCandidate) {
        fallbackCandidate = toCandidate(authHeader, "x-resy-auth-token");
      }
    });

    tempPage.on("response", (res) => {
      const resUrl = res.url();
      if (!resUrl.includes("api.resy.com")) return;
      const status = res.status();
      if (status < 200 || status >= 300) return;

      const reqHeaders = res.request().headers();
      const verifiedHeader = reqHeaders["x-resy-auth-token"] ?? reqHeaders["x-resy-universal-auth"];
      if (verifiedHeader) {
        acceptVerifiedToken(verifiedHeader, "x-resy-auth-token");
        return;
      }

      if (resUrl.includes("/auth")) {
        void res
          .json()
          .then((body: unknown) => {
            if (body && typeof body === "object") {
              const rec = body as Record<string, unknown>;
              const tok = rec.token ?? rec.auth_token;
              if (typeof tok === "string") {
                acceptVerifiedToken(tok, "auth_response.token");
              }
            }
          })
          .catch(() => {});
      }
    });

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolveCaptured(fallbackCandidate);
      }
    }, captureBudgetMs);

    try {
      await tempPage.goto("https://resy.com", {
        waitUntil: "domcontentloaded",
        timeout: captureBudgetMs,
      });
      return await capturedPromise;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return undefined;
  } finally {
    if (tempPage && !tempPage.isClosed()) {
      await tempPage.close().catch(() => {});
    }
  }
}

/**
 * Connect-only extraction of Resy auth token from a signed-in Chrome session over CDP.
 * Returns structured, secret-free diagnostics alongside ranked candidates.
 */
export async function extractResyTokenFromCdpDetailed(
  cdpUrl: string,
  options: ResyCdpExtractOptions = {},
): Promise<ResyCdpExtractResult> {
  const timeoutMs = Math.min(options.timeoutMs ?? 15_000, 30_000);
  let browser: Browser | null = null;
  let endpointSource: CdpEndpointSource | undefined;
  let foundResyTab = false;
  let resyCookieCount = 0;
  const cookieNamesSet = new Set<string>();
  const storageKeysSet = new Set<string>();
  const allCandidates: ResyTokenCandidate[] = [];
  let resyContext: BrowserContext | undefined;

  try {
    const resolved = await resolveCdpEndpoint(cdpUrl, {
      timeoutMs: Math.min(timeoutMs, 3_000),
    });
    endpointSource = resolved.source;

    browser = await chromium.connectOverCDP(resolved.wsEndpoint, { timeout: timeoutMs });
    for (const ctx of browser.contexts()) {
      const allCookies = await ctx.cookies().catch(() => []);
      const resyCookies = allCookies.filter((c) => c.domain.toLowerCase().includes("resy.com"));
      resyCookieCount += resyCookies.length;
      if (resyCookies.length > 0 && !resyContext) {
        resyContext = ctx;
      }
      for (const c of resyCookies) {
        cookieNamesSet.add(c.name);
      }

      const storageEntries: StorageEntryLike[] = [];

      for (const page of ctx.pages()) {
        if (page.isClosed()) continue;
        try {
          const url = new URL(page.url());
          if (!url.hostname.toLowerCase().endsWith("resy.com")) continue;
          foundResyTab = true;
          if (!resyContext) {
            resyContext = ctx;
          }

          const entries = await page.evaluate(() => {
            const out: Array<{ key: string; value: string }> = [];
            for (const store of [window.localStorage, window.sessionStorage]) {
              for (let i = 0; i < store.length; i++) {
                const k = store.key(i);
                if (k !== null) {
                  const v = store.getItem(k);
                  if (v !== null) out.push({ key: k, value: v });
                }
              }
            }
            return out;
          });
          for (const e of entries) {
            storageKeysSet.add(e.key);
          }
          storageEntries.push(...entries);
        } catch {
          // Ignore unreachable or non-HTTP tabs
        }
      }

      const filtered = findResyTokenCandidates(resyCookies, storageEntries).filter(
        (c) => !options.excludeTokens?.has(c.token),
      );
      allCandidates.push(...filtered);
    }

    const hasLiveAccessCandidate = allCandidates.some((c) => !c.isExpired);
    if (!hasLiveAccessCandidate) {
      const targetCtx = resyContext ?? browser.contexts()[0];
      if (targetCtx) {
        const netCandidate = await captureResyTokenFromTempTab(
          targetCtx,
          timeoutMs,
          options.excludeTokens,
        );
        if (netCandidate) {
          allCandidates.unshift(netCandidate);
        }
      }
    }

    const deduped = [...new Map(allCandidates.map((c) => [c.token, c])).values()].sort(
      (a, b) => a.priority - b.priority,
    );
    const best = deduped.find((c) => !c.isExpired)?.token ?? deduped[0]?.token;

    return {
      token: best,
      candidates: deduped,
      endpointSource,
      foundResyTab,
      resyCookieCount,
      resyCookieNames: [...cookieNamesSet],
      resyStorageKeys: [...storageKeysSet],
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logStderr("info", "Resy CDP token extraction unavailable", {
      platform: "resy",
      endpoint_source: endpointSource,
      reason,
    });
    return {
      candidates: [],
      endpointSource,
      foundResyTab,
      resyCookieCount,
      resyCookieNames: [...cookieNamesSet],
      resyStorageKeys: [...storageKeysSet],
      error: reason,
    };
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

export async function extractResyTokenFromCdp(
  cdpUrl: string,
  options: ResyCdpExtractOptions = {},
): Promise<string | undefined> {
  const result = await extractResyTokenFromCdpDetailed(cdpUrl, options);
  return result.token;
}
