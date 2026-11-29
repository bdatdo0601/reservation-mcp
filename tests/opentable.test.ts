import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { OpenTableAdapter } from "../src/platforms/opentable/adapter.js";
import type { CdpFetchInit, CdpFetchResult, OpenTableCdpSession } from "../src/platforms/opentable/cdp.js";
import {
  OpenTableClient,
  extractCsrfTokenFromHtml,
  extractSsrState,
} from "../src/platforms/opentable/client.js";
import { TokenBucketRateLimiter } from "../src/rate-limit.js";

function loadFixture(name: string): string {
  return readFileSync(new URL(`./fixtures/opentable/${name}`, import.meta.url), "utf8");
}

function createMockCdp(
  handler: (pathOrUrl: string, init?: CdpFetchInit) => CdpFetchResult,
  csrfToken = "ot-csrf-test-token",
): OpenTableCdpSession {
  return {
    async fetchSameOrigin(pathOrUrl, init) {
      return handler(pathOrUrl, init);
    },
    async getActiveTabStatus() {
      return { connected: true, pageUrl: "https://www.opentable.com/" };
    },
    async getCsrfToken() {
      return csrfToken;
    },
    async close() {},
  };
}

describe("OpenTableAdapter (recorded fixtures)", () => {
  it("extracts CSRF token from HTML and attaches x-csrf-token on GraphQL/booking POSTs", async () => {
    expect(
      extractCsrfTokenFromHtml('<html><head><meta name="csrf-token" content="meta_tok_123"></head></html>'),
    ).toBe("meta_tok_123");
    expect(
      extractCsrfTokenFromHtml('<script>window.__INITIAL_STATE__ = {"csrfToken":"state_tok_456"};</script>'),
    ).toBe("state_tok_456");
    expect(
      extractSsrState('<script id="initial-state" type="application/json">{"multiSearch":{"restaurants":[{"name":"Balthazar"}]}}</script>'),
    ).toEqual({ multiSearch: { restaurants: [{ name: "Balthazar" }] } });

    const seenHeaders: Array<Record<string, string> | undefined> = [];
    const cdp = createMockCdp((pathOrUrl, init) => {
      seenHeaders.push(init?.headers);
      if (pathOrUrl.includes("opname=Autocomplete")) {
        return {
          status: 200,
          contentType: "application/json",
          url: "https://www.opentable.com/dapi/fe/gql?opname=Autocomplete",
          bodyText: loadFixture("autocomplete.json"),
        };
      }
      return {
        status: 200,
        contentType: "application/json",
        url: "https://www.opentable.com/dapi/booking/make-reservation",
        bodyText: JSON.stringify({ confirmationNumber: "OT-1" }),
      };
    }, "live_csrf_789");

    const client = new OpenTableClient({
      baseUrl: "https://www.opentable.com",
      cdpSession: cdp,
      rateLimiter: new TokenBucketRateLimiter({ maxPerMinute: 30 }),
    });
    await client.graphql("Autocomplete", { term: "Balthazar" });
    await client.postBookingJson("/dapi/booking/make-reservation", { restaurantId: 24680 }, "https://www.opentable.com");

    expect(seenHeaders[0]?.["x-csrf-token"]).toBe("live_csrf_789");
    expect(seenHeaders[1]?.["x-csrf-token"]).toBe("live_csrf_789");
  });

  it("parses SSR /s search, JSON-LD fallback, GraphQL autocomplete, availability, and dining-dashboard", async () => {
    let cachedCsrf: string | undefined;
    const cdp: OpenTableCdpSession = {
      async fetchSameOrigin(pathOrUrl) {
        if (pathOrUrl.startsWith("/s?")) {
          return {
            status: 200,
            contentType: "text/html",
            url: "https://www.opentable.com/s?term=Balthazar",
            bodyText: loadFixture("search.html"),
          };
        }
        if (pathOrUrl.includes("opname=Autocomplete")) {
          return {
            status: 200,
            contentType: "application/json",
            url: "https://www.opentable.com/dapi/fe/gql?opname=Autocomplete",
            bodyText: loadFixture("autocomplete.json"),
          };
        }
        if (pathOrUrl.includes("opname=RestaurantsAvailability")) {
          return {
            status: 200,
            contentType: "application/json",
            url: "https://www.opentable.com/dapi/fe/gql?opname=RestaurantsAvailability",
            bodyText: loadFixture("availability.json"),
          };
        }
        if (pathOrUrl.includes("/user/dining-dashboard")) {
          return {
            status: 200,
            contentType: "text/html",
            url: "https://www.opentable.com/user/dining-dashboard",
            bodyText: loadFixture("dashboard.html"),
          };
        }
        throw new Error(`Unexpected path: ${pathOrUrl}`);
      },
      async getActiveTabStatus() {
        return { connected: true, pageUrl: "https://www.opentable.com/" };
      },
      async getCsrfToken() {
        return cachedCsrf;
      },
      setCsrfToken(token: string) {
        cachedCsrf = token;
      },
      async close() {},
    };

    const client = new OpenTableClient({
      baseUrl: "https://www.opentable.com",
      cdpSession: cdp,
      rateLimiter: new TokenBucketRateLimiter({ maxPerMinute: 30 }),
    });
    const adapter = new OpenTableAdapter(client, "handoff");

    const restaurants = await adapter.searchRestaurants({
      query: "Balthazar",
      location: "New York",
    });
    expect(restaurants).toHaveLength(1);
    expect(restaurants[0]).toMatchObject({
      id: "opentable:24680",
      platform: "opentable",
      raw_id: "24680",
      name: "Balthazar",
      neighborhood: "SoHo",
      cuisine: "French",
      url: "https://www.opentable.com/r/balthazar-new-york",
    });
    expect(cachedCsrf).toBe("ssr-csrf-token-from-search");

    // Verify JSON-LD fallback when __INITIAL_STATE__ has no restaurants
    const jsonLdCdp = createMockCdp(() => ({
      status: 200,
      contentType: "text/html",
      url: "https://www.opentable.com/s?term=Balthazar",
      bodyText: `<html><head><script type="application/ld+json">${JSON.stringify({
        "@type": "ItemList",
        itemListElement: [
          {
            "@type": "ListItem",
            item: {
              "@type": "Restaurant",
              name: "Balthazar",
              url: "https://www.opentable.com/r/balthazar-24680",
              servesCuisine: "French",
              priceRange: "$$$",
            },
          },
        ],
      })}</script></head></html>`,
    }));
    const jsonLdAdapter = new OpenTableAdapter(
      new OpenTableClient({
        baseUrl: "https://www.opentable.com",
        cdpSession: jsonLdCdp,
        rateLimiter: new TokenBucketRateLimiter({ maxPerMinute: 30 }),
      }),
      "handoff",
    );
    const jsonLdResults = await jsonLdAdapter.searchRestaurants({
      query: "Balthazar",
      location: "New York",
    });
    expect(jsonLdResults[0]).toMatchObject({
      id: "opentable:24680",
      name: "Balthazar",
      cuisine: "French",
    });

    // Verify GraphQL Autocomplete fallback when SSR page has empty HTML
    const gqlFallbackCdp = createMockCdp((pathOrUrl) => {
      if (pathOrUrl.startsWith("/s?")) {
        return {
          status: 200,
          contentType: "text/html",
          url: "https://www.opentable.com/s?term=Balthazar",
          bodyText: "<html><body></body></html>",
        };
      }
      return {
        status: 200,
        contentType: "application/json",
        url: "https://www.opentable.com/dapi/fe/gql?opname=Autocomplete",
        bodyText: loadFixture("autocomplete.json"),
      };
    });
    const gqlFallbackAdapter = new OpenTableAdapter(
      new OpenTableClient({
        baseUrl: "https://www.opentable.com",
        cdpSession: gqlFallbackCdp,
        rateLimiter: new TokenBucketRateLimiter({ maxPerMinute: 30 }),
      }),
      "handoff",
    );
    const gqlResults = await gqlFallbackAdapter.searchRestaurants({
      query: "Balthazar",
      location: "New York",
    });
    expect(gqlResults[0]?.id).toBe("opentable:24680");

    const avail = await adapter.checkAvailability({
      rawRestaurantId: "24680",
      date: "2026-12-12",
      partySize: 2,
      preferredTime: "19:00",
    });
    expect(avail.restaurant_name).toBe("Balthazar");
    expect(avail.slots).toHaveLength(2);
    expect(avail.slots[0]?.time).toBe("18:45");
    expect(avail.slots[1]).toMatchObject({
      time: "19:30",
      seating_type: "Chef's Counter",
      requires_card: true,
      cancellation_fee: "$25.00",
    });

    // Handoff preview + confirm returns pre-filled booking_url without mutating
    const preview = await adapter.previewBooking({
      rawRestaurantId: "24680",
      slotId: avail.slots[1]!.slot_id,
      date: "2026-12-12",
      partySize: 2,
    });
    expect(preview.bookingMode).toBe("handoff");
    expect(preview.bookingUrl).toContain("rid=24680");
    expect(preview.bookingUrl).toContain("datetime=2026-12-12T19%3A30");
    expect(preview.bookingUrl).toContain("covers=2");

    const confirmed = await adapter.confirmBooking(preview);
    expect(confirmed.status).toBe("handoff_required");
    expect(confirmed.booking_url).toBe(preview.bookingUrl);

    // Dashboard SSR upcoming vs past reservations
    const upcomingOnly = await adapter.listReservations(false);
    expect(upcomingOnly).toHaveLength(1);
    expect(upcomingOnly[0]?.reservation_id).toBe("OT-998877");

    const withPast = await adapter.listReservations(true);
    expect(withPast).toHaveLength(2);
    expect(withPast[1]?.reservation_id).toBe("OT-112233");
  });

  it("detects PersistedQueryNotFound and Akamai 403 challenge with booking_url fallback", async () => {
    const cdpPersistedErr = createMockCdp(() => ({
      status: 200,
      contentType: "application/json",
      url: "https://www.opentable.com/dapi/fe/gql?opname=RestaurantsAvailability",
      bodyText: JSON.stringify({
        errors: [
          {
            message: "PersistedQueryNotFound",
            extensions: { code: "PERSISTED_QUERY_NOT_FOUND" },
          },
        ],
      }),
    }));

    const clientPersistedErr = new OpenTableClient({
      baseUrl: "https://www.opentable.com",
      cdpSession: cdpPersistedErr,
      rateLimiter: new TokenBucketRateLimiter({ maxPerMinute: 30 }),
    });
    const adapterPersistedErr = new OpenTableAdapter(clientPersistedErr, "handoff");

    await expect(
      adapterPersistedErr.checkAvailability({
        rawRestaurantId: "24680",
        date: "2026-12-12",
        partySize: 2,
      }),
    ).rejects.toMatchObject({ code: "PERSISTED_QUERY_NOT_FOUND", platform: "opentable" });

    let callCount = 0;
    const cdpChallenge = createMockCdp(() => {
      callCount++;
      return {
        status: 403,
        contentType: "text/html",
        url: "https://www.opentable.com/dapi/fe/gql?opname=RestaurantsAvailability",
        bodyText: "<html><body>Access Denied - ak_bmsc</body></html>",
      };
    });

    const clientChallenge = new OpenTableClient({
      baseUrl: "https://www.opentable.com",
      cdpSession: cdpChallenge,
      rateLimiter: new TokenBucketRateLimiter({ maxPerMinute: 30 }),
    });
    const adapterChallenge = new OpenTableAdapter(clientChallenge, "handoff");

    await expect(
      adapterChallenge.checkAvailability({
        rawRestaurantId: "24680",
        date: "2026-12-12",
        partySize: 2,
      }),
    ).rejects.toMatchObject({
      code: "CHALLENGE_REQUIRED",
      platform: "opentable",
      bookingUrl: expect.stringContaining("rid=24680"),
    });
    // Must stop immediately with zero retries
    expect(callCount).toBe(1);
  });

  it("supports opt-in CDP booking mode and falls back on card/challenge prompts", async () => {
    const cdp = createMockCdp((pathOrUrl) => {
      if (pathOrUrl.includes("/booking/details")) {
        return {
          status: 200,
          contentType: "text/html",
          url: "https://www.opentable.com/booking/details",
          bodyText: loadFixture("booking-details.html"),
        };
      }
      if (pathOrUrl.includes("opname=SlotLock")) {
        return {
          status: 200,
          contentType: "application/json",
          url: "https://www.opentable.com/dapi/fe/gql?opname=SlotLock",
          bodyText: JSON.stringify({
            data: {
              lockSlot: {
                success: true,
                slotLockId: "lock_123",
                cancellationPolicy: "Cancel 24h in advance.",
                creditCardRequired: false,
              },
            },
          }),
        };
      }
      if (pathOrUrl.includes("/dapi/booking/make-reservation")) {
        return {
          status: 200,
          contentType: "application/json",
          url: "https://www.opentable.com/dapi/booking/make-reservation",
          bodyText: JSON.stringify({ confirmationNumber: "OT-555999" }),
        };
      }
      if (pathOrUrl.includes("opname=CancelReservation")) {
        return {
          status: 200,
          contentType: "application/json",
          url: "https://www.opentable.com/dapi/fe/gql?opname=CancelReservation",
          bodyText: JSON.stringify({
            data: { cancelReservation: { success: true } },
          }),
        };
      }
      throw new Error(`Unexpected path: ${pathOrUrl}`);
    });

    const client = new OpenTableClient({
      baseUrl: "https://www.opentable.com",
      cdpSession: cdp,
      rateLimiter: new TokenBucketRateLimiter({ maxPerMinute: 30 }),
    });
    const adapter = new OpenTableAdapter(client, "cdp");

    const preview = await adapter.previewBooking({
      rawRestaurantId: "24680",
      slotId: "19:30",
      date: "2026-12-12",
      partySize: 2,
    });
    expect(preview.bookingMode).toBe("cdp");
    expect(preview.restaurantName).toBe("Balthazar");

    const result = await adapter.confirmBooking(preview);
    expect(result.status).toBe("confirmed");
    expect(result.confirmation_number).toBe("OT-555999");

    const cancelled = await adapter.cancelReservation("OT-555999", true);
    expect(cancelled.status).toBe("cancelled");
  });

  it("uses browseAndCapture for client-hydrated search & availability and stops immediately on 403", async () => {
    const cdp: OpenTableCdpSession = {
      async fetchSameOrigin() {
        return {
          status: 200,
          contentType: "text/html",
          url: "https://www.opentable.com/s?term=Balthazar",
          bodyText: "<html><body></body></html>",
        };
      },
      async getActiveTabStatus() {
        return { connected: true, pageUrl: "https://www.opentable.com/" };
      },
      async browseAndCapture(pathOrUrl) {
        if (pathOrUrl.startsWith("/s?")) {
          return {
            status: 200,
            contentType: "text/html",
            url: "https://www.opentable.com/s?term=Balthazar",
            html: "<html><body></body></html>",
            capturedGql: [],
            domRestaurants: [
              {
                rid: "24680",
                name: "Balthazar",
                url: "/r/balthazar-new-york",
              },
            ],
            domSlots: [],
          };
        }
        return {
          status: 200,
          contentType: "text/html",
          url: "https://www.opentable.com/restaurant/profile/24680",
          html: "<html><body></body></html>",
          capturedGql: [
            {
              opname: "RestaurantsAvailability",
              data: JSON.parse(loadFixture("availability.json")),
            },
          ],
          domRestaurants: [],
          domSlots: [],
        };
      },
      async close() {},
    };

    const adapter = new OpenTableAdapter(
      new OpenTableClient({
        baseUrl: "https://www.opentable.com",
        cdpSession: cdp,
        rateLimiter: new TokenBucketRateLimiter({ maxPerMinute: 30 }),
      }),
      "handoff",
    );

    const results = await adapter.searchRestaurants({ query: "Balthazar", location: "New York" });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      id: "opentable:24680",
      name: "Balthazar",
      url: "https://www.opentable.com/r/balthazar-new-york",
    });

    const avail = await adapter.checkAvailability({
      rawRestaurantId: "24680",
      date: "2026-12-12",
      partySize: 2,
      preferredTime: "19:00",
    });
    expect(avail.slots).toHaveLength(2);
    expect(avail.slots[1]?.time).toBe("19:30");

    // 403 during browseAndCapture must immediately throw CHALLENGE_REQUIRED with zero retries
    let browseCalls = 0;
    const blockedAdapter = new OpenTableAdapter(
      new OpenTableClient({
        baseUrl: "https://www.opentable.com",
        cdpSession: {
          async fetchSameOrigin() {
            return { status: 200, contentType: "text/html", url: "https://www.opentable.com/s", bodyText: "<html></html>" };
          },
          async getActiveTabStatus() {
            return { connected: true };
          },
          async browseAndCapture() {
            browseCalls++;
            return {
              status: 403,
              contentType: "text/html",
              url: "https://www.opentable.com/s",
              html: "<html>Access Denied</html>",
              capturedGql: [],
              domRestaurants: [],
              domSlots: [],
            };
          },
          async close() {},
        },
        rateLimiter: new TokenBucketRateLimiter({ maxPerMinute: 30 }),
      }),
      "handoff",
    );
    await expect(
      blockedAdapter.searchRestaurants({ query: "Balthazar", location: "New York" }),
    ).rejects.toMatchObject({ code: "CHALLENGE_REQUIRED" });
    expect(browseCalls).toBe(1);
  });

  it("sends Jersey City geo coordinates to /s? and picks full search results over 1-item recentlyViewed", async () => {
    let capturedPath = "";
    const cdp = createMockCdp((pathOrUrl) => {
      capturedPath = pathOrUrl;
      return {
        status: 200,
        contentType: "text/html",
        url: `https://www.opentable.com${pathOrUrl}`,
        bodyText: `<script id="initial-state" type="application/json">${JSON.stringify({
          recentlyViewed: {
            restaurants: [{ restaurantId: 99999, name: "Unrelated Pinned Spot" }],
          },
          multiSearch: {
            restaurants: [
              { restaurantId: 1001, name: "Hot Pot Spot A", neighborhood: { name: "Jersey City" } },
              { restaurantId: 1002, name: "Hot Pot Spot B", neighborhood: { name: "Hoboken" } },
            ],
          },
        })}</script>`,
      };
    });

    const adapter = new OpenTableAdapter(
      new OpenTableClient({
        baseUrl: "https://www.opentable.com",
        cdpSession: cdp,
        rateLimiter: new TokenBucketRateLimiter({ maxPerMinute: 30 }),
      }),
      "handoff",
    );

    const results = await adapter.searchRestaurants({
      query: "hot pot",
      location: "Jersey City",
    });

    const url = new URL(`https://www.opentable.com${capturedPath}`);
    expect(url.pathname).toBe("/s");
    expect(url.searchParams.get("term")).toBe("hot pot");
    expect(url.searchParams.get("latitude")).toBe("40.7178");
    expect(url.searchParams.get("longitude")).toBe("-74.0431");
    expect(url.searchParams.get("shouldUseLatLongSearch")).toBe("true");

    expect(results).toHaveLength(2);
    expect(results.map((r) => r.name)).toEqual(["Hot Pot Spot A", "Hot Pot Spot B"]);
  });
});
