import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { serializeError, type SerializedError } from "../errors.js";
import type { Platform, Restaurant } from "../platforms/types.js";
import { resolveTargets, toErrorResult, toToolResult, type AdapterMap } from "./health.js";

export function registerSearchTool(server: McpServer, adapters: AdapterMap): void {
  server.registerTool(
    "search_restaurants",
    {
      title: "Search Restaurants",
      description:
        "Searches Resy and/or OpenTable for restaurants and returns normalized IDs (resy:<id>, opentable:<id>). Returns partial results if one platform is unavailable.",
      inputSchema: {
        query: z.string().min(1).describe("Restaurant name, cuisine, or search keywords."),
        location: z
          .string()
          .min(1)
          .default("New York")
          .describe('City, neighborhood, or "lat,lng" coordinates (e.g. "New York", "37.77,-122.42").'),
        platform: z
          .enum(["resy", "opentable", "all"])
          .default("all")
          .describe("Platform to search: resy, opentable, or all (default)."),
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD")
          .optional()
          .describe("Optional target date (YYYY-MM-DD)."),
        party_size: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe("Optional party size (1-20)."),
        radius_miles: z
          .number()
          .min(1)
          .max(50)
          .optional()
          .describe("Optional search radius in miles around location (1-50, default 15)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async ({ query, location, platform, date, party_size, radius_miles }) => {
      try {
        const targets = resolveTargets(platform);
        const settled = await Promise.allSettled(
          targets.map((p) =>
            adapters[p].searchRestaurants({
              query,
              location,
              date,
              partySize: party_size,
              radiusMiles: radius_miles,
            }),
          ),
        );

        const restaurants: Restaurant[] = [];
        const platformErrors: Partial<Record<Platform, SerializedError>> = {};

        settled.forEach((result, idx) => {
          const p = targets[idx]!;
          if (result.status === "fulfilled") {
            restaurants.push(...result.value);
          } else {
            platformErrors[p] = serializeError(result.reason);
          }
        });

        const allFailed = restaurants.length === 0 && Object.keys(platformErrors).length === targets.length;
        return toToolResult(
          {
            restaurants,
            platform_errors: Object.keys(platformErrors).length > 0 ? platformErrors : undefined,
          },
          allFailed,
        );
      } catch (err) {
        return toErrorResult(err);
      }
    },
  );
}
