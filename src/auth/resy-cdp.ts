import { chromium, type Browser } from "playwright-core";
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

const TOKEN_COOKIE_NAMES = [
  "x-resy-auth-token",
  "resy_auth_token",
  "auth_token",
  "authtoken",
  "token",
];

const TOKEN_STORAGE_KEYS = [
  "x-resy-auth-token",
  "resy_auth_token",
  "auth_token",
  "authtoken",
  "token",
  "auth",
  "user",
];

function isJwtString(value: string): boolean {
  const parts = value.trim().split(".");
  return value.trim().startsWith("eyJ") && parts.length === 3 && parts.every((p) => p.length > 0);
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

/**
 * Pure extraction helper so token discovery from cookies + web storage is unit-testable.
 */
export function findResyTokenInStorage(
  cookies: CdpCookieLike[],
  storageEntries: StorageEntryLike[],
): string | undefined {
  const resyCookies = cookies.filter(
    (c) => !c.domain || c.domain.toLowerCase().includes("resy.com"),
  );

  for (const cookie of resyCookies) {
    const lower = cookie.name.toLowerCase();
    if (TOKEN_COOKIE_NAMES.includes(lower) || (lower.includes("resy") && lower.includes("auth"))) {
      let decoded = cookie.value;
      try {
        decoded = decodeURIComponent(cookie.value);
      } catch {
        // Keep raw value if not valid percent-encoding
      }
      const token = tryExtractTokenFromString(decoded);
      if (token) return token;
    }
  }

  // Secondary cookie pass: any Resy cookie containing a 3-part JWT (e.g. if Resy renames the cookie).
  for (const cookie of resyCookies) {
    let decoded = cookie.value;
    try {
      decoded = decodeURIComponent(cookie.value);
    } catch {
      // Keep raw value
    }
    const cleaned = decoded.trim().replace(/^"|"$/g, "");
    if (isJwtString(cleaned)) {
      return cleaned;
    }
  }

  for (const entry of storageEntries) {
    const lowerKey = entry.key.toLowerCase();
    if (
      TOKEN_STORAGE_KEYS.some((k) => lowerKey === k || lowerKey.includes("resy") || lowerKey.includes("auth"))
    ) {
      const token = tryExtractTokenFromString(entry.value);
      if (token) return token;
    }
  }

  return undefined;
}

export interface ResyCdpExtractOptions {
  timeoutMs?: number;
}

export interface ResyCdpExtractResult {
  token?: string;
  endpointSource?: CdpEndpointSource;
  foundResyTab: boolean;
  resyCookieCount: number;
  error?: string;
}

/**
 * Connect-only extraction of Resy auth token from a signed-in Chrome session over CDP.
 * Returns structured, secret-free diagnostics alongside any extracted token.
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

      const storageEntries: StorageEntryLike[] = [];

      for (const page of ctx.pages()) {
        if (page.isClosed()) continue;
        try {
          const url = new URL(page.url());
          if (!url.hostname.toLowerCase().endsWith("resy.com")) continue;
          foundResyTab = true;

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
          storageEntries.push(...entries);
        } catch {
          // Ignore unreachable or non-HTTP tabs
        }
      }

      const found = findResyTokenInStorage(resyCookies, storageEntries);
      if (found) {
        return {
          token: found,
          endpointSource,
          foundResyTab,
          resyCookieCount,
        };
      }
    }

    return {
      endpointSource,
      foundResyTab,
      resyCookieCount,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logStderr("info", "Resy CDP token extraction unavailable", {
      platform: "resy",
      endpoint_source: endpointSource,
      reason,
    });
    return {
      endpointSource,
      foundResyTab,
      resyCookieCount,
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
