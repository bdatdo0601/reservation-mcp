import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { serializeError } from "../errors.js";
import type { Platform, PlatformAdapter } from "../platforms/types.js";

export type AdapterMap = Record<Platform, PlatformAdapter>;

export function toToolResult(payload: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

export function toErrorResult(err: unknown) {
  return toToolResult({ error: serializeError(err) }, true);
}

export function resolveTargets(platform: "resy" | "opentable" | "all"): Platform[] {
  return platform === "all" ? ["resy", "opentable"] : [platform];
}

export function registerHealthTool(server: McpServer, adapters: AdapterMap): void {
  server.registerTool(
    "restaurant_health",
    {
      title: "Restaurant Platform Health",
      description:
        "Checks Resy auth token readiness and OpenTable Chrome CDP session readiness without performing any mutating actions.",
      inputSchema: {
        platform: z
          .enum(["resy", "opentable", "all"])
          .default("all")
          .describe("Platform to check: resy, opentable, or all (default)."),
        refresh_auth: z
          .boolean()
          .default(false)
          .describe(
            "When true, clears cached auth tokens and re-reads live sources (1Password, Keychain, Chrome CDP) before verifying.",
          ),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async ({ platform, refresh_auth }) => {
      try {
        const targets = resolveTargets(platform);
        const checks = await Promise.all(
          targets.map((p) => adapters[p].health({ refreshAuth: refresh_auth })),
        );
        return toToolResult({ platforms: checks });
      } catch (err) {
        return toErrorResult(err);
      }
    },
  );
}
