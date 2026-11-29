import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import type { OpenTableCdpSession } from "../src/platforms/opentable/cdp.js";
import { createMcpServer, createRuntimeDeps, startHttpServer } from "../src/server.js";

function loadResyFixture(name: string): string {
  return readFileSync(new URL(`./fixtures/resy/${name}`, import.meta.url), "utf8");
}

function parseToolJson(resp: Awaited<ReturnType<Client["callTool"]>>): Record<string, any> {
  const content = (resp as { content: Array<{ type: string; text?: string }> }).content;
  return JSON.parse(content[0]?.text ?? "{}") as Record<string, any>;
}

function loadOtFixture(name: string): string {
  return readFileSync(new URL(`./fixtures/opentable/${name}`, import.meta.url), "utf8");
}

describe("MCP Server end-to-end integration", () => {
  function buildDeps(options: { openTableDown?: boolean; httpPort?: number; apiKey?: string } = {}) {
    const config = loadConfig(
      {
        RESY_AUTH_TOKEN: "test-resy-token",
        RATE_LIMIT_MAX_PER_MIN: "30",
        ...(options.apiKey
          ? {
              MCP_TRANSPORT: "http",
              MCP_HTTP_HOST: "127.0.0.1",
              MCP_HTTP_PORT: String(options.httpPort ?? 0),
              MCP_API_KEY: options.apiKey,
            }
          : {}),
      },
      [],
    );

    const resyFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/2/user") {
        return new Response(loadResyFixture("user.json"), { status: 200 });
      }
      if (url.pathname === "/3/venuesearch/search" && init?.method === "POST") {
        return new Response(loadResyFixture("venuesearch.json"), { status: 200 });
      }
      if (url.pathname === "/4/find") {
        return new Response(loadResyFixture("find.json"), { status: 200 });
      }
      if (url.pathname === "/3/details") {
        return new Response(loadResyFixture("details.json"), { status: 200 });
      }
      if (url.pathname === "/3/book" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ resy_token: "resy_booked_1", reservation_id: 444555 }),
          { status: 201 },
        );
      }
      if (url.pathname === "/3/user/reservations") {
        return new Response(loadResyFixture("reservations.json"), { status: 200 });
      }
      if (url.pathname === "/3/book" && init?.method === "DELETE") {
        return new Response("{}", { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    const cdpSession: OpenTableCdpSession = {
      async getActiveTabStatus() {
        if (options.openTableDown) {
          throw new Error("CDP offline");
        }
        return { connected: true, pageUrl: "https://www.opentable.com/" };
      },
      async fetchSameOrigin(pathOrUrl) {
        if (options.openTableDown) {
          throw new Error("CDP offline");
        }
        if (pathOrUrl.includes("opname=Autocomplete")) {
          return {
            status: 200,
            contentType: "application/json",
            url: "https://www.opentable.com/dapi/fe/gql?opname=Autocomplete",
            bodyText: loadOtFixture("autocomplete.json"),
          };
        }
        if (pathOrUrl.includes("opname=RestaurantsAvailability")) {
          return {
            status: 200,
            contentType: "application/json",
            url: "https://www.opentable.com/dapi/fe/gql?opname=RestaurantsAvailability",
            bodyText: loadOtFixture("availability.json"),
          };
        }
        return {
          status: 200,
          contentType: "text/html",
          url: "https://www.opentable.com/user/dining-dashboard",
          bodyText: loadOtFixture("dashboard.html"),
        };
      },
      async close() {},
    };

    return createRuntimeDeps(config, { resyFetch, cdpSession });
  }

  it("exposes all 7 tools, enforces two-step booking & dry-run cancel, and handles partial failures", async () => {
    const deps = buildDeps({ openTableDown: true });
    const server = createMcpServer(deps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(clientTransport);

    try {
      const toolsResp = await client.listTools();
      const names = toolsResp.tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "cancel_reservation",
        "check_availability",
        "confirm_booking",
        "list_reservations",
        "preview_booking",
        "restaurant_health",
        "search_restaurants",
      ]);

      // Health check with refresh_auth: true returns platform statuses + refresh hints
      const healthResp = await client.callTool({
        name: "restaurant_health",
        arguments: { platform: "all", refresh_auth: true },
      });
      const healthJson = parseToolJson(healthResp);
      expect(healthJson.platforms).toHaveLength(2);
      expect(healthJson.platforms[0].ready).toBe(true);
      expect(healthJson.platforms[1].ready).toBe(false);
      expect(healthJson.platforms[1].refresh_hint).toBeDefined();

      // Search succeeds partially even when OpenTable CDP is down
      const searchResp = await client.callTool({
        name: "search_restaurants",
        arguments: { query: "Carbone", location: "New York", platform: "all" },
      });
      expect(searchResp.isError).not.toBe(true);
      const searchJson = parseToolJson(searchResp);
      expect(searchJson.restaurants).toHaveLength(1);
      expect(searchJson.restaurants[0].id).toBe("resy:54602");
      expect(searchJson.platform_errors.opentable).toBeDefined();

      // Check availability
      const availResp = await client.callTool({
        name: "check_availability",
        arguments: {
          restaurant_id: "resy:54602",
          date: "2026-12-10",
          party_size: 2,
        },
      });
      const availJson = parseToolJson(availResp);
      const slotId = availJson.slots[0].slot_id as string;

      // Preview booking -> returns preview_id
      const previewResp = await client.callTool({
        name: "preview_booking",
        arguments: {
          restaurant_id: "resy:54602",
          slot_id: slotId,
          date: "2026-12-10",
          party_size: 2,
        },
      });
      const previewJson = parseToolJson(previewResp);
      expect(previewJson.preview_id).toMatch(/^prv_/);
      expect(previewJson.cancellation_fee).toBe("$50.00");

      // Confirm with confirm: false fails cleanly without burning preview_id
      const rejectedResp = await client.callTool({
        name: "confirm_booking",
        arguments: { preview_id: previewJson.preview_id, confirm: false },
      });
      expect(rejectedResp.isError).toBe(true);
      const rejectedJson = parseToolJson(rejectedResp);
      expect(rejectedJson.error.code).toBe("CONFIRMATION_REQUIRED");

      // Confirm with confirm: true succeeds once
      const bookedResp = await client.callTool({
        name: "confirm_booking",
        arguments: { preview_id: previewJson.preview_id, confirm: true },
      });
      expect(bookedResp.isError).not.toBe(true);
      const bookedJson = parseToolJson(bookedResp);
      expect(bookedJson.status).toBe("confirmed");
      expect(bookedJson.reservation_id).toBe("resy_booked_1");

      // Replaying the same preview_id fails with PREVIEW_EXPIRED
      const replayResp = await client.callTool({
        name: "confirm_booking",
        arguments: { preview_id: previewJson.preview_id, confirm: true },
      });
      expect(replayResp.isError).toBe(true);
      const replayJson = parseToolJson(replayResp);
      expect(replayJson.error.code).toBe("PREVIEW_EXPIRED");

      // Cancel defaults to dry_run
      const dryCancelResp = await client.callTool({
        name: "cancel_reservation",
        arguments: { platform: "resy", reservation_id: "resy_booked_1" },
      });
      const dryCancelJson = parseToolJson(dryCancelResp);
      expect(dryCancelJson.status).toBe("dry_run");

      // Cancel with confirm: true executes
      const realCancelResp = await client.callTool({
        name: "cancel_reservation",
        arguments: { platform: "resy", reservation_id: "resy_booked_1", confirm: true },
      });
      const realCancelJson = parseToolJson(realCancelResp);
      expect(realCancelJson.status).toBe("cancelled");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("supports localhost-only Streamable HTTP transport with Bearer auth", async () => {
    const apiKey = "local-test-secret-key-123";
    const deps = buildDeps({ httpPort: 0, apiKey });
    // Override port 0 directly on config for ephemeral port binding
    const running = await startHttpServer({
      ...deps,
      config: { ...deps.config, httpPort: 0 },
    });

    try {
      const mcpUrl = new URL(`http://${running.host}:${running.port}/mcp`);

      // Missing Bearer token -> 401
      const unauth = await fetch(mcpUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(unauth.status).toBe(401);

      // Valid Bearer token works across multiple stateless MCP calls
      const transport = new StreamableHTTPClientTransport(mcpUrl, {
        requestInit: {
          headers: {
            Authorization: `Bearer ${apiKey}`,
          },
        },
      });
      const client = new Client({ name: "http-test-client", version: "1.0.0" });
      await client.connect(transport);
      const tools = await client.listTools();
      expect(tools.tools).toHaveLength(7);
      const health = await client.callTool({
        name: "restaurant_health",
        arguments: { platform: "all" },
      });
      expect(health.isError).not.toBe(true);
      await client.close();
    } finally {
      await running.close();
    }
  });
});
