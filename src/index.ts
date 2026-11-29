#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { logStderr, serializeError } from "./errors.js";
import { createMcpServer, createRuntimeDeps, startHttpServer } from "./server.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stderr.write(
      [
        "reservation-mcp — Local-first Restaurant Reservations MCP Server (Resy & OpenTable)",
        "",
        "Usage:",
        "  reservation-mcp           Start MCP server on stdio (default)",
        "  reservation-mcp --http    Start stateless Streamable HTTP MCP server on 127.0.0.1",
        "",
        "Environment:",
        "  RESY_AUTH_TOKEN           Resy auth token (or store in macOS Keychain via `npm run auth:resy`)",
        "  CHROME_CDP_URL            Chrome remote-debugging URL (default http://127.0.0.1:9222)",
        "  OPENTABLE_BOOKING_MODE    handoff (default) | cdp",
        "  MCP_API_KEY               Required Bearer token when --http / MCP_TRANSPORT=http",
        "",
      ].join("\n"),
    );
    return;
  }

  const config = loadConfig(process.env, args);
  const deps = createRuntimeDeps(config);

  if (config.transport === "http") {
    const running = await startHttpServer(deps);
    logStderr("info", "Listening on Streamable HTTP (localhost-only)", {
      host: running.host,
      port: running.port,
      endpoint: "/mcp",
    });

    const shutdown = async () => {
      await running.close();
      process.exit(0);
    };
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
    return;
  }

  const server = createMcpServer(deps);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logStderr("info", "reservation-mcp connected via stdio", {
    opentable_booking_mode: config.openTableBookingMode,
    rate_limit_max_per_min: config.rateLimitMaxPerMin,
  });

  const shutdown = async () => {
    await server.close().catch(() => {});
    if (deps.close) {
      await deps.close().catch(() => {});
    }
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  logStderr("error", "Fatal startup error", { error: serializeError(err) });
  process.exit(1);
});
