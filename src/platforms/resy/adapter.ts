import { ReservationError } from "../../errors.js";
import {
  formatRestaurantId,
  type AvailabilityInput,
  type BookingResult,
  type CancelResult,
  type PlatformAdapter,
  type PlatformHealth,
  type PreviewInput,
  type Reservation,
  type Restaurant,
  type SearchInput,
  type StoredPreviewPayload,
  type TimeSlot,
} from "../types.js";
import {
  resolveLocationCoordinatesDetailed,
  type ResyClient,
  type ResyVenueSlot,
} from "./client.js";

function formatPriceRange(priceRange?: number): string | undefined {
  if (!priceRange || priceRange < 1) return undefined;
  return "$".repeat(Math.min(4, Math.round(priceRange)));
}

function formatMoney(amount?: number | null): string | undefined {
  if (amount === undefined || amount === null || amount <= 0) return undefined;
  return `$${amount.toFixed(2)}`;
}

function extractTime(dateStart?: string): string {
  if (!dateStart) return "00:00";
  const match = /(\d{2}:\d{2})/.exec(dateStart);
  return match?.[1] ?? dateStart;
}

function extractDate(dateStart?: string): string {
  if (!dateStart) return "";
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(dateStart);
  return match?.[1] ?? "";
}

function normalizeSlot(slot: ResyVenueSlot): TimeSlot | null {
  const slotId = slot.config?.token ?? (slot.config?.id !== undefined ? String(slot.config.id) : undefined);
  if (!slotId) return null;

  const cancellationFee = formatMoney(slot.payment?.cancellation_fee);
  const depositFee = formatMoney(slot.payment?.deposit_fee);
  const requiresCard = Boolean(
    slot.payment?.is_paid || cancellationFee || depositFee,
  );

  return {
    slot_id: slotId,
    time: extractTime(slot.date?.start),
    seating_type: slot.config?.type || undefined,
    cancellation_fee: cancellationFee,
    deposit_fee: depositFee,
    requires_card: requiresCard,
  };
}

