import { logStderr, ReservationError } from "../../errors.js";
import type { TokenBucketRateLimiter } from "../../rate-limit.js";
import { resolveResyAuthToken } from "../../auth/keychain.js";
import type { ResyAuthResolver, ResolvedResyAuth } from "../../auth/resy-auth.js";

export const RESY_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const CITY_COORDINATES: Record<string, { lat: number; lng: number }> = {
  "new york": { lat: 40.7128, lng: -74.006 },
  nyc: { lat: 40.7128, lng: -74.006 },
  manhattan: { lat: 40.758, lng: -73.9855 },
  brooklyn: { lat: 40.6782, lng: -73.9442 },
  williamsburg: { lat: 40.7081, lng: -73.9571 },
  queens: { lat: 40.7282, lng: -73.7949 },
  "long island city": { lat: 40.7447, lng: -73.9485 },
  lic: { lat: 40.7447, lng: -73.9485 },
  astoria: { lat: 40.7644, lng: -73.9235 },
  flushing: { lat: 40.7675, lng: -73.8331 },
  weehawken: { lat: 40.7695, lng: -74.0204 },
  hoboken: { lat: 40.744, lng: -74.0324 },
  "jersey city": { lat: 40.7178, lng: -74.0431 },
  "fort lee": { lat: 40.8509, lng: -73.9701 },
  edgewater: { lat: 40.827, lng: -73.9757 },
  hackensack: { lat: 40.8859, lng: -74.0435 },
  "palisades park": { lat: 40.8482, lng: -73.9979 },
  newark: { lat: 40.7357, lng: -74.1724 },
  montclair: { lat: 40.8259, lng: -74.209 },
  "san francisco": { lat: 37.7749, lng: -122.4194 },
  sf: { lat: 37.7749, lng: -122.4194 },
  oakland: { lat: 37.8044, lng: -122.2712 },
  berkeley: { lat: 37.8715, lng: -122.273 },
  "san jose": { lat: 37.3382, lng: -121.8863 },
  "palo alto": { lat: 37.4419, lng: -122.143 },
  "los angeles": { lat: 34.0522, lng: -118.2437 },
  la: { lat: 34.0522, lng: -118.2437 },
  "san diego": { lat: 32.7157, lng: -117.1611 },
  chicago: { lat: 41.8781, lng: -87.6298 },
  miami: { lat: 25.7617, lng: -80.1918 },
  austin: { lat: 30.2672, lng: -97.7431 },
  dallas: { lat: 32.7767, lng: -96.797 },
  houston: { lat: 29.7604, lng: -95.3698 },
  boston: { lat: 42.3601, lng: -71.0589 },
  cambridge: { lat: 42.3736, lng: -71.1097 },
  seattle: { lat: 47.6062, lng: -122.3321 },
  portland: { lat: 45.5152, lng: -122.6784 },
  philadelphia: { lat: 39.9526, lng: -75.1652 },
  washington: { lat: 38.9072, lng: -77.0369 },
  dc: { lat: 38.9072, lng: -77.0369 },
  atlanta: { lat: 33.749, lng: -84.388 },
  denver: { lat: 39.7392, lng: -104.9903 },
  "las vegas": { lat: 36.1699, lng: -115.1398 },
  nashville: { lat: 36.1627, lng: -86.7816 },
  "new orleans": { lat: 29.9511, lng: -90.0715 },
  toronto: { lat: 43.6532, lng: -79.3832 },
  vancouver: { lat: 49.2827, lng: -123.1207 },
  london: { lat: 51.5074, lng: -0.1278 },
  paris: { lat: 48.8566, lng: 2.3522 },
  tokyo: { lat: 35.6762, lng: 139.6503 },
};

export function resolveLocationCoordinatesDetailed(location: string): {
  lat: number;
  lng: number;
  matched: boolean;
} {
  const trimmed = location.trim();
  const coordMatch = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec(trimmed);
  if (coordMatch) {
    const lat = Number(coordMatch[1]);
    const lng = Number(coordMatch[2]);
    if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
      return { lat, lng, matched: true };
    }
  }

  const normalized = trimmed.toLowerCase().replace(/,.*$/, "").trim();
  if (CITY_COORDINATES[normalized]) {
    return { ...CITY_COORDINATES[normalized], matched: true };
  }
  for (const [city, coords] of Object.entries(CITY_COORDINATES)) {
    if (normalized.includes(city)) {
      return { ...coords, matched: true };
    }
  }
  return { lat: 40.7128, lng: -74.006, matched: false };
}

