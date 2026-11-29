import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveCdpEndpoint } from "../src/auth/cdp-endpoint.js";
import { readOnePasswordSecret, writeOnePasswordSecret } from "../src/auth/onepassword.js";
import { ResyAuthResolver } from "../src/auth/resy-auth.js";
import { findResyTokenCandidates, findResyTokenInStorage } from "../src/auth/resy-cdp.js";
import { ResyClient } from "../src/platforms/resy/client.js";
import { TokenBucketRateLimiter } from "../src/rate-limit.js";

describe("1Password CLI helpers", () => {
  it("loads OP_SERVICE_ACCOUNT_TOKEN from fallback file and reads/writes op:// refs", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "rmcp-op-test-"));
    const tokenFile = path.join(tmpDir, "op-service-account.token");
    await writeFile(tokenFile, "ops_sa_token_test\n", "utf8");

    try {
      let seenEnvToken: string | undefined;
      let seenArgs: string[] = [];

      const secret = await readOnePasswordSecret("op://Fleet-Agent/Resy/auth_token", {
        serviceAccountTokenFile: tokenFile,
        env: {},
        opBinary: "/opt/homebrew/bin/op",
        runner: async (_bin, args, env) => {
          seenArgs = args;
          seenEnvToken = env.OP_SERVICE_ACCOUNT_TOKEN;
          return { stdout: "resy-live-op-token\n", stderr: "" };
        },
      });

      expect(secret).toBe("resy-live-op-token");
      expect(seenEnvToken).toBe("ops_sa_token_test");
      expect(seenArgs).toEqual(["read", "op://Fleet-Agent/Resy/auth_token", "--no-newline"]);

      await writeOnePasswordSecret("op://Fleet-Agent/Resy/auth_token", "new-token-value", {
        serviceAccountTokenFile: tokenFile,
        env: {},
        opBinary: "/opt/homebrew/bin/op",
        runner: async (_bin, args, env) => {
          seenArgs = args;
          seenEnvToken = env.OP_SERVICE_ACCOUNT_TOKEN;
          return { stdout: "", stderr: "" };
        },
      });
      expect(seenArgs).toEqual([
        "item",
        "edit",
        "Resy",
        "--vault",
        "Fleet-Agent",
        "auth_token=new-token-value",
      ]);

      // Falls back to `op item create` if item does not exist yet
      const calls: string[][] = [];
      await writeOnePasswordSecret("op://Fleet-Agent/Resy/auth_token", "created-token", {
        serviceAccountTokenFile: tokenFile,
        env: {},
        opBinary: "/opt/homebrew/bin/op",
        runner: async (_bin, args) => {
          calls.push(args);
          if (args[1] === "edit") {
            throw new Error('"Resy" isn\'t an item in the "Fleet-Agent" vault.');
          }
          return { stdout: "", stderr: "" };
        },
      });
      expect(calls).toHaveLength(2);
      expect(calls[1]).toEqual([
        "item",
        "create",
        "--category",
        "API Credential",
        "--title",
        "Resy",
        "--vault",
        "Fleet-Agent",
        "auth_token[password]=created-token",
      ]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("resolveCdpEndpoint", () => {
  it("supports ws:// passthrough, /json/version, and DevToolsActivePort fallback on 404", async () => {
    expect(await resolveCdpEndpoint("ws://127.0.0.1:9222/devtools/browser/abc")).toEqual({
      wsEndpoint: "ws://127.0.0.1:9222/devtools/browser/abc",
      source: "ws_url",
    });

    const fromVersion = await resolveCdpEndpoint("http://127.0.0.1:9222", {
      candidateFiles: [],
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/from-json" }),
          { status: 200 },
        ),
    });
    expect(fromVersion).toEqual({
      wsEndpoint: "ws://127.0.0.1:9222/devtools/browser/from-json",
      source: "json_version",
    });

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "rmcp-cdp-test-"));
    const activePortFile = path.join(tmpDir, "DevToolsActivePort");
    await writeFile(activePortFile, "9222\n/devtools/browser/from-active-port\n", "utf8");

    try {
      const fromActivePort = await resolveCdpEndpoint("http://127.0.0.1:9222", {
        candidateFiles: [activePortFile],
        fetchImpl: async () => new Response("", { status: 404 }),
      });
      expect(fromActivePort).toEqual({
        wsEndpoint: "ws://127.0.0.1:9222/devtools/browser/from-active-port",
        source: "devtools_active_port",
      });

      // Mismatched port in DevToolsActivePort must not be accepted
      await expect(
        resolveCdpEndpoint("http://127.0.0.1:9333", {
          candidateFiles: [activePortFile],
          fetchImpl: async () => new Response("", { status: 404 }),
        }),
      ).rejects.toMatchObject({ code: "CDP_UNAVAILABLE" });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("findResyTokenInStorage", () => {
  it("extracts Resy auth tokens from cookies and web storage", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart123456";
    expect(
      findResyTokenInStorage(
        [{ name: "x-resy-auth-token", value: jwt, domain: ".resy.com" }],
        [],
      ),
    ).toBe(jwt);

    expect(
      findResyTokenInStorage(
        [{ name: "authToken", value: jwt, domain: "www.resy.com" }],
        [],
      ),
    ).toBe(jwt);

    expect(
      findResyTokenInStorage(
        [{ name: "custom_session", value: jwt, domain: ".resy.com" }],
        [],
      ),
    ).toBe(jwt);

    expect(
      findResyTokenInStorage(
        [{ name: "x-resy-auth-token", value: jwt, domain: ".other.com" }],
        [{ key: "resy.user", value: JSON.stringify({ auth_token: jwt }) }],
      ),
    ).toBe(jwt);

    expect(
      findResyTokenInStorage([], [{ key: "unrelated", value: "short" }]),
    ).toBeUndefined();
  });

  it("ranks non-expired authToken ahead of expired JWTs and skips analytics/WAF cookies", () => {
    const makeJwt = (expSec: number) => {
      const hdr = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url");
      const pay = Buffer.from(JSON.stringify({ exp: expSec })).toString("base64url");
      return `${hdr}.${pay}.sigpart123456`;
    };

    const nowMs = 1_800_000_000_000;
    const expiredJwt = makeJwt(1_700_000_000);
    const freshJwt = makeJwt(1_900_000_000);
    const analyticsJwt = makeJwt(1_950_000_000);

    const candidates = findResyTokenCandidates(
      [
        { name: "_ga", value: analyticsJwt, domain: ".resy.com" },
        { name: "__cf_bm", value: analyticsJwt, domain: ".resy.com" },
        { name: "production_refresh_token", value: analyticsJwt, domain: ".resy.com" },
        { name: "other_jwt", value: expiredJwt, domain: ".resy.com" },
        { name: "authToken", value: freshJwt, domain: ".resy.com" },
      ],
      [],
      nowMs,
    );

    expect(candidates).toHaveLength(2);
    expect(candidates[0]).toMatchObject({
      token: freshJwt,
      keyName: "authToken",
      isExpired: false,
      priority: 1,
    });
    expect(candidates[1]).toMatchObject({
      token: expiredJwt,
      keyName: "other_jwt",
      isExpired: true,
      priority: 4,
    });
    expect(candidates[1]?.jwtExpIso).toBe(new Date(1_700_000_000 * 1000).toISOString());
  });
});

describe("ResyAuthResolver & single-shot refresh on 401/419", () => {
  it("caches tokens within TTL, prioritizes 1Password, and skips stale env on failure refresh", async () => {
    let now = 1_000_000;
    let opCalls = 0;
    let currentOpToken: string | undefined = "op-token-v1";
    let currentCdpToken: string | undefined = "cdp-token-fresh";

    const resolver = new ResyAuthResolver({
      envToken: "stale-env-token",
      opRef: "op://Fleet-Agent/Resy/auth_token",
      chromeCdpUrl: "http://127.0.0.1:9222",
      cacheTtlMs: 300_000,
      now: () => now,
      readOpSecret: async () => {
        opCalls++;
        return currentOpToken;
      },
      readEnvOrKeychain: async (envTok) =>
        envTok ? { token: envTok, source: "env" } : { source: "none" },
      readFromCdp: async () => currentCdpToken,
    });

    // 1Password takes precedence and caches within TTL
    expect(await resolver.resolve()).toEqual({ token: "op-token-v1", source: "1password" });
    expect(await resolver.resolve()).toEqual({ token: "op-token-v1", source: "1password" });
    expect(opCalls).toBe(1);

    // After TTL expires, re-reads 1Password
    now += 300_001;
    currentOpToken = undefined;
    expect(await resolver.resolve()).toEqual({ token: "stale-env-token", source: "env" });

    // On auth failure of stale-env-token, refreshAfterAuthFailure skips env and falls back to Chrome CDP
    const refreshed = await resolver.refreshAfterAuthFailure("stale-env-token");
    expect(refreshed).toEqual({ token: "cdp-token-fresh", source: "chrome_cdp" });
  });

  it("retries once on HTTP 419 when ResyAuthResolver produces a newer token, and stops if unchanged", async () => {
    let currentOpToken = "expired-token-1";
    const seenTokens: string[] = [];

    const resolver = new ResyAuthResolver({
      opRef: "op://Fleet-Agent/Resy/auth_token",
      allowCdpFallback: false,
      readOpSecret: async () => currentOpToken,
      readEnvOrKeychain: async () => ({ source: "none" }),
    });

    const client = new ResyClient({
      baseUrl: "https://api.resy.com",
      apiKey: "test-public-key",
      timeoutMs: 5_000,
      rateLimiter: new TokenBucketRateLimiter({ maxPerMinute: 30 }),
      authResolver: resolver,
      fetchImpl: async (_input, init) => {
        const headers = init?.headers as Record<string, string>;
        const tok = headers["x-resy-auth-token"] ?? "";
        seenTokens.push(tok);

        if (tok === "expired-token-1") {
          // Simulate external 1Password rotation right before refresh runs
          currentOpToken = "fresh-token-2";
          return new Response("{}", { status: 419 });
        }
        return new Response(
          JSON.stringify({ id: 1, payment_methods: [{ id: 123, is_default: true }] }),
          { status: 200 },
        );
      },
    });

    const user = await client.getUser();
    expect(user.id).toBe(1);
    expect(seenTokens).toEqual(["expired-token-1", "fresh-token-2"]);

    // Now simulate permanent 401 with no newer token -> must not loop, throws AUTH_EXPIRED
    const failingClient = new ResyClient({
      baseUrl: "https://api.resy.com",
      apiKey: "test-public-key",
      timeoutMs: 5_000,
      rateLimiter: new TokenBucketRateLimiter({ maxPerMinute: 30 }),
      authResolver: new ResyAuthResolver({
        opRef: "op://Fleet-Agent/Resy/auth_token",
        allowCdpFallback: false,
        readOpSecret: async () => "still-bad-token",
        readEnvOrKeychain: async () => ({ source: "none" }),
      }),
      fetchImpl: async () => new Response("{}", { status: 401 }),
    });

    await expect(failingClient.getUser()).rejects.toMatchObject({
      code: "AUTH_EXPIRED",
      platform: "resy",
      httpStatus: 401,
    });
  });

  it("skips rejected stale Keychain token and falls back to live Chrome CDP token", async () => {
    let now = 2_000_000;
    let keychainToken = "expired-keychain-token";
    const cdpToken = "fresh-chrome-cdp-token";
    const seenTokens: string[] = [];

    const resolver = new ResyAuthResolver({
      allowCdpFallback: true,
      chromeCdpUrl: "http://127.0.0.1:9222",
      cacheTtlMs: 300_000,
      now: () => now,
      readEnvOrKeychain: async () => ({ token: keychainToken, source: "keychain" }),
      readFromCdp: async (_url, excludeTokens) =>
        excludeTokens?.has(cdpToken) ? undefined : cdpToken,
    });

    const client = new ResyClient({
      baseUrl: "https://api.resy.com",
      apiKey: "test-public-key",
      timeoutMs: 5_000,
      rateLimiter: new TokenBucketRateLimiter({ maxPerMinute: 30 }),
      authResolver: resolver,
      fetchImpl: async (_input, init) => {
        const headers = init?.headers as Record<string, string>;
        const tok = headers["x-resy-auth-token"] ?? "";
        seenTokens.push(tok);
        if (tok === "expired-keychain-token") {
          return new Response("{}", { status: 419 });
        }
        return new Response(
          JSON.stringify({ id: 2, payment_methods: [{ id: 555, is_default: true }] }),
          { status: 200 },
        );
      },
    });

    const user = await client.getUser();
    expect(user.id).toBe(2);
    expect(seenTokens).toEqual(["expired-keychain-token", "fresh-chrome-cdp-token"]);

    // After cache expires, rejected Keychain token stays skipped and CDP token is used directly
    now += 300_001;
    expect(await resolver.resolve()).toEqual({ token: cdpToken, source: "chrome_cdp" });

    // Once Keychain is updated to a brand-new token, resolver picks it up again
    keychainToken = "brand-new-keychain-token";
    expect(await resolver.resolve({ forceRefresh: true })).toEqual({
      token: "brand-new-keychain-token",
      source: "keychain",
    });
  });
});
