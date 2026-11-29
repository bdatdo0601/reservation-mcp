import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { parseRestaurantId } from "../platforms/types.js";
import { toErrorResult, toToolResult, type AdapterMap } from "./health.js";

export function registerAvailabilityTool(server: McpServer, adapters: AdapterMap): void {
  server.registerTool(
    "check_availability",
    {
      title: "Check Availability",
      description:
        "Checks available reservation time slots for a normalized restaurant_id (resy:<id> or opentable:<id>).",
      inputSchema: {
        restaurant_id: z
          .string()
          .min(1)
          .describe('Normalized restaurant ID: "resy:<id>" or "opentable:<id>".'),
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD")
          .describe("Reservation date in YYYY-MM-DD format."),
        party_size: z
          .number()
          .int()
          .min(1)
          .max(20)
          .describe("Number of guests (1-20)."),
        preferred_time: z
          .string()
          .regex(/^\d{2}:\d{2}$/, "Expected HH:MM (24-hour)")
          .optional()
          .describe("Optional preferred time in HH:MM 24-hour format (e.g. 19:30)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async ({ restaurant_id, date, party_size, preferred_time }) => {
      try {
        const { platform, rawId } = parseRestaurantId(restaurant_id);
        const result = await adapters[platform].checkAvailability({
          rawRestaurantId: rawId,
          date,
          partySize: party_size,
          preferredTime: preferred_time,
        });

        return toToolResult({
          restaurant_id,
          platform,
          restaurant_name: result.restaurant_name,
          date,
          party_size,
          slots: result.slots,
        });
      } catch (err) {
        return toErrorResult(err);
      }
    },
  );
}
