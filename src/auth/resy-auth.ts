import { resolveResyAuthToken as resolveEnvOrKeychain } from "./keychain.js";
import { readOnePasswordSecret } from "./onepassword.js";
import { extractResyTokenFromCdp } from "./resy-cdp.js";

export type ResyAuthSource = "1password" | "env" | "keychain" | "chrome_cdp" | "none";

export interface ResolvedResyAuth {
  token?: string;
  source: ResyAuthSource;
}

export interface ResyAuthResolverOptions {
  envToken?: string;
  opRef?: string;
  opServiceAccountTokenFile?: string;
  allowCdpFallback?: boolean;
  chromeCdpUrl?: string;
  cacheTtlMs?: number;
  now?: () => number;
  readOpSecret?: (opRef: string) => Promise<string | undefined>;
  readEnvOrKeychain?: (envToken?: string) => Promise<{ token?: string; source: "env" | "keychain" | "none" }>;
  readFromCdp?: (cdpUrl: string) => Promise<string | undefined>;
}

/**
 * Resolves Resy auth across live sources with a bounded in-memory TTL cache:
 * 1. 1Password op:// reference (`RESY_AUTH_TOKEN_OP_REF`) — supports live rotation without restart
 * 2. Environment variable (`RESY_AUTH_TOKEN`)
 * 3. macOS Keychain (`reservation-mcp` / `resy-auth-token`)
 * 4. Signed-in Chrome CDP `resy.com` session (`CHROME_CDP_URL`, opt-out via `RESY_AUTH_FROM_CDP=false`)
 */
export class ResyAuthResolver {
  private readonly envToken?: string;
  private readonly opRef?: string;
  private readonly allowCdpFallback: boolean;
  private readonly chromeCdpUrl?: string;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private readonly readOpSecretFn: (opRef: string) => Promise<string | undefined>;
  private readonly readEnvOrKeychainFn: (
    envToken?: string,
  ) => Promise<{ token?: string; source: "env" | "keychain" | "none" }>;
  private readonly readFromCdpFn: (cdpUrl: string) => Promise<string | undefined>;

  private cached?: { result: ResolvedResyAuth; expiresAtMs: number };

  constructor(options: ResyAuthResolverOptions = {}) {
    this.envToken = options.envToken?.trim() || undefined;
    this.opRef = options.opRef?.trim() || undefined;
    this.allowCdpFallback = options.allowCdpFallback ?? true;
    this.chromeCdpUrl = options.chromeCdpUrl?.trim() || undefined;
    this.cacheTtlMs = options.cacheTtlMs ?? 300_000;
    this.now = options.now ?? (() => Date.now());
    this.readOpSecretFn =
      options.readOpSecret ??
      ((ref) =>
        readOnePasswordSecret(ref, {
          serviceAccountTokenFile: options.opServiceAccountTokenFile,
        }));
    this.readEnvOrKeychainFn =
      options.readEnvOrKeychain ?? ((envTok) => resolveEnvOrKeychain(envTok));
    this.readFromCdpFn =
      options.readFromCdp ?? ((url) => extractResyTokenFromCdp(url));
  }

  invalidate(): void {
    this.cached = undefined;
  }

  async resolve(options: {
    forceRefresh?: boolean;
    skipEnvFallback?: boolean;
  } = {}): Promise<ResolvedResyAuth> {
    const currentNow = this.now();
    if (!options.forceRefresh && this.cached && currentNow < this.cached.expiresAtMs) {
      return this.cached.result;
    }

    let resolved: ResolvedResyAuth = { source: "none" };

    if (this.opRef) {
      const opToken = await this.readOpSecretFn(this.opRef);
      if (opToken) {
        resolved = { token: opToken, source: "1password" };
      }
    }

    if (!resolved.token) {
      const envArg = options.skipEnvFallback ? undefined : this.envToken;
      const envOrKc = await this.readEnvOrKeychainFn(envArg);
      if (envOrKc.token) {
        resolved = { token: envOrKc.token, source: envOrKc.source };
      }
    }

    if (!resolved.token && this.allowCdpFallback && this.chromeCdpUrl) {
      const cdpToken = await this.readFromCdpFn(this.chromeCdpUrl);
      if (cdpToken) {
        resolved = { token: cdpToken, source: "chrome_cdp" };
      }
    }

    if (resolved.token) {
      this.cached = {
        result: resolved,
        expiresAtMs: currentNow + this.cacheTtlMs,
      };
    } else {
      this.cached = undefined;
    }

    return resolved;
  }

  /**
   * Called once after a 401/419 response. Clears cache and re-resolves from live sources
   * (skipping static env var so a stale RESY_AUTH_TOKEN never masks a refreshed Keychain/1P/CDP token).
   * Returns the refreshed auth only if it differs from `failedToken`.
   */
  async refreshAfterAuthFailure(failedToken: string): Promise<ResolvedResyAuth | null> {
    this.invalidate();
    const fresh = await this.resolve({
      forceRefresh: true,
      skipEnvFallback: true,
    });
    if (fresh.token && fresh.token !== failedToken) {
      return fresh;
    }
    return null;
  }
}
