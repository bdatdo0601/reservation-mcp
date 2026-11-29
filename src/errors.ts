export type ErrorCode =
  | "AUTH_EXPIRED"
  | "NOT_CONFIGURED"
  | "CDP_UNAVAILABLE"
  | "CHALLENGE_REQUIRED"
  | "PERSISTED_QUERY_NOT_FOUND"
  | "CARD_REQUIRED"
  | "SLOT_GONE"
  | "RATE_LIMITED"
  | "PREVIEW_EXPIRED"
  | "CONFIRMATION_REQUIRED"
  | "VALIDATION_ERROR"
  | "PLATFORM_ERROR";

export type PlatformName = "resy" | "opentable";

export interface ReservationErrorOptions {
  platform?: PlatformName;
  httpStatus?: number;
  bookingUrl?: string;
  details?: Record<string, unknown>;
  cause?: unknown;
}

export class ReservationError extends Error {
  readonly code: ErrorCode;
  readonly platform?: PlatformName;
  readonly httpStatus?: number;
  readonly bookingUrl?: string;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, options: ReservationErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ReservationError";
    this.code = code;
    this.platform = options.platform;
    this.httpStatus = options.httpStatus;
    this.bookingUrl = options.bookingUrl;
    this.details = options.details;
  }
}

const SENSITIVE_KEY_PATTERNS = [
  "authorization",
  "auth_token",
  "authtoken",
  "x-resy-auth-token",
  "x-resy-universal-auth",
  "cookie",
  "set-cookie",
  "token",
  "api_key",
  "apikey",
  "secret",
  "password",
  "passwd",
  "csrf",
  "payment",
  "card",
  "cvv",
  "cvc",
  "email",
  "phone",
  "mobile",
];

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase();
  if (
    normalized === "preview_id" ||
    normalized === "previewid" ||
    normalized === "csrf_present"
  ) {
    return false;
  }
  return SENSITIVE_KEY_PATTERNS.some((pattern) => normalized.includes(pattern));
}

export function maskStringSecrets(input: string): string {
  return input
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/(ResyAPI\s+api_key=")[^"]+(")/gi, "$1[REDACTED]$2")
    .replace(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g, "[REDACTED_EMAIL]")
    .replace(/(\+?\d[\d\s().-]{7,}\d)/g, "[REDACTED_PHONE]");
}

export function redactSecrets(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    return maskStringSecrets(value);
  }
  if (typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item, seen));
  }

  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(record)) {
    if (isSensitiveKey(key)) {
      out[key] = "[REDACTED]";
    } else {
      out[key] = redactSecrets(val, seen);
    }
  }
  return out;
}

export interface SerializedError {
  code: ErrorCode;
  message: string;
  platform?: PlatformName;
  http_status?: number;
  booking_url?: string;
  details?: Record<string, unknown>;
}

export function serializeError(err: unknown): SerializedError {
  if (err instanceof ReservationError) {
    const serialized: SerializedError = {
      code: err.code,
      message: maskStringSecrets(err.message),
    };
    if (err.platform) serialized.platform = err.platform;
    if (err.httpStatus !== undefined) serialized.http_status = err.httpStatus;
    if (err.bookingUrl) serialized.booking_url = err.bookingUrl;
    if (err.details) {
      serialized.details = redactSecrets(err.details) as Record<string, unknown>;
    }
    return serialized;
  }

  if (err instanceof Error) {
    return {
      code: "PLATFORM_ERROR",
      message: maskStringSecrets(err.message),
    };
  }

  return {
    code: "PLATFORM_ERROR",
    message: maskStringSecrets(String(err)),
  };
}

export function logStderr(
  level: "info" | "warn" | "error",
  message: string,
  meta?: Record<string, unknown>,
): void {
  const entry: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    msg: maskStringSecrets(message),
  };
  if (meta) {
    entry.meta = redactSecrets(meta);
  }
  process.stderr.write(`${JSON.stringify(entry)}\n`);
}
