import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ReservationError } from "../src/errors.js";
import { ResyAdapter } from "../src/platforms/resy/adapter.js";
import { ResyClient } from "../src/platforms/resy/client.js";
import { TokenBucketRateLimiter } from "../src/rate-limit.js";

function loadFixture(name: string): unknown {
  return JSON.parse(
    readFileSync(new URL(`./fixtures/resy/${name}`, import.meta.url), "utf8"),
  );
}

describe("ResyAdapter (recorded fixtures)", () => {
  function createAdapter(handler: (url: URL, init?: RequestInit) => Response) {
    const client = new ResyClient({
      baseUrl: "https://api.resy.com",
      apiKey: "test-public-api-key",
      timeoutMs: 5_000,
      rateLimiter: new TokenBucketRateLimiter({ maxPerMinute: 30 }),
      resolveAuth: async () => ({ token: "test-resy-auth-token", source: "env" }),
      fetchImpl: async (input, init) => handler(new URL(String(input)), init),
    });
    return new ResyAdapter(client);
  }

  it("checks health via /2/user", async () => {
    const adapter = createAdapter((url) => {
      expect(url.pathname).toBe("/2/user");
      return new Response(JSON.stringify(loadFixture("user.json")), { status: 200 });
    });

    const health = await adapter.health();
    expect(health.ready).toBe(true);
    expect(health.configured).toBe(true);
    expect(health.auth_source).toBe("env");
    expect(health.details).toContain("1 saved payment method");
  });

  it("searches restaurants via POST /3/venuesearch/search and normalizes IDs", async () => {
    const adapter = createAdapter((url, init) => {
      expect(url.pathname).toBe("/3/venuesearch/search");
      expect(init?.method).toBe("POST");
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      expect(body.query).toBe("Carbone");
      return new Response(JSON.stringify(loadFixture("venuesearch.json")), { status: 200 });
    });

    const results = await adapter.searchRestaurants({
      query: "Carbone",
      location: "New York",
      date: "2026-12-10",
      partySize: 2,
    });

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      id: "resy:54602",
      platform: "resy",
      raw_id: "54602",
      name: "Carbone",
      neighborhood: "Greenwich Village",
      cuisine: "Italian, American",
      price_range: "$$$$",
      rating: 4.8,
    });

    // Matched NJ metro city sends local coordinates + 24,140m radius (and honors radiusMiles)
    const weehawkenAdapter = createAdapter((_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        geo?: { latitude: number; longitude: number; radius: number };
        query?: string;
      };
      expect(body.geo).toEqual({ latitude: 40.7695, longitude: -74.0204, radius: 40_234 });
      expect(body.query).toBe("hot pot");
      return new Response(JSON.stringify(loadFixture("venuesearch.json")), { status: 200 });
    });
    await weehawkenAdapter.searchRestaurants({
      query: "hot pot",
      location: "Weehawken NJ",
      radiusMiles: 25,
    });

    // Compound word zero-hit fallback: "hotpot" -> "hot pot"
    const seenQueries: string[] = [];
    const fallbackAdapter = createAdapter((_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
      seenQueries.push(body.query ?? "");
      if (body.query === "hotpot") {
        return new Response(JSON.stringify({ search: { hits: [] } }), { status: 200 });
      }
      return new Response(JSON.stringify(loadFixture("venuesearch.json")), { status: 200 });
    });
    const fallbackHits = await fallbackAdapter.searchRestaurants({
      query: "hotpot",
      location: "Weehawken NJ",
    });
    expect(seenQueries).toEqual(["hotpot", "hot pot"]);
    expect(fallbackHits).toHaveLength(1);

    // Unknown town omits geo and appends location to query instead of defaulting to Manhattan
    const unknownCityAdapter = createAdapter((_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        geo?: unknown;
        query?: string;
      };
      expect(body.geo).toBeUndefined();
      expect(body.query).toBe("hot pot Burlington VT");
      return new Response(JSON.stringify(loadFixture("venuesearch.json")), { status: 200 });
    });
    await unknownCityAdapter.searchRestaurants({ query: "hot pot", location: "Burlington VT" });
  });

  it("checks availability and sorts by preferred_time", async () => {
    const adapter = createAdapter(() =>
      new Response(JSON.stringify(loadFixture("find.json")), { status: 200 }),
    );

    const avail = await adapter.checkAvailability({
      rawRestaurantId: "54602",
      date: "2026-12-10",
      partySize: 2,
      preferredTime: "21:00",
    });

    expect(avail.restaurant_name).toBe("Carbone");
    expect(avail.slots).toHaveLength(2);
    expect(avail.slots[0]?.time).toBe("21:15");
    expect(avail.slots[1]?.requires_card).toBe(true);
    expect(avail.slots[1]?.cancellation_fee).toBe("$50.00");
  });

  it("previews booking with fees + payment method and confirms via POST /3/book", async () => {
    let bookBody = "";
    const adapter = createAdapter((url, init) => {
      if (url.pathname === "/3/details") {
        return new Response(JSON.stringify(loadFixture("details.json")), { status: 200 });
      }
      if (url.pathname === "/3/book") {
        bookBody = String(init?.body ?? "");
        return new Response(
          JSON.stringify({ resy_token: "resy_tok_new_123", reservation_id: 999222 }),
          { status: 201 },
        );
      }
      throw new Error(`Unexpected path: ${url.pathname}`);
    });

    const preview = await adapter.previewBooking({
      rawRestaurantId: "54602",
      slotId: "rgs://resy/54602/9101/2/2026-12-10/2026-12-10/19:30:00/2/Dining Room",
      date: "2026-12-10",
      partySize: 2,
    });

    expect(preview.cancellationFee).toBe("$50.00");
    expect(preview.requiresCard).toBe(true);
    expect(preview.providerData.paymentMethodId).toBe(778899);

    const confirmed = await adapter.confirmBooking(preview);
    expect(confirmed.status).toBe("confirmed");
    expect(confirmed.reservation_id).toBe("resy_tok_new_123");
    expect(bookBody).toContain("book_token=book_token_fixture_xyz");
    expect(bookBody).toContain(encodeURIComponent('{"id":778899}'));
  });

  it("lists reservations and enforces dry-run vs confirm cancel", async () => {
    let cancelCalled = false;
    const adapter = createAdapter((url, init) => {
      if (url.pathname === "/3/user/reservations") {
        return new Response(JSON.stringify(loadFixture("reservations.json")), { status: 200 });
      }
      if (url.pathname === "/3/book" && init?.method === "DELETE") {
        cancelCalled = true;
        expect(url.searchParams.get("resy_token")).toBe("resy_tok_abc123");
        return new Response(JSON.stringify({}), { status: 200 });
      }
      throw new Error(`Unexpected path: ${url.pathname}`);
    });

    const list = await adapter.listReservations(false);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      reservation_id: "resy_tok_abc123",
      restaurant_id: "resy:54602",
      restaurant_name: "Carbone",
      cancellable: true,
    });

    const dryRun = await adapter.cancelReservation("resy_tok_abc123", false);
    expect(dryRun.status).toBe("dry_run");
    expect(cancelCalled).toBe(false);

    const cancelled = await adapter.cancelReservation("resy_tok_abc123", true);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelCalled).toBe(true);
  });

  it("maps HTTP 401 and 419 to AUTH_EXPIRED and 412 to SLOT_GONE", async () => {
    const adapter419 = createAdapter(() => new Response("{}", { status: 419 }));
    await expect(adapter419.listReservations(false)).rejects.toMatchObject({
      code: "AUTH_EXPIRED",
      platform: "resy",
      httpStatus: 419,
    });

    const adapter412 = createAdapter(() => new Response("{}", { status: 412 }));
    await expect(
      adapter412.previewBooking({
        rawRestaurantId: "54602",
        slotId: "slot_gone",
        date: "2026-12-10",
        partySize: 2,
      }),
    ).rejects.toBeInstanceOf(ReservationError);

    await expect(
      adapter412.previewBooking({
        rawRestaurantId: "54602",
        slotId: "slot_gone",
        date: "2026-12-10",
        partySize: 2,
      }),
    ).rejects.toMatchObject({ code: "SLOT_GONE" });
  });
});