function defaultSearchDate(): string {
  const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

const COMPOUND_QUERY_VARIANTS: Record<string, string> = {
  hotpot: "hot pot",
  dimsum: "dim sum",
  kbbq: "korean bbq",
  koreanbbq: "korean bbq",
  icecream: "ice cream",
};

function expandCompoundQuery(query: string): string | undefined {
  let changed = false;
  const expanded = query.replace(/\b([a-zA-Z]+)\b/g, (word) => {
    const replacement = COMPOUND_QUERY_VARIANTS[word.toLowerCase()];
    if (replacement) {
      changed = true;
      return replacement;
    }
    return word;
  });
  return changed ? expanded : undefined;
}

export class ResyAdapter implements PlatformAdapter {
  readonly platform = "resy" as const;

  constructor(private readonly client: ResyClient) {}

  async health(options?: { refreshAuth?: boolean }): Promise<PlatformHealth> {
    if (options?.refreshAuth) {
      this.client.invalidateAuth();
    }
    const auth = await this.client.resolveAuth(Boolean(options?.refreshAuth));
    if (!auth.token) {
      return {
        platform: "resy",
        configured: false,
        ready: false,
        auth_source: "none",
        details:
          "Resy auth token not found in 1Password, env, Keychain, or Chrome CDP. Search works with public API key, but preview/book/list/cancel require an auth token.",
        refresh_hint:
          "Sign into resy.com in Chrome (with CDP enabled), update RESY_AUTH_TOKEN_OP_REF in 1Password, or run `npm run auth:resy:chrome`.",
        error_code: "NOT_CONFIGURED",
      };
    }

    try {
      const user = await this.client.getUser();
      const refreshedAuth = await this.client.resolveAuth();
      const methodCount = user.payment_methods?.length ?? 0;
      return {
        platform: "resy",
        configured: true,
        ready: true,
        auth_source: refreshedAuth.source,
        details: `Resy session verified (${methodCount} saved payment method${methodCount === 1 ? "" : "s"}).`,
      };
    } catch (err) {
      const code = err instanceof ReservationError ? err.code : "PLATFORM_ERROR";
      return {
        platform: "resy",
        configured: true,
        ready: false,
        auth_source: auth.source,
        details: err instanceof Error ? err.message : "Resy health check failed.",
        refresh_hint:
          "Sign into resy.com in Mac mini Chrome, update 1Password item, or run `npm run auth:resy:chrome` then call restaurant_health(refresh_auth: true).",
        error_code: code,
      };
    }
  }

  async searchRestaurants(input: SearchInput): Promise<Restaurant[]> {
    const coords = resolveLocationCoordinatesDetailed(input.location);
    const radiusMeters = Math.round((input.radiusMiles ?? 15) * 1609.34);

    const runSearch = async (queryText: string) =>
      this.client.searchVenues(
        coords.matched
          ? {
              lat: coords.lat,
              lng: coords.lng,
              radiusMeters,
              day: input.date,
              partySize: input.partySize ?? 2,
              query: queryText,
            }
          : {
              day: input.date,
              partySize: input.partySize ?? 2,
              query: `${queryText} ${input.location}`.trim(),
            },
      );

    let data = await runSearch(input.query);
    let hits = data.search?.hits ?? [];

    if (hits.length === 0) {
      const spacedVariant = expandCompoundQuery(input.query);
      if (spacedVariant) {
        data = await runSearch(spacedVariant);
        hits = data.search?.hits ?? [];
      }
    }

    const out: Restaurant[] = [];

    for (const hit of hits) {
      const rawId = hit.id?.resy ?? hit.objectID;
      const name = hit.name;
      if (rawId === undefined || !name) continue;

      const citySlug = hit.location?.url_slug ?? hit.location?.code ?? "new-york-ny";
      const url = hit.url_slug
        ? `https://resy.com/cities/${citySlug}/venues/${hit.url_slug}`
        : undefined;
      const rating =
        typeof hit.rating === "number" ? hit.rating : hit.rating?.average;

      out.push({
        id: formatRestaurantId("resy", rawId),
        platform: "resy",
        raw_id: String(rawId),
        name,
        neighborhood: hit.neighborhood || hit.locality || hit.location?.name || undefined,
        cuisine: hit.cuisine?.filter(Boolean).join(", ") || undefined,
        price_range: formatPriceRange(hit.price_range_id),
        rating,
        url,
      });
    }

    return out;
  }

  async checkAvailability(input: AvailabilityInput): Promise<{
    restaurant_name?: string;
    slots: TimeSlot[];
  }> {
    const data = await this.client.find({
      lat: 0,
      lng: 0,
      day: input.date,
      partySize: input.partySize,
      venueId: input.rawRestaurantId,
    });

    const venueEntry = data.results?.venues?.[0];
    const restaurantName = venueEntry?.venue?.name;
    let slots = (venueEntry?.slots ?? [])
      .map(normalizeSlot)
      .filter((s): s is TimeSlot => s !== null);

    if (input.preferredTime) {
      const targetMinutes = toMinutes(input.preferredTime);
      if (targetMinutes !== null) {
        slots = [...slots].sort((a, b) => {
          const da = Math.abs((toMinutes(a.time) ?? 0) - targetMinutes);
          const db = Math.abs((toMinutes(b.time) ?? 0) - targetMinutes);
          return da - db;
        });
      }
    }

    return {
      restaurant_name: restaurantName,
      slots,
    };
  }

  async previewBooking(input: PreviewInput): Promise<StoredPreviewPayload> {
    const details = await this.client.getBookingDetails({
      configId: input.slotId,
      day: input.date,
      partySize: input.partySize,
    });

    const bookToken = details.book_token?.value;
    if (!bookToken) {
      throw new ReservationError(
        "SLOT_GONE",
        "Resy did not return a book_token for this slot; it may no longer be available.",
        { platform: "resy" },
      );
    }

    const paymentMethods = details.user?.payment_methods ?? [];
    const configuredId = this.client.getConfiguredPaymentMethodId();
    const matchedMethod = configuredId
      ? paymentMethods.find((m) => String(m.id) === configuredId)
      : paymentMethods.find((m) => m.is_default) ?? paymentMethods[0];

    const cancellationFee =
      details.cancellation?.fee?.display?.amount ??
      formatMoney(details.cancellation?.fee?.amount ?? details.payment?.amounts?.cancellation_fee);
    const depositFee = formatMoney(details.payment?.amounts?.deposit ?? details.payment?.amounts?.total);
    const requiresCard = Boolean(
      cancellationFee ||
        depositFee ||
        (details.payment?.amounts?.reservation_charge ?? 0) > 0 ||
        !details.payment?.comp,
    );

    const policyLines = details.cancellation?.display?.policy ?? [];
    const cancellationPolicy = policyLines.length > 0 ? policyLines.join(" ") : undefined;

    const paymentMethodSummary = matchedMethod
      ? `${matchedMethod.provider_name ?? matchedMethod.type ?? "Card"} (${matchedMethod.display ?? "saved"})`
      : undefined;

    // Try extracting date/time from configId or fallback
    const slotTimeMatch = /(\d{2}:\d{2})/.exec(input.slotId);

    return {
      platform: "resy",
      restaurantId: formatRestaurantId("resy", input.rawRestaurantId),
      rawRestaurantId: input.rawRestaurantId,
      restaurantName: details.venue?.location?.name,
      slotId: input.slotId,
      date: input.date,
      time: slotTimeMatch?.[1] ?? "scheduled",
      partySize: input.partySize,
      seatingType: details.payment?.config?.type,
      cancellationFee,
      depositFee,
      cancellationPolicy,
      requiresCard,
      bookingMode: "api",
      providerData: {
        bookToken,
        paymentMethodId: matchedMethod?.id ?? configuredId,
        paymentMethodSummary,
      },
    };
  }

  async confirmBooking(preview: StoredPreviewPayload): Promise<BookingResult> {
    const bookToken = preview.providerData.bookToken;
    if (typeof bookToken !== "string" || !bookToken) {
      throw new ReservationError(
        "PREVIEW_EXPIRED",
        "Resy booking token missing from preview. Please run preview_booking again.",
        { platform: "resy" },
      );
    }

    const paymentMethodId = preview.providerData.paymentMethodId as string | number | undefined;
    if (preview.requiresCard && (paymentMethodId === undefined || paymentMethodId === "")) {
      throw new ReservationError(
        "CARD_REQUIRED",
        "This Resy slot requires a saved payment method, and none was found on your Resy account.",
        { platform: "resy" },
      );
    }

    const booked = await this.client.book({
      bookToken,
      paymentMethodId,
    });

    const reservationId = booked.resy_token ?? (booked.reservation_id !== undefined ? String(booked.reservation_id) : undefined);
    if (!reservationId) {
      throw new ReservationError(
        "PLATFORM_ERROR",
        "Resy booking response did not contain a reservation identifier.",
        { platform: "resy" },
      );
    }

    return {
      status: "confirmed",
      platform: "resy",
      restaurant_id: preview.restaurantId,
      reservation_id: reservationId,
      confirmation_number: booked.reservation_id !== undefined ? String(booked.reservation_id) : reservationId,
      date: preview.date,
      time: preview.time,
      party_size: preview.partySize,
      message: "Resy reservation confirmed.",
    };
  }

  async listReservations(includePast: boolean): Promise<Reservation[]> {
    const upcomingResp = await this.client.listReservations("upcoming");
    const items = [...(upcomingResp.reservations ?? [])];

    if (includePast) {
      const pastResp = await this.client.listReservations("past");
      items.push(...(pastResp.reservations ?? []));
    }

    return items.map((item) => {
      const resId = item.resy_token ?? String(item.reservation_id ?? "");
      return {
        reservation_id: resId,
        platform: "resy",
        restaurant_id: item.venue?.id !== undefined ? formatRestaurantId("resy", item.venue.id) : undefined,
        restaurant_name: item.venue?.name ?? "Unknown Resy Venue",
        date: item.day ?? extractDate(item.time_slot),
        time: item.time_slot ?? "00:00",
        party_size: item.num_seats ?? 0,
        status: item.status?.cancelled ? "cancelled" : item.status?.label ?? "confirmed",
        seating_type: item.config?.type,
        cancellable: Boolean(item.cancellation?.allowed ?? !item.status?.cancelled),
      };
    });
  }

  async cancelReservation(reservationId: string, confirm: boolean): Promise<CancelResult> {
    if (!confirm) {
      return {
        status: "dry_run",
        platform: "resy",
        reservation_id: reservationId,
        message: "Dry run only. Re-run cancel_reservation with confirm: true to cancel this Resy reservation.",
      };
    }

    await this.client.cancelReservation(reservationId);
    return {
      status: "cancelled",
      platform: "resy",
      reservation_id: reservationId,
      message: "Resy reservation cancelled.",
    };
  }
}

function toMinutes(timeStr: string): number | null {
  const m = /^(\d{1,2}):(\d{2})/.exec(timeStr.trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}
