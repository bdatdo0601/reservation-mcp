import { ReservationError } from "../../errors.js";
import { expandCompoundQuery, resolveLocationCoordinatesDetailed } from "../geo.js";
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
  buildOpenTableBookingUrl,
  extractJsonLdRestaurants,
  extractSsrState,
  type OpenTableAutocompleteItem,
  type OpenTableClient,
  type OpenTableTimeslot,
} from "./client.js";

export interface OpenTableSlotToken {
  time: string;
  slotAvailabilityToken?: string;
  slotHash?: string;
  seatingType?: string;
  requiresCard?: boolean;
  cancellationFee?: string;
  depositFee?: string;
}

export function encodeOpenTableSlotId(payload: OpenTableSlotToken): string {
  return `ot_${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
}

export function decodeOpenTableSlotId(slotId: string): OpenTableSlotToken {
  if (slotId.startsWith("ot_")) {
    try {
      const json = Buffer.from(slotId.slice(3), "base64url").toString("utf8");
      const parsed = JSON.parse(json) as Partial<OpenTableSlotToken>;
      if (parsed && typeof parsed.time === "string") {
        return {
          time: parsed.time,
          slotAvailabilityToken: parsed.slotAvailabilityToken,
          slotHash: parsed.slotHash,
          seatingType: parsed.seatingType,
          requiresCard: parsed.requiresCard,
          cancellationFee: parsed.cancellationFee,
          depositFee: parsed.depositFee,
        };
      }
    } catch {
      // fall through
    }
  }

  if (/^\d{2}:\d{2}$/.test(slotId.trim())) {
    return { time: slotId.trim() };
  }

  throw new ReservationError(
    "VALIDATION_ERROR",
    `Invalid OpenTable slot_id "${slotId}". Pass a slot_id returned by check_availability.`,
    { platform: "opentable" },
  );
}

function addMinutesToTime(baseTime: string, offsetMinutes: number): string {
  const match = /^(\d{2}):(\d{2})/.exec(baseTime);
  if (!match) return baseTime;
  const total = Number(match[1]) * 60 + Number(match[2]) + offsetMinutes;
  const wrapped = ((total % 1440) + 1440) % 1440;
  const hh = String(Math.floor(wrapped / 60)).padStart(2, "0");
  const mm = String(wrapped % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

function extractTimeFromIso(isoOrTime?: string): string | undefined {
  if (!isoOrTime) return undefined;
  const match = /T?(\d{2}:\d{2})/.exec(isoOrTime);
  return match?.[1];
}

function formatMoney(amount?: number): string | undefined {
  if (amount === undefined || amount === null || amount <= 0) return undefined;
  return `$${amount.toFixed(2)}`;
}

function pickStringOrName(val: unknown): string | undefined {
  if (typeof val === "string") {
    return val.trim() || undefined;
  }
  if (val && typeof val === "object" && "name" in val) {
    const name = (val as { name?: unknown }).name;
    if (typeof name === "string") {
      return name.trim() || undefined;
    }
  }
  return undefined;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function findArrayByKeys(root: unknown, keys: string[], maxDepth = 5): unknown[] {
  if (!root || typeof root !== "object" || maxDepth < 0) return [];
  if (Array.isArray(root)) return [];

  const rec = root as Record<string, unknown>;
  for (const key of keys) {
    if (Array.isArray(rec[key])) {
      return rec[key] as unknown[];
    }
  }

  for (const val of Object.values(rec)) {
    if (val && typeof val === "object" && !Array.isArray(val)) {
      const found = findArrayByKeys(val, keys, maxDepth - 1);
      if (found.length > 0) return found;
    }
  }
  return [];
}

function isRestaurantLikeItem(val: unknown): boolean {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const rec = val as Record<string, unknown>;
  const hasName = typeof rec.name === "string" && rec.name.trim().length > 0;
  const hasId =
    rec.rid !== undefined || rec.restaurantId !== undefined || rec.id !== undefined;
  return hasName && hasId;
}

function findBestRestaurantArray(root: unknown, maxDepth = 7): OpenTableAutocompleteItem[] {
  let best: OpenTableAutocompleteItem[] = [];

  const visit = (node: unknown, depth: number) => {
    if (!node || typeof node !== "object" || depth < 0) return;
    if (Array.isArray(node)) {
      if (node.length > best.length && node.some(isRestaurantLikeItem)) {
        best = node as OpenTableAutocompleteItem[];
      }
      return;
    }
    for (const val of Object.values(node as Record<string, unknown>)) {
      if (val && typeof val === "object") {
        visit(val, depth - 1);
      }
    }
  };

  visit(root, maxDepth);
  return best;
}

export class OpenTableAdapter implements PlatformAdapter {
  readonly platform = "opentable" as const;

  constructor(
    private readonly client: OpenTableClient,
    private readonly bookingMode: "handoff" | "cdp",
  ) {}

  async health(_options?: { refreshAuth?: boolean }): Promise<PlatformHealth> {
    try {
      const status = await this.client.checkCdpHealth();
      return {
        platform: "opentable",
        configured: true,
        ready: status.connected && status.signedIn,
        auth_source: "chrome_cdp",
        booking_mode: this.bookingMode,
        details: status.details,
        ...(status.signedIn
          ? {}
          : {
              error_code: "AUTH_EXPIRED",
              refresh_hint: "Sign into https://www.opentable.com in the Mac mini Chrome CDP window.",
            }),
      };
    } catch (err) {
      const code = err instanceof ReservationError ? err.code : "CDP_UNAVAILABLE";
      return {
        platform: "opentable",
        configured: true,
        ready: false,
        auth_source: "chrome_cdp",
        booking_mode: this.bookingMode,
        details: err instanceof Error ? err.message : "OpenTable CDP check failed.",
        refresh_hint:
          "Ensure Chrome is running on CHROME_CDP_URL (`npm run setup:mac-mini`) and signed into opentable.com.",
        error_code: code,
      };
    }
  }

  private normalizeSearchItems(rawItems: OpenTableAutocompleteItem[]): Restaurant[] {
    const out: Restaurant[] = [];
    for (const item of rawItems) {
      const rec = item as Record<string, unknown>;
      const rawRid =
        item.rid ??
        (typeof rec.restaurantId === "string" || typeof rec.restaurantId === "number"
          ? rec.restaurantId
          : undefined) ??
        item.id;
      const name = item.name;
      if (rawRid === undefined || !name) continue;
      const rid = rawRid;

      const relUrl =
        item.urls?.profileLink?.link ??
        (rec.profileLink as string | undefined) ??
        item.url;
      const fullUrl = relUrl
        ? relUrl.startsWith("http")
          ? relUrl
          : `${this.client.getBaseUrl()}${relUrl.startsWith("/") ? "" : "/"}${relUrl}`
        : `${this.client.getBaseUrl()}/restaurant/profile/${rid}`;

      out.push({
        id: formatRestaurantId("opentable", rid),
        platform: "opentable",
        raw_id: String(rid),
        name,
        neighborhood:
          pickStringOrName(item.neighborhoodName) ??
          pickStringOrName(rec.neighborhood),
        cuisine:
          pickStringOrName(rec.primaryCuisine) ??
          pickStringOrName(item.cuisine),
        price_range:
          item.priceBand?.name ??
          (typeof rec.priceRange === "string" ? rec.priceRange : undefined),
        rating:
          item.statistics?.reviews?.ratings?.overall?.rating ??
          (typeof rec.rating === "number" ? rec.rating : undefined),
        url: fullUrl,
      });
    }
    return out;
  }

  async searchRestaurants(input: SearchInput): Promise<Restaurant[]> {
    const coords = resolveLocationCoordinatesDetailed(input.location);

    const runSingleSearch = async (queryStr: string): Promise<Restaurant[]> => {
      const cleanQuery = queryStr.replace(/,/g, " ").replace(/\s+/g, " ").trim();
      const searchParams = new URLSearchParams({
        covers: String(input.partySize ?? 2),
      });

      if (coords.matched) {
        searchParams.set("term", cleanQuery);
        searchParams.set("latitude", String(coords.lat));
        searchParams.set("longitude", String(coords.lng));
        searchParams.set("shouldUseLatLongSearch", "true");
      } else {
        const combined = input.location
          ? `${cleanQuery} ${input.location}`.replace(/,/g, " ").replace(/\s+/g, " ").trim()
          : cleanQuery;
        searchParams.set("term", combined);
      }

      if (input.date) {
        searchParams.set("dateTime", `${input.date}T19:00`);
      }

      const ssrPath = `/s?${searchParams.toString()}`;
      const bookingUrl = `${this.client.getBaseUrl()}${ssrPath}`;
      const ssr = await this.client.fetchSsrPage(ssrPath, bookingUrl);

      const extractFromHtmlAndState = (
        state: Record<string, unknown> | null,
        html: string,
      ): Restaurant[] => {
        if (state) {
          const stateItems = findBestRestaurantArray(state);
          const normalized = this.normalizeSearchItems(stateItems);
          if (normalized.length > 0) {
            return normalized;
          }
        }

        const jsonLdItems = extractJsonLdRestaurants(html);
        if (jsonLdItems.length > 0) {
          const mapped = jsonLdItems
            .filter((item) => item.rid || item.url)
            .map((item) => {
              const rawId = item.rid ?? item.url ?? item.name;
              return {
                id: formatRestaurantId("opentable", rawId),
                platform: "opentable" as const,
                raw_id: String(rawId),
                name: item.name,
                neighborhood: item.neighborhood,
                cuisine: item.cuisine,
                price_range: item.priceRange,
                rating: item.rating,
                url: item.url,
              };
            });
          if (mapped.length > 0) return mapped;
        }
        return [];
      };

      const ssrMatches = extractFromHtmlAndState(ssr.state, ssr.html);
      if (ssrMatches.length > 0) {
        return ssrMatches;
      }

      if (this.client.hasBrowseAndCapture()) {
        const captured = await this.client.browseAndCapture(
          ssrPath,
          {
            matchGqlOps: ["MultiSearch", "RestaurantsSearch", "Autocomplete"],
            waitSelector:
              '[data-test*="restaurant-card"], [data-rid], [data-restaurant-id]',
          },
          bookingUrl,
        );

        let bestGqlItems: OpenTableAutocompleteItem[] = [];
        for (const gql of captured.capturedGql) {
          if (gql.data && typeof gql.data === "object") {
            const items = findBestRestaurantArray(gql.data);
            if (items.length > bestGqlItems.length) {
              bestGqlItems = items;
            }
          }
        }
        const normalizedGql = this.normalizeSearchItems(bestGqlItems);
        if (normalizedGql.length > 0) {
          return normalizedGql;
        }

        const renderedState = extractSsrState(captured.html);
        const renderedMatches = extractFromHtmlAndState(renderedState, captured.html);
        if (renderedMatches.length > 0) {
          return renderedMatches;
        }

        if (captured.domRestaurants.length > 0) {
          return captured.domRestaurants
            .filter((card) => card.rid || card.url)
            .map((card) => {
              const urlRidMatch = card.url ? /(?:rid=|\/r\/[^?#]*?-)(\d+)/.exec(card.url) : null;
              const rawId = card.rid ?? urlRidMatch?.[1] ?? card.url ?? card.name;
              const fullUrl = card.url
                ? card.url.startsWith("http")
                  ? card.url
                  : `${this.client.getBaseUrl()}${card.url.startsWith("/") ? "" : "/"}${card.url}`
                : undefined;
              return {
                id: formatRestaurantId("opentable", rawId),
                platform: "opentable" as const,
                raw_id: String(rawId),
                name: card.name,
                neighborhood: card.neighborhood,
                cuisine: card.cuisine,
                price_range: card.priceRange,
                rating: card.rating,
                url: fullUrl,
              };
            });
        }

        return [];
      }

      const resp = await this.client.graphql<Record<string, unknown>>("Autocomplete", {
        term: coords.matched ? cleanQuery : searchParams.get("term") ?? cleanQuery,
        latitude: coords.lat,
        longitude: coords.lng,
        useNewVersion: true,
      });

      return this.normalizeSearchItems(findBestRestaurantArray(resp));
    };

    const firstResults = await runSingleSearch(input.query);
    if (firstResults.length > 0) {
      return firstResults;
    }

    const spacedVariant = expandCompoundQuery(input.query);
    if (spacedVariant) {
      return runSingleSearch(spacedVariant);
    }

    return [];
  }

  private normalizeAvailabilityPayload(
    resp: Record<string, unknown>,
    baseTime: string,
  ): { restaurant_name?: string; slots: TimeSlot[] } {
    const dataObj = asRecord(resp.data);
    const availArray = Array.isArray(dataObj?.availability)
      ? (dataObj.availability as Record<string, unknown>[])
      : (findArrayByKeys(resp, ["availability"]) as Record<string, unknown>[]);

    const firstVenue = availArray[0];
    const restaurantName =
      typeof firstVenue?.restaurantName === "string"
        ? firstVenue.restaurantName
        : typeof firstVenue?.name === "string"
          ? firstVenue.name
          : undefined;

    const timeslots = Array.isArray(firstVenue?.timeslots)
      ? (firstVenue.timeslots as OpenTableTimeslot[])
      : (findArrayByKeys(firstVenue ?? resp, ["timeslots"]) as OpenTableTimeslot[]);

    const slots: TimeSlot[] = [];
    for (const ts of timeslots) {
      const slotTime =
        extractTimeFromIso(ts.dateTime) ??
        (ts.timeOffsetMinutes !== undefined
          ? addMinutesToTime(baseTime, ts.timeOffsetMinutes)
          : undefined);
      if (!slotTime) continue;

      const requiresCard = Boolean(ts.isMandatoryCreditCard || ts.creditCardRequired);
      const cancellationFee = formatMoney(ts.cancellationFee);
      const depositFee = formatMoney(ts.depositAmount);
      const seatingType =
        ts.type && ts.type !== "Standard"
          ? ts.type
          : ts.attributes?.find((a) => a && a !== "default") ?? undefined;

      const slotId = encodeOpenTableSlotId({
        time: slotTime,
        slotAvailabilityToken: ts.slotAvailabilityToken,
        slotHash: ts.slotHash,
        seatingType,
        requiresCard,
        cancellationFee,
        depositFee,
      });

      slots.push({
        slot_id: slotId,
        time: slotTime,
        seating_type: seatingType,
        cancellation_fee: cancellationFee,
        deposit_fee: depositFee,
        requires_card: requiresCard,
      });
    }

    return {
      restaurant_name: restaurantName,
      slots,
    };
  }

  async checkAvailability(input: AvailabilityInput): Promise<{
    restaurant_name?: string;
    slots: TimeSlot[];
  }> {
    const baseTime = input.preferredTime ?? "19:00";
    const bookingUrl = buildOpenTableBookingUrl({
      baseUrl: this.client.getBaseUrl(),
      rid: input.rawRestaurantId,
      date: input.date,
      time: baseTime,
      partySize: input.partySize,
    });

    if (this.client.hasBrowseAndCapture()) {
      const profilePath = `/restaurant/profile/${encodeURIComponent(input.rawRestaurantId)}?covers=${input.partySize}&dateTime=${encodeURIComponent(`${input.date}T${baseTime}`)}`;
      const captured = await this.client.browseAndCapture(
        profilePath,
        {
          matchGqlOps: ["RestaurantsAvailability"],
          waitSelector: '[data-test*="time-slot"], button[data-time]',
        },
        bookingUrl,
      );

      for (const gql of captured.capturedGql) {
        if (
          gql.opname.toLowerCase() === "restaurantsavailability" &&
          gql.data &&
          typeof gql.data === "object"
        ) {
          const normalized = this.normalizeAvailabilityPayload(
            gql.data as Record<string, unknown>,
            baseTime,
          );
          if (normalized.slots.length > 0) {
            return normalized;
          }
        }
      }

      if (captured.domSlots.length > 0) {
        return {
          slots: captured.domSlots.map((s) => ({
            slot_id: encodeOpenTableSlotId({
              time: s.time,
              seatingType: s.seatingType,
            }),
            time: s.time,
            seating_type: s.seatingType,
            requires_card: false,
          })),
        };
      }
    }

    const ridNum = Number(input.rawRestaurantId);
    const restaurantIds = Number.isFinite(ridNum) ? [ridNum] : [input.rawRestaurantId];

    const resp = await this.client.graphql<Record<string, unknown>>(
      "RestaurantsAvailability",
      {
        restaurantIds,
        date: input.date,
        time: baseTime,
        partySize: input.partySize,
        databaseRegion: "NA",
      },
      bookingUrl,
    );

    return this.normalizeAvailabilityPayload(resp, baseTime);
  }

  async previewBooking(input: PreviewInput): Promise<StoredPreviewPayload> {
    const slot = decodeOpenTableSlotId(input.slotId);
    const bookingUrl = buildOpenTableBookingUrl({
      baseUrl: this.client.getBaseUrl(),
      rid: input.rawRestaurantId,
      date: input.date,
      time: slot.time,
      partySize: input.partySize,
    });

    if (this.bookingMode === "handoff") {
      return {
        platform: "opentable",
        restaurantId: formatRestaurantId("opentable", input.rawRestaurantId),
        rawRestaurantId: input.rawRestaurantId,
        slotId: input.slotId,
        date: input.date,
        time: slot.time,
        partySize: input.partySize,
        seatingType: slot.seatingType,
        cancellationFee: slot.cancellationFee,
        depositFee: slot.depositFee,
        requiresCard: Boolean(slot.requiresCard),
        bookingMode: "handoff",
        bookingUrl,
        providerData: {
          slotAvailabilityToken: slot.slotAvailabilityToken,
          slotHash: slot.slotHash,
        },
      };
    }

    // Opt-in CDP booking mode: fetch /booking/details SSR + SlotLock
    const detailsQuery = new URLSearchParams({
      rid: input.rawRestaurantId,
      datetime: `${input.date}T${slot.time}`,
      covers: String(input.partySize),
    });
    if (slot.slotAvailabilityToken) {
      detailsQuery.set("slotAvailabilityToken", slot.slotAvailabilityToken);
    }

    const ssr = await this.client.fetchSsrPage(
      `/booking/details?${detailsQuery.toString()}`,
      bookingUrl,
    );

    const dinerProfile = asRecord(
      ssr.state?.diner ?? ssr.state?.user ?? ssr.state?.consumer,
    );
    const restaurantState = asRecord(ssr.state?.restaurant);
    const restaurantName =
      typeof restaurantState?.name === "string" ? restaurantState.name : undefined;

    let slotLockId: string | undefined;
    let cancellationPolicy: string | undefined;
    let requiresCard = Boolean(slot.requiresCard);

    if (slot.slotHash) {
      const lockResp = await this.client.graphql<Record<string, unknown>>(
        "SlotLock",
        {
          input: {
            restaurantId: Number(input.rawRestaurantId),
            dateTime: `${input.date}T${slot.time}`,
            partySize: input.partySize,
            slotHash: slot.slotHash,
            slotAvailabilityToken: slot.slotAvailabilityToken,
          },
        },
        bookingUrl,
      );

      const lockData = asRecord(asRecord(lockResp.data)?.lockSlot ?? asRecord(lockResp.data)?.slotLock);
      if (lockData) {
        if (lockData.success === false) {
          throw new ReservationError(
            "SLOT_GONE",
            "OpenTable SlotLock reported this slot is no longer available.",
            { platform: "opentable", bookingUrl },
          );
        }
        if (typeof lockData.slotLockId === "string") {
          slotLockId = lockData.slotLockId;
        }
        if (typeof lockData.cancellationPolicy === "string") {
          cancellationPolicy = lockData.cancellationPolicy;
        }
        if (typeof lockData.creditCardRequired === "boolean") {
          requiresCard = lockData.creditCardRequired;
        }
      }
    }

    if (requiresCard && !dinerProfile?.hasSavedCard) {
      throw new ReservationError(
        "CARD_REQUIRED",
        "This OpenTable slot requires card verification. Complete the reservation directly in Chrome via booking_url.",
        { platform: "opentable", bookingUrl },
      );
    }

    return {
      platform: "opentable",
      restaurantId: formatRestaurantId("opentable", input.rawRestaurantId),
      rawRestaurantId: input.rawRestaurantId,
      restaurantName,
      slotId: input.slotId,
      date: input.date,
      time: slot.time,
      partySize: input.partySize,
      seatingType: slot.seatingType,
      cancellationFee: slot.cancellationFee,
      depositFee: slot.depositFee,
      cancellationPolicy,
      requiresCard,
      bookingMode: "cdp",
      bookingUrl,
      providerData: {
        slotAvailabilityToken: slot.slotAvailabilityToken,
        slotHash: slot.slotHash,
        slotLockId,
        dinerFirstName: dinerProfile?.firstName,
        dinerLastName: dinerProfile?.lastName,
        dinerEmail: dinerProfile?.email,
        dinerPhone: dinerProfile?.phoneNumber,
      },
    };
  }

  async confirmBooking(preview: StoredPreviewPayload): Promise<BookingResult> {
    if (preview.bookingMode === "handoff") {
      return {
        status: "handoff_required",
        platform: "opentable",
        restaurant_id: preview.restaurantId,
        date: preview.date,
        time: preview.time,
        party_size: preview.partySize,
        booking_url: preview.bookingUrl,
        message:
          "OpenTable is in safe handoff mode (OPENTABLE_BOOKING_MODE=handoff). Open booking_url in your signed-in browser to complete booking.",
      };
    }

    const bookingUrl =
      preview.bookingUrl ??
      buildOpenTableBookingUrl({
        baseUrl: this.client.getBaseUrl(),
        rid: preview.rawRestaurantId,
        date: preview.date,
        time: preview.time,
        partySize: preview.partySize,
      });

    const resp = await this.client.postBookingJson<Record<string, unknown>>(
      "/dapi/booking/make-reservation",
      {
        restaurantId: Number(preview.rawRestaurantId),
        partySize: preview.partySize,
        dateTime: `${preview.date}T${preview.time}`,
        slotAvailabilityToken: preview.providerData.slotAvailabilityToken,
        slotHash: preview.providerData.slotHash,
        slotLockId: preview.providerData.slotLockId,
        firstName: preview.providerData.dinerFirstName,
        lastName: preview.providerData.dinerLastName,
        email: preview.providerData.dinerEmail,
        phoneNumber: preview.providerData.dinerPhone,
      },
      bookingUrl,
    );

    const confirmation =
      resp.confirmationNumber ?? resp.reservationId ?? resp.id;
    if (!confirmation) {
      throw new ReservationError(
        "CHALLENGE_REQUIRED",
        "OpenTable did not confirm the reservation automatically (possible verification prompt). Complete booking in Chrome.",
        { platform: "opentable", bookingUrl },
      );
    }

    return {
      status: "confirmed",
      platform: "opentable",
      restaurant_id: preview.restaurantId,
      reservation_id: String(confirmation),
      confirmation_number: String(confirmation),
      date: preview.date,
      time: preview.time,
      party_size: preview.partySize,
      booking_url: bookingUrl,
      message: "OpenTable reservation confirmed via signed-in Chrome session.",
    };
  }

  async listReservations(includePast: boolean): Promise<Reservation[]> {
    const ssr = await this.client.fetchSsrPage("/user/dining-dashboard");
    const state = ssr.state;
    if (!state) {
      return [];
    }

    const upcomingRaw = findArrayByKeys(state, [
      "upcomingReservations",
      "upcoming",
      "reservations",
    ]) as Record<string, unknown>[];

    const pastRaw = includePast
      ? (findArrayByKeys(state, ["pastReservations", "past", "history"]) as Record<
          string,
          unknown
        >[])
      : [];

    const normalizeItem = (item: Record<string, unknown>, fallbackStatus: string): Reservation | null => {
      const conf = item.confirmationNumber ?? item.reservationId ?? item.id;
      if (!conf) return null;

      const rest = asRecord(item.restaurant);
      const rid = item.restaurantId ?? rest?.id ?? rest?.rid;
      const restaurantName = String(
        item.restaurantName ?? rest?.name ?? "Unknown OpenTable Restaurant",
      );
      const dateTime = typeof item.dateTime === "string" ? item.dateTime : undefined;
      const date = String(item.date ?? dateTime?.slice(0, 10) ?? "");
      const time = String(item.time ?? extractTimeFromIso(dateTime) ?? "00:00");
      const partySize = Number(item.partySize ?? item.covers ?? 0);
      const stateStr = String(item.state ?? item.status ?? fallbackStatus);

      return {
        reservation_id: String(conf),
        platform: "opentable",
        restaurant_id: rid !== undefined ? formatRestaurantId("opentable", String(rid)) : undefined,
        restaurant_name: restaurantName,
        date,
        time,
        party_size: Number.isFinite(partySize) ? partySize : 0,
        status: stateStr,
        seating_type: typeof item.seatingOption === "string" ? item.seatingOption : undefined,
        cancellable: Boolean(item.isCancellable ?? item.cancellable ?? stateStr !== "cancelled"),
      };
    };

    const results: Reservation[] = [];
    for (const item of upcomingRaw) {
      const normalized = normalizeItem(item, "confirmed");
      if (normalized) results.push(normalized);
    }
    for (const item of pastRaw) {
      const normalized = normalizeItem(item, "completed");
      if (normalized) results.push(normalized);
    }
    return results;
  }

  async cancelReservation(reservationId: string, confirm: boolean): Promise<CancelResult> {
    if (!confirm) {
      return {
        status: "dry_run",
        platform: "opentable",
        reservation_id: reservationId,
        message:
          "Dry run only. Re-run cancel_reservation with confirm: true to cancel this OpenTable reservation.",
      };
    }

    if (this.bookingMode === "handoff") {
      throw new ReservationError(
        "NOT_CONFIGURED",
        "OpenTable cancellation via MCP requires OPENTABLE_BOOKING_MODE=cdp, or cancel directly on opentable.com/user/dining-dashboard.",
        {
          platform: "opentable",
          bookingUrl: `${this.client.getBaseUrl()}/user/dining-dashboard`,
        },
      );
    }

    const resp = await this.client.graphql<Record<string, unknown>>(
      "CancelReservation",
      {
        confirmationNumber: reservationId,
      },
      `${this.client.getBaseUrl()}/user/dining-dashboard`,
    );

    const cancelData = asRecord(asRecord(resp.data)?.cancelReservation);
    if (cancelData && cancelData.success === false) {
      throw new ReservationError(
        "PLATFORM_ERROR",
        String(cancelData.errorMessage ?? "OpenTable cancellation was not confirmed."),
        {
          platform: "opentable",
          bookingUrl: `${this.client.getBaseUrl()}/user/dining-dashboard`,
        },
      );
    }

    return {
      status: "cancelled",
      platform: "opentable",
      reservation_id: reservationId,
      message: "OpenTable reservation cancelled.",
    };
  }
}
