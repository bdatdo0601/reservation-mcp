import { chromium, type Browser } from "playwright-core";
import { logStderr } from "../errors.js";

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

function looksLikeJwtOrToken(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 20) return false;
  if (trimmed.startsWith("eyJ") && trimmed.split(".").length === 3) {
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
  for (const cookie of cookies) {
    if (cookie.domain && !cookie.domain.includes("resy.com")) {
      continue;
    }
    const lower = cookie.name.toLowerCase();
    if (TOKEN_COOKIE_NAMES.includes(lower) || (lower.includes("resy") && lower.includes("auth"))) {
      const token = tryExtractTokenFromString(decodeURIComponent(cookie.value));
      if (token) return token;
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

/**
 * Connect-only extraction of Resy auth token from a signed-in Chrome session over CDP.
 * Never launches a browser, never opens login dialogs, and never disrupts active tabs.
 */
export async function extractResyTokenFromCdp(
  cdpUrl: string,
  options: ResyCdpExtractOptions = {},
): Promise<string | undefined> {
  const timeoutMs = Math.min(options.timeoutMs ?? 5_000, 5_000);
  let browser: Browser | null = null;

  try {
    browser = await chromium.connectOverCDP(cdpUrl, { timeout: timeoutMs });
    for (const ctx of browser.contexts()) {
      const cookies = await ctx.cookies(["https://resy.com", "https://api.resy.com"]).catch(() => []);
      const storageEntries: StorageEntryLike[] = [];

      for (const page of ctx.pages()) {
        if (page.isClosed()) continue;
        try {
          const url = new URL(page.url());
          if (!url.hostname.endsWith("resy.com")) continue;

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

      const found = findResyTokenInStorage(cookies, storageEntries);
      if (found) {
        return found;
      }
    }
    return undefined;
  } catch (err) {
    logStderr("info", "Resy CDP token fallback unavailable", {
      platform: "resy",
      reason: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}
