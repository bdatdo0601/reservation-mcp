import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ReservationError } from "../errors.js";
import { parseRestaurantId, type BookingPreview } from "../platforms/types.js";
import type { PreviewStore } from "../preview-store.js";
import { toErrorResult, toToolResult, type AdapterMap } from "./health.js";

export function registerBookingTools(
  server: McpServer,
  adapters: AdapterMap,
  previewStore: PreviewStore,
): void {
  server.registerTool(
    "preview_booking",
    {
      title: "Preview Booking",
      description:
        "Step 1 of 2 (mandatory before booking): inspects slot terms, cancellation/deposit fees, and card requirements, and returns a single-use preview_id (3-minute TTL). Never places a reservation.",
      inputSchema: {
        restaurant_id: z
          .string()
          .min(1)
          .describe('Normalized restaurant ID: "resy:<id>" or "opentable:<id>".'),
        slot_id: z.string().min(1).describe("slot_id returned by check_availability."),
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD")
          .describe("Reservation date in YYYY-MM-DD format."),
        party_size: z.number().int().min(1).max(20).describe("Number of guests (1-20)."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async ({ restaurant_id, slot_id, date, party_size }) => {
      try {
        const { platform, rawId } = parseRestaurantId(restaurant_id);
        const storedPayload = await adapters[platform].previewBooking({
          rawRestaurantId: rawId,
          slotId: slot_id,
          date,
          partySize: party_size,
        });

        const { previewId, expiresAt } = previewStore.create(storedPayload);

        const preview: BookingPreview = {
          preview_id: previewId,
          expires_at: expiresAt,
          platform: storedPayload.platform,
          restaurant_id: storedPayload.restaurantId,
          restaurant_name: storedPayload.restaurantName,
          date: storedPayload.date,
          time: storedPayload.time,
          party_size: storedPayload.partySize,
          seating_type: storedPayload.seatingType,
          cancellation_fee: storedPayload.cancellationFee,
          deposit_fee: storedPayload.depositFee,
          cancellation_policy: storedPayload.cancellationPolicy,
          requires_card: storedPayload.requiresCard,
          payment_method_summary:
            typeof storedPayload.providerData.paymentMethodSummary === "string"
              ? storedPayload.providerData.paymentMethodSummary
              : undefined,
          booking_mode: storedPayload.bookingMode,
          booking_url: storedPayload.bookingUrl,
          note:
            storedPayload.bookingMode === "handoff"
              ? "No booking placed. Call confirm_booking(preview_id, confirm: true) to receive your verified OpenTable booking handoff link, or open booking_url directly."
              : "No booking placed yet. Review all fees and terms carefully, then call confirm_booking(preview_id, confirm: true) before expires_at.",
        };

        return toToolResult(preview);
      } catch (err) {
        return toErrorResult(err);
      }
    },
  );

  server.registerTool(
    "confirm_booking",
    {
      title: "Confirm Booking",
      description:
        "Step 2 of 2: consumes a single-use preview_id and executes the reservation (or returns the verified handoff URL in OpenTable handoff mode). Requires explicit confirm: true.",
      inputSchema: {
        preview_id: z.string().min(1).describe("Single-use preview_id returned by preview_booking."),
        confirm: z
          .boolean()
          .describe("Must be explicitly true to proceed with booking."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    async ({ preview_id, confirm }) => {
      try {
        if (confirm !== true) {
          throw new ReservationError(
            "CONFIRMATION_REQUIRED",
            "Booking aborted: confirm must be explicitly set to true after reviewing preview_booking.",
          );
        }

        const stored = previewStore.consume(preview_id);
        const result = await adapters[stored.platform].confirmBooking(stored);
        return toToolResult(result);
      } catch (err) {
        return toErrorResult(err);
      }
    },
  );
}