export function resolveLocationCoordinates(location: string): { lat: number; lng: number } {
  const { lat, lng } = resolveLocationCoordinatesDetailed(location);
  return { lat, lng };
}

export interface ResyUserResponse {
  id?: number;
  first_name?: string;
  last_name?: string;
  payment_methods?: Array<{
    id: number;
    is_default?: boolean;
    provider_name?: string;
    display?: string;
    type?: string;
  }>;
}

export interface ResyVenueSlot {
  config?: {
    id?: number | string;
    token?: string;
    type?: string;
  };
  date?: {
    start?: string;
    end?: string;
  };
  payment?: {
    is_paid?: boolean;
    cancellation_fee?: number | null;
    deposit_fee?: number | null;
    service_charge?: string;
  };
}

export interface ResyFindVenue {
  venue?: {
    id?: { resy?: number };
    name?: string;
    type?: string;
    cuisine?: Array<{ name?: string }>;
    location?: {
      neighborhood?: string;
      locality?: string;
      url_slug?: string;
    };
    price_range?: number;
    rating?: number;
    url_slug?: string;
  };
  slots?: ResyVenueSlot[];
}

export interface ResyFindResponse {
  results?: {
    venues?: ResyFindVenue[];
  };
}

export interface ResyVenueSearchHit {
  id?: { resy?: number | string };
  objectID?: string;
  name?: string;
  neighborhood?: string;
  locality?: string;
  cuisine?: string[];
  price_range_id?: number;
  rating?: number | { average?: number; count?: number };
  url_slug?: string;
  location?: {
    code?: string;
    name?: string;
    url_slug?: string;
  };
}

export interface ResyVenueSearchResponse {
  search?: {
    hits?: ResyVenueSearchHit[];
  };
}

export interface ResyDetailsResponse {
  book_token?: {
    value?: string;
    date_expires?: string;
  };
  cancellation?: {
    display?: {
      policy?: string[];
    };
    fee?: {
      amount?: number;
      display?: {
        amount?: string;
      };
    } | null;
  };
  payment?: {
    config?: {
      type?: string;
    };
    amounts?: {
      reservation_charge?: number;
      total?: number;
      deposit?: number;
      cancellation_fee?: number;
    };
    comp?: boolean;
    options?: Array<{
      amounts?: {
        total?: number;
      };
    }>;
  };
  user?: {
    payment_methods?: Array<{
      id: number;
      is_default?: boolean;
      display?: string;
      provider_name?: string;
      type?: string;
    }>;
  };
  venue?: {
    config?: {
      allow_reservations?: boolean;
    };
    location?: {
      name?: string;
    };
  };
}

export interface ResyBookResponse {
  resy_token?: string;
  reservation_id?: number | string;
}

export interface ResyReservationItem {
  reservation_id?: number | string;
  resy_token?: string;
  day?: string;
  time_slot?: string;
  num_seats?: number;
  cancellation?: {
    allowed?: boolean;
  };
  config?: {
    type?: string;
  };
  venue?: {
    id?: number | string;
    name?: string;
  };
  status?: {
    cancelled?: boolean;
    label?: string;
  };
}

export interface ResyReservationsResponse {
  reservations?: ResyReservationItem[];
}

export interface ResyClientOptions {
  baseUrl: string;
  apiKey: string;
  authToken?: string;
  paymentMethodId?: string;
  timeoutMs: number;
  rateLimiter: TokenBucketRateLimiter;
  fetchImpl?: typeof fetch;
  authResolver?: ResyAuthResolver;
  resolveAuth?: () => Promise<{ token?: string; source: "env" | "keychain" | "none" }>;
}

export class ResyClient {
  private readonly baseUrl: string;
  private readonly allowedHost: string;
  private readonly apiKey: string;
  private readonly authTokenOverride?: string;
  private readonly paymentMethodId?: string;
  private readonly timeoutMs: number;
  private readonly rateLimiter: TokenBucketRateLimiter;
  private readonly fetchImpl: typeof fetch;
  private readonly authResolver?: ResyAuthResolver;
  private readonly resolveAuthFn: () => Promise<ResolvedResyAuth>;

  constructor(options: ResyClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.allowedHost = new URL(this.baseUrl).hostname;
    this.apiKey = options.apiKey;
    this.authTokenOverride = options.authToken;
    this.paymentMethodId = options.paymentMethodId;
    this.timeoutMs = options.timeoutMs;
    this.rateLimiter = options.rateLimiter;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.authResolver = options.authResolver;
    this.resolveAuthFn = options.authResolver
      ? () => options.authResolver!.resolve()
      : (options.resolveAuth ?? (() => resolveResyAuthToken(this.authTokenOverride)));
  }

