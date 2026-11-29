import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { serializeError, type SerializedError } from "../errors.js";
import type { Platform, Reservation } from "../platforms/types.js";
import { resolveTargets, toErrorResult, toToolResult, type AdapterMap } from "./health.js";

export function registerReservationTools(server: McpServer, adapters: AdapterMap): void {
  server.registerTool(
    "list_reservations",
    {
      title: "List Reservations",
      description:
        "Lists upcoming (and optionally past) reservations across Resy and/or OpenTable.",
      inputSchema: {
        platform: z
          .enum(["resy", "opentable", "all"])
          .default("all")
          .describe("Platform to query: resy, opentable, or all (default)."),
        include_past: z
          .boolean()
          .default(false)
          .describe("Whether to include past reservations (default false)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async ({ platform, include_past }) => {
      try {
        const targets = resolveTargets(platform);
        const settled = await Promise.allSettled(
          targets.map((p) => adapters[p].listReservations(include_past)),
        );

        const reservations: Reservation[] = [];
        const platformErrors: Partial<Record<Platform, SerializedError>> = {};

        settled.forEach((result, idx) => {
          const p = targets[idx]!;
          if (result.status === "fulfilled") {
            reservations.push(...result.value);
          } else {
            platformErrors[p] = serializeError(result.reason);
          }
        });

        const allFailed =
          reservations.length === 0 && Object.keys(platformErrors).length === targets.length;
        return toToolResult(
          {
            reservations,
            platform_errors: Object.keys(platformErrors).length > 0 ? platformErrors : undefined,
          },
          allFailed,
        );
      } catch (err) {
        return toErrorResult(err);
      }
    },
  );

  server.registerTool(
    "cancel_reservation",
    {
      title: "Cancel Reservation",
      description:
        "Cancels a reservation on Resy or OpenTable. Defaults to a safe dry-run preview unless confirm is explicitly set to true.",
      inputSchema: {
        platform: z.enum(["resy", "opentable"]).describe("Platform holding the reservation."),
        reservation_id: z.string().min(1).describe("Reservation ID returned by list_reservations or confirm_booking."),
        confirm: z
          .boolean()
          .default(false)
          .describe("Must be true to execute cancellation. False/omitted returns a dry-run preview."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    async ({ platform, reservation_id, confirm }) => {
      try {
        const result = await adapters[platform].cancelReservation(reservation_id, confirm);
        return toToolResult(result);
      } catch (err) {
        return toErrorResult(err);
      }
    },
  );
}
