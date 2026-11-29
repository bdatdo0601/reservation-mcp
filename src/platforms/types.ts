import { ReservationError, type PlatformName } from "../errors.js";

export type Platform = PlatformName;
export type PlatformTarget = Platform | "all";

export function formatRestaurantId(platform: Platform, rawId: string | number): string {
  return `${platform}:${String(rawId).trim()}`;
}

export function parseRestaurantId(restaurantId: string): {
  platform: Platform;
  rawId: string;
} {
  const trimmed = restaurantId.trim();
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx <= 0 || colonIdx === trimmed.length - 1) {
    throw new ReservationError(
      "VALIDATION_ERROR",
      `Invalid restaurant_id "${restaurantId}". Expected "<platform>:<id>" (e.g. "resy:1234" or "opentable:5678").`,
    );
  }

  const prefix = trimmed.slice(0, colonIdx);
  const rawId = trimmed.slice(colonIdx + 1).trim();
  if ((prefix !== "resy" && prefix !== "opentable") || !rawId) {
    throw new ReservationError(
      "VALIDATION_ERROR",
      `Unsupported platform prefix in restaurant_id "${restaurantId}". Expected "resy:<id>" or "opentable:<id>".`,
    );
  }

  return { platform: prefix, rawId };
}

export interface Restaurant {
  id: string;
  platform: Platform;
  raw_id: string;
  name: string;
  neighborhood?: string;
  cuisine?: string;
  price_range?: string;
  rating?: number;
  url?: string;
}

export interface TimeSlot {
  slot_id: string;
  time: string;
  seating_type?: string;
  cancellation_fee?: string;
  deposit_fee?: string;
  requires_card: boolean;
}

export interface BookingPreview {
  preview_id: string;
  expires_at: string;
  platform: Platform;
  restaurant_id: string;
  restaurant_name?: string;
  date: string;
  time: string;
  party_size: number;
  seating_type?: string;
  cancellation_fee?: string;
  deposit_fee?: string;
  cancellation_policy?: string;
  requires_card: boolean;
  payment_method_summary?: string;
  booking_mode: "api" | "handoff" | "cdp";
  booking_url?: string;
  note: string;
}

export interface StoredPreviewPayload {
  platform: Platform;
  restaurantId: string;
  rawRestaurantId: string;
  restaurantName?: string;
  slotId: string;
  date: string;
  time: string;
  partySize: number;
  seatingType?: string;
  cancellationFee?: string;
  depositFee?: string;
  cancellationPolicy?: string;
  requiresCard: boolean;
  bookingMode: "api" | "handoff" | "cdp";
  bookingUrl?: string;
  providerData: Record<string, unknown>;
}

export interface BookingResult {
  status: "confirmed" | "handoff_required";
  platform: Platform;
  restaurant_id: string;
  reservation_id?: string;
  confirmation_number?: string;
  date: string;
  time: string;
  party_size: number;
  booking_url?: string;
  message: string;
}

export interface Reservation {
  reservation_id: string;
  platform: Platform;
  restaurant_id?: string;
  restaurant_name: string;
  date: string;
  time: string;
  party_size: number;
  status: string;
  seating_type?: string;
  cancellable: boolean;
}

export interface CancelResult {
  status: "dry_run" | "cancelled";
  platform: Platform;
  reservation_id: string;
  message: string;
}

export interface PlatformHealth {
  platform: Platform;
  configured: boolean;
  ready: boolean;
  auth_source?: string;
  booking_mode?: string;
  details: string;
  refresh_hint?: string;
  error_code?: string;
}

export interface SearchInput {
  query: string;
  location: string;
  date?: string;
  partySize?: number;
  radiusMiles?: number;
}

export interface AvailabilityInput {
  rawRestaurantId: string;
  date: string;
  partySize: number;
  preferredTime?: string;
}

export interface PreviewInput {
  rawRestaurantId: string;
  slotId: string;
  date: string;
  partySize: number;
}

export interface PlatformAdapter {
  readonly platform: Platform;
  health(options?: { refreshAuth?: boolean }): Promise<PlatformHealth>;
  searchRestaurants(input: SearchInput): Promise<Restaurant[]>;
  checkAvailability(input: AvailabilityInput): Promise<{
    restaurant_name?: string;
    slots: TimeSlot[];
  }>;
  previewBooking(input: PreviewInput): Promise<StoredPreviewPayload>;
  confirmBooking(preview: StoredPreviewPayload): Promise<BookingResult>;
  listReservations(includePast: boolean): Promise<Reservation[]>;
  cancelReservation(reservationId: string, confirm: boolean): Promise<CancelResult>;
}