  getConfiguredPaymentMethodId(): string | undefined {
    return this.paymentMethodId;
  }

  invalidateAuth(): void {
    this.authResolver?.invalidate();
  }

  async resolveAuth(forceRefresh = false): Promise<ResolvedResyAuth> {
    if (this.authResolver) {
      return this.authResolver.resolve({ forceRefresh });
    }
    return this.resolveAuthFn();
  }

  private async requireAuthToken(): Promise<string> {
    const resolved = await this.resolveAuthFn();
    if (!resolved.token) {
      throw new ReservationError(
        "NOT_CONFIGURED",
        "Resy auth token is not configured. Set RESY_AUTH_TOKEN or run `npm run auth:resy` to store it in macOS Keychain.",
        { platform: "resy" },
      );
    }
    return resolved.token;
  }

  private async requestJson<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    options: {
      query?: Record<string, string | number | undefined>;
      formBody?: Record<string, string>;
      jsonBody?: Record<string, unknown>;
      requireAuth?: boolean;
      slotOperation?: boolean;
    } = {},
  ): Promise<T> {
    this.rateLimiter.consumeOrThrow("resy");

    const url = new URL(`${this.baseUrl}${path}`);
    if (url.hostname !== this.allowedHost) {
      throw new ReservationError("VALIDATION_ERROR", "Disallowed Resy target host.", {
        platform: "resy",
      });
    }

    if (options.query) {
      for (const [k, v] of Object.entries(options.query)) {
        if (v !== undefined && v !== "") {
          url.searchParams.set(k, String(v));
        }
      }
    }

    const auth = options.requireAuth
      ? await this.requireAuthToken()
      : (await this.resolveAuthFn()).token;

    return this.executeWithOptionalRefresh<T>(method, url, options, auth, false);
  }

  private async executeWithOptionalRefresh<T>(
    method: "GET" | "POST" | "DELETE",
    url: URL,
    options: {
      query?: Record<string, string | number | undefined>;
      formBody?: Record<string, string>;
      jsonBody?: Record<string, unknown>;
      requireAuth?: boolean;
      slotOperation?: boolean;
    },
    auth: string | undefined,
    hasRetriedAuth: boolean,
  ): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `ResyAPI api_key="${this.apiKey}"`,
      Origin: "https://resy.com",
      Referer: "https://resy.com/",
      Accept: "application/json",
      "User-Agent": RESY_USER_AGENT,
    };

    if (auth) {
      headers["x-resy-auth-token"] = auth;
      headers["x-resy-universal-auth"] = auth;
    }

    let body: string | undefined;
    if (options.formBody) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      const params = new URLSearchParams(options.formBody);
      body = params.toString();
    } else if (options.jsonBody) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.jsonBody);
    }

    const startMs = Date.now();
    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method,
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      logStderr("warn", "Resy request failed", {
        platform: "resy",
        method,
        path: url.pathname,
        duration_ms: Date.now() - startMs,
      });
      throw new ReservationError(
        "PLATFORM_ERROR",
        `Resy request failed: ${err instanceof Error ? err.message : String(err)}`,
        { platform: "resy", cause: err },
      );
    }

    logStderr("info", "Resy HTTP request", {
      platform: "resy",
      method,
      path: url.pathname,
      status: response.status,
      duration_ms: Date.now() - startMs,
    });

    if (response.status >= 300 && response.status < 400) {
      throw new ReservationError(
        "CHALLENGE_REQUIRED",
        `Resy returned unexpected redirect (${response.status}).`,
        { platform: "resy", httpStatus: response.status },
      );
    }

    if ((response.status === 401 || response.status === 419) && !hasRetriedAuth && auth && this.authResolver) {
      const refreshed = await this.authResolver.refreshAfterAuthFailure(auth);
      if (refreshed?.token) {
        logStderr("info", "Refreshed Resy auth token after 401/419; retrying request once", {
          platform: "resy",
          source: refreshed.source,
        });
        this.rateLimiter.consumeOrThrow("resy");
        return this.executeWithOptionalRefresh<T>(method, url, options, refreshed.token, true);
      }
    }

    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { raw: text.slice(0, 200) };
    }

    if (!response.ok) {
      if (response.status === 401 || response.status === 419) {
        throw new ReservationError(
          "AUTH_EXPIRED",
          "Resy authentication token is invalid or expired. Sign into resy.com in Chrome, update 1Password, or run `npm run auth:resy:chrome`, then call restaurant_health(refresh_auth: true).",
          { platform: "resy", httpStatus: response.status },
        );
      }
      if (response.status === 403) {
        throw new ReservationError(
          "CHALLENGE_REQUIRED",
          "Resy rejected the request with HTTP 403. Please verify your session in a browser.",
          { platform: "resy", httpStatus: 403 },
        );
      }
      if (response.status === 429) {
        throw new ReservationError(
          "RATE_LIMITED",
          "Resy rate limit reached (HTTP 429). Please wait before making further requests.",
          { platform: "resy", httpStatus: 429 },
        );
      }
      if (options.slotOperation && (response.status === 404 || response.status === 412)) {
        throw new ReservationError(
          "SLOT_GONE",
          "The requested Resy time slot is no longer available.",
          { platform: "resy", httpStatus: response.status },
        );
      }
      if (response.status === 402) {
        throw new ReservationError(
          "CARD_REQUIRED",
          "A valid payment method on your Resy account is required for this booking.",
          { platform: "resy", httpStatus: 402 },
        );
      }

      const message =
        typeof parsed === "object" && parsed !== null && "message" in parsed
          ? String((parsed as { message: unknown }).message)
          : `Resy returned HTTP ${response.status}`;

      throw new ReservationError("PLATFORM_ERROR", message, {
        platform: "resy",
        httpStatus: response.status,
      });
    }

    return parsed as T;
  }

  async getUser(): Promise<ResyUserResponse> {
    return this.requestJson<ResyUserResponse>("GET", "/2/user", { requireAuth: true });
  }

  async find(params: {
    lat: number;
    lng: number;
    day: string;
    partySize: number;
    query?: string;
    venueId?: string;
  }): Promise<ResyFindResponse> {
    return this.requestJson<ResyFindResponse>("GET", "/4/find", {
      query: {
        lat: params.lat,
        long: params.lng,
        day: params.day,
        party_size: params.partySize,
        query: params.query,
        venue_id: params.venueId,
      },
      requireAuth: false,
    });
  }

  async searchVenues(params: {
    lat?: number;
    lng?: number;
    radiusMeters?: number;
    query: string;
    day?: string;
    partySize?: number;
    perPage?: number;
  }): Promise<ResyVenueSearchResponse> {
    const jsonBody: Record<string, unknown> = {
      query: params.query,
      per_page: params.perPage ?? 10,
      types: ["venue"],
    };
    if (params.lat !== undefined && params.lng !== undefined) {
      jsonBody.geo = {
        latitude: params.lat,
        longitude: params.lng,
        radius: params.radiusMeters ?? 24_140,
      };
    }
    if (params.day) {
      jsonBody.slot_filter = {
        day: params.day,
        party_size: params.partySize ?? 2,
      };
    }

    return this.requestJson<ResyVenueSearchResponse>("POST", "/3/venuesearch/search", {
      jsonBody,
      requireAuth: false,
    });
  }

  async getBookingDetails(params: {
    configId: string;
    day: string;
    partySize: number;
  }): Promise<ResyDetailsResponse> {
    return this.requestJson<ResyDetailsResponse>("GET", "/3/details", {
      query: {
        config_id: params.configId,
        day: params.day,
        party_size: params.partySize,
      },
      requireAuth: true,
      slotOperation: true,
    });
  }

  async book(params: {
    bookToken: string;
    paymentMethodId?: number | string;
  }): Promise<ResyBookResponse> {
    const formBody: Record<string, string> = {
      book_token: params.bookToken,
      source_id: "resy.com-venue-details",
    };
    if (params.paymentMethodId !== undefined && params.paymentMethodId !== "") {
      const numericId = Number(params.paymentMethodId);
      formBody.struct_payment_method = JSON.stringify({
        id: Number.isFinite(numericId) ? numericId : params.paymentMethodId,
      });
    }

    return this.requestJson<ResyBookResponse>("POST", "/3/book", {
      formBody,
      requireAuth: true,
      slotOperation: true,
    });
  }

  async listReservations(type: "upcoming" | "past"): Promise<ResyReservationsResponse> {
    return this.requestJson<ResyReservationsResponse>("GET", "/3/user/reservations", {
      query: { type },
      requireAuth: true,
    });
  }

  async cancelReservation(resyToken: string): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>("DELETE", "/3/book", {
      query: { resy_token: resyToken },
      requireAuth: true,
    });
  }
}
