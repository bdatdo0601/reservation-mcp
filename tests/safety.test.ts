import { describe, expect, it } from "vitest";
import { resolveResyAuthToken } from "../src/auth/keychain.js";
import { loadConfig } from "../src/config.js";
import { ReservationError, redactSecrets, serializeError } from "../src/errors.js";
import { formatRestaurantId, parseRestaurantId } from "../src/platforms/types.js";
import { PreviewStore } from "../src/preview-store.js";
import { TokenBucketRateLimiter } from "../src/rate-limit.js";

describe("PreviewStore", () => {
  it("enforces single-use consumption and 3-minute TTL", () => {
    let now = 1_700_000_000_000;
    const store = new PreviewStore({ ttlMs: 180_000, now: () => now });

    const { previewId, expiresAt } = store.create({
      platform: "resy",
      restaurantId: "resy:1234",
      rawRestaurantId: "1234",
      slotId: "slot_abc",
      date: "2026-12-10",
      time: "19:30",
      partySize: 2,
      requiresCard: true,
      bookingMode: "api",
      providerData: { bookToken: "bt_secret" },
    });

    expect(previewId).toMatch(/^prv_/);
    expect(expiresAt).toBe(new Date(now + 180_000).toISOString());

    const consumed = store.consume(previewId);
    expect(consumed.restaurantId).toBe("resy:1234");

    // Reusing the same preview_id must fail
    expect(() => store.consume(previewId)).toThrowError(ReservationError);
    try {
      store.consume(previewId);
    } catch (err) {
      expect((err as ReservationError).code).toBe("PREVIEW_EXPIRED");
    }

    // Expired preview must fail
    const second = store.create({
      platform: "opentable",
      restaurantId: "opentable:999",
      rawRestaurantId: "999",
      slotId: "ot_slot",
      date: "2026-12-11",
      time: "20:00",
      partySize: 4,
      requiresCard: false,
      bookingMode: "handoff",
      providerData: {},
    });
    now += 180_001;
    expect(() => store.consume(second.previewId)).toThrowError(ReservationError);
    try {
      store.consume(second.previewId);
    } catch (err) {
      expect((err as ReservationError).code).toBe("PREVIEW_EXPIRED");
    }
  });
});

describe("TokenBucketRateLimiter", () => {
  it("enforces conservative per-platform limits and refills over time", () => {
    let now = 1_000_000;
    const limiter = new TokenBucketRateLimiter({ maxPerMinute: 3, now: () => now });

    expect(limiter.tryConsume("resy")).toBe(true);
    expect(limiter.tryConsume("resy")).toBe(true);
    expect(limiter.tryConsume("resy")).toBe(true);
    expect(limiter.tryConsume("resy")).toBe(false);

    // Other platform has an independent bucket
    expect(limiter.tryConsume("opentable")).toBe(true);

    expect(() => limiter.consumeOrThrow("resy")).toThrowError(ReservationError);

    // Advance 20s -> refills 1 token (3/min = 1 per 20s)
    now += 20_000;
    expect(limiter.tryConsume("resy")).toBe(true);
    expect(limiter.tryConsume("resy")).toBe(false);
  });
});

describe("Secret redaction and error serialization", () => {
  it("redacts tokens, cookies, api keys, and contact info", () => {
    const redacted = redactSecrets({
      preview_id: "prv_keep_me",
      csrf_present: false,
      csrfToken: "secret-csrf-value",
      authToken: "secret-jwt-token",
      cookie: "_abck=supersecret; session=123",
      user: {
        email: "diner@example.com",
        phoneNumber: "+1 415 555 0199",
      },
      header: 'ResyAPI api_key="key12345" Bearer my-secret-token',
    }) as Record<string, unknown>;

    expect(redacted.preview_id).toBe("prv_keep_me");
    expect(redacted.csrf_present).toBe(false);
    expect(redacted.csrfToken).toBe("[REDACTED]");
    expect(redacted.authToken).toBe("[REDACTED]");
    expect(redacted.cookie).toBe("[REDACTED]");
    expect((redacted.user as Record<string, unknown>).email).toBe("[REDACTED]");
    expect((redacted.user as Record<string, unknown>).phoneNumber).toBe("[REDACTED]");
    expect(redacted.header).toContain('api_key="[REDACTED]"');
    expect(redacted.header).toContain("Bearer [REDACTED]");
  });

  it("serializes ReservationError cleanly without leaking secrets", () => {
    const err = new ReservationError(
      "CHALLENGE_REQUIRED",
      "Challenge triggered for diner@example.com with Bearer abcdef123456",
      {
        platform: "opentable",
        httpStatus: 403,
        bookingUrl: "https://www.opentable.com/booking/experiences-availability?rid=123",
        details: { cookie: "secret", attempt: 1 },
      },
    );

    const out = serializeError(err);
    expect(out.code).toBe("CHALLENGE_REQUIRED");
    expect(out.platform).toBe("opentable");
    expect(out.http_status).toBe(403);
    expect(out.booking_url).toBe("https://www.opentable.com/booking/experiences-availability?rid=123");
    expect(out.message).not.toContain("diner@example.com");
    expect(out.message).not.toContain("abcdef123456");
    expect(out.details).toEqual({ cookie: "[REDACTED]", attempt: 1 });
  });
});

describe("Restaurant ID helpers & Keychain precedence", () => {
  it("formats and parses normalized restaurant IDs", () => {
    expect(formatRestaurantId("resy", 42)).toBe("resy:42");
    expect(parseRestaurantId("resy:42")).toEqual({ platform: "resy", rawId: "42" });
    expect(parseRestaurantId("opentable:98765")).toEqual({
      platform: "opentable",
      rawId: "98765",
    });
    expect(() => parseRestaurantId("yelp:123")).toThrowError(ReservationError);
    expect(() => parseRestaurantId("1234")).toThrowError(ReservationError);
  });

  it("prefers environment token over macOS Keychain", async () => {
    const fromEnv = await resolveResyAuthToken("env-token-123", {
      platform: "darwin",
      runner: async () => ({ stdout: "keychain-token-456\n", stderr: "" }),
    });
    expect(fromEnv).toEqual({ token: "env-token-123", source: "env" });

    const fromKeychain = await resolveResyAuthToken(undefined, {
      platform: "darwin",
      runner: async () => ({ stdout: "keychain-token-456\n", stderr: "" }),
    });
    expect(fromKeychain).toEqual({ token: "keychain-token-456", source: "keychain" });

    const nonDarwin = await resolveResyAuthToken(undefined, { platform: "linux" });
    expect(nonDarwin).toEqual({ source: "none" });
  });

  it("validates HTTP config requires loopback host and MCP_API_KEY", () => {
    expect(() =>
      loadConfig({ MCP_TRANSPORT: "http", MCP_HTTP_HOST: "0.0.0.0", MCP_API_KEY: "123456789012" }, []),
    ).toThrowError(ReservationError);

    expect(() =>
      loadConfig({ MCP_TRANSPORT: "http", MCP_HTTP_HOST: "127.0.0.1" }, []),
    ).toThrowError(ReservationError);

    const ok = loadConfig(
      { MCP_TRANSPORT: "http", MCP_HTTP_HOST: "127.0.0.1", MCP_API_KEY: "super-secret-api-key" },
      [],
    );
    expect(ok.transport).toBe("http");
  });
});
