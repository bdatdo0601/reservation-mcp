import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AppConfig } from "./config.js";
import { ResyAuthResolver } from "./auth/resy-auth.js";
import { logStderr } from "./errors.js";
import { OpenTableAdapter } from "./platforms/opentable/adapter.js";
import { PlaywrightCdpSession, type OpenTableCdpSession } from "./platforms/opentable/cdp.js";
import { OpenTableClient } from "./platforms/opentable/client.js";
import { ResyAdapter } from "./platforms/resy/adapter.js";
import { ResyClient } from "./platforms/resy/client.js";
import { PreviewStore } from "./preview-store.js";
import { TokenBucketRateLimiter } from "./rate-limit.js";
import { registerAvailabilityTool } from "./tools/availability.js";
import { registerBookingTools } from "./tools/booking.js";
import { registerHealthTool, type AdapterMap } from "./tools/health.js";
import { registerReservationTools } from "./tools/reservations.js";
import { registerSearchTool } from "./tools/search.js";

export const SERVER_NAME = "reservation-mcp";
export const SERVER_VERSION = "0.1.0";

export interface RuntimeDeps {
  config: AppConfig;
  adapters: AdapterMap;
  previewStore: PreviewStore;
  close?: () => Promise<void>;
}

export function createRuntimeDeps(
  config: AppConfig,
  overrides: {
    resyFetch?: typeof fetch;
    cdpSession?: OpenTableCdpSession;
  } = {},
): RuntimeDeps {
  const rateLimiter = new TokenBucketRateLimiter({
    maxPerMinute: config.rateLimitMaxPerMin,
  });
  const previewStore = new PreviewStore({
    ttlMs: config.previewTtlMs,
  });

  const resyAuthResolver = new ResyAuthResolver({
    envToken: config.resyAuthToken,
    opRef: config.resyAuthTokenOpRef,
    opServiceAccountTokenFile: config.opServiceAccountTokenFile,
    allowCdpFallback: config.resyAuthFromCdp,
    chromeCdpUrl: config.chromeCdpUrl,
    cacheTtlMs: config.resyAuthCacheTtlMs,
  });

  const resyClient = new ResyClient({
    baseUrl: config.resyBaseUrl,
    apiKey: config.resyApiKey,
    authToken: config.resyAuthToken,
    paymentMethodId: config.resyPaymentMethodId,
    timeoutMs: config.requestTimeoutMs,
    rateLimiter,
    authResolver: resyAuthResolver,
    fetchImpl: overrides.resyFetch,
  });

  const cdpSession =
    overrides.cdpSession ??
    new PlaywrightCdpSession({
      cdpUrl: config.chromeCdpUrl,
      baseUrl: config.openTableBaseUrl,
      timeoutMs: config.requestTimeoutMs,
    });

  const openTableClient = new OpenTableClient({
    baseUrl: config.openTableBaseUrl,
    cdpSession,
    rateLimiter,
  });

  const adapters: AdapterMap = {
    resy: new ResyAdapter(resyClient),
    opentable: new OpenTableAdapter(openTableClient, config.openTableBookingMode),
  };

  return {
    config,
    adapters,
    previewStore,
    close: () => cdpSession.close(),
  };
}

export function createMcpServer(deps: Pick<RuntimeDeps, "adapters" | "previewStore">): McpServer {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  registerHealthTool(server, deps.adapters);
  registerSearchTool(server, deps.adapters);
  registerAvailabilityTool(server, deps.adapters);
  registerBookingTools(server, deps.adapters, deps.previewStore);
  registerReservationTools(server, deps.adapters);

  return server;
}

function constantTimeBearerEquals(header: string | undefined, expectedKey: string): boolean {
  if (!header || !header.startsWith("Bearer ")) {
    return false;
  }
  const provided = header.slice("Bearer ".length).trim();
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expectedKey, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

export async function startHttpServer(deps: RuntimeDeps): Promise<{
  httpServer: Server;
  port: number;
  host: string;
  close: () => Promise<void>;
}> {
  const apiKey = deps.config.mcpApiKey;
  if (!apiKey) {
    throw new Error("MCP_API_KEY is required to start the HTTP transport.");
  }

  const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const reqUrl = new URL(req.url ?? "/", `http://${deps.config.httpHost}:${deps.config.httpPort}`);

    if (reqUrl.pathname === "/healthz" && req.method === "GET") {
      sendJson(res, 200, { status: "ok", server: SERVER_NAME, version: SERVER_VERSION });
      return;
    }

    if (reqUrl.pathname !== "/mcp") {
      sendJson(res, 404, { error: "Not Found" });
      return;
    }

    if (!constantTimeBearerEquals(req.headers.authorization, apiKey)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    const mcpServer = createMcpServer(deps);

    res.on("close", () => {
      void transport.close().catch(() => {});
      void mcpServer.close().catch(() => {});
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      logStderr("error", "HTTP MCP request failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      if (!res.headersSent) {
        sendJson(res, 500, { error: "Internal Server Error" });
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(deps.config.httpPort, deps.config.httpHost, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : deps.config.httpPort;

  return {
    httpServer,
    port: actualPort,
    host: deps.config.httpHost,
    close: async () => {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      if (deps.close) {
        await deps.close();
      }
    },
  };
}
