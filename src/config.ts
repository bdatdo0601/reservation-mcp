import { z } from "zod";
import { ReservationError } from "./errors.js";

/**
 * Resy's public web client API key used by resy.com.
 * Users may override this via RESY_API_KEY; personal RESY_AUTH_TOKEN is never hardcoded.
 */
export const DEFAULT_RESY_PUBLIC_API_KEY =
  "VbWk7s3L4KiK5fzlO7JD3Q5EYolJI7n5";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

const booleanFlagSchema = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1");

const envSchema = z.object({
  MCP_TRANSPORT: z.enum(["stdio", "http"]).default("stdio"),
  MCP_HTTP_HOST: z.string().default("127.0.0.1"),
  MCP_HTTP_PORT: z.coerce.number().int().min(0).max(65535).default(3456),
  MCP_API_KEY: z.string().optional(),

  RESY_API_KEY: z.string().optional(),
  RESY_AUTH_TOKEN: z.string().optional(),
  RESY_AUTH_TOKEN_OP_REF: z.string().optional(),
  RESY_AUTH_FROM_CDP: booleanFlagSchema.default("true"),
  RESY_AUTH_CACHE_TTL_MS: z.coerce.number().int().min(5_000).max(3_600_000).default(300_000),
  RESY_PAYMENT_METHOD_ID: z.string().optional(),
  RESY_BASE_URL: z.string().url().default("https://api.resy.com"),

  OP_SERVICE_ACCOUNT_TOKEN_FILE: z.string().optional(),

  CHROME_CDP_URL: z.string().url().default("http://127.0.0.1:9222"),
  OPENTABLE_BASE_URL: z.string().url().default("https://www.opentable.com"),
  OPENTABLE_BOOKING_MODE: z.enum(["handoff", "cdp"]).default("handoff"),

  RATE_LIMIT_MAX_PER_MIN: z.coerce.number().int().min(1).max(30).default(10),
  PREVIEW_TTL_MS: z.coerce.number().int().min(10_000).max(600_000).default(180_000),
  REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(60_000).default(15_000),
});

export interface AppConfig {
  transport: "stdio" | "http";
  httpHost: string;
  httpPort: number;
  mcpApiKey?: string;
  resyApiKey: string;
  resyApiKeySource: "env" | "default";
  resyAuthToken?: string;
  resyAuthTokenOpRef?: string;
  resyAuthFromCdp: boolean;
  resyAuthCacheTtlMs: number;
  resyPaymentMethodId?: string;
  resyBaseUrl: string;
  opServiceAccountTokenFile?: string;
  chromeCdpUrl: string;
  openTableBaseUrl: string;
  openTableBookingMode: "handoff" | "cdp";
  rateLimitMaxPerMin: number;
  previewTtlMs: number;
  requestTimeoutMs: number;
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv.slice(2),
): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new ReservationError("VALIDATION_ERROR", "Invalid environment configuration", {
      details: { issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) },
    });
  }

  const data = parsed.data;
  const hasHttpFlag = argv.includes("--http");
  const transport = hasHttpFlag ? "http" : data.MCP_TRANSPORT;

  if (transport === "http") {
    if (!LOOPBACK_HOSTS.has(data.MCP_HTTP_HOST)) {
      throw new ReservationError(
        "VALIDATION_ERROR",
        `HTTP transport may only bind to a loopback address (127.0.0.1, localhost, ::1), got: ${data.MCP_HTTP_HOST}`,
      );
    }
    if (!data.MCP_API_KEY || data.MCP_API_KEY.trim().length < 12) {
      throw new ReservationError(
        "NOT_CONFIGURED",
        "MCP_API_KEY (at least 12 characters) is required when HTTP transport is enabled.",
      );
    }
  }

  const customResyKey = data.RESY_API_KEY?.trim();

  return {
    transport,
    httpHost: data.MCP_HTTP_HOST,
    httpPort: data.MCP_HTTP_PORT,
    mcpApiKey: data.MCP_API_KEY?.trim() || undefined,
    resyApiKey: customResyKey || DEFAULT_RESY_PUBLIC_API_KEY,
    resyApiKeySource: customResyKey ? "env" : "default",
    resyAuthToken: data.RESY_AUTH_TOKEN?.trim() || undefined,
    resyAuthTokenOpRef: data.RESY_AUTH_TOKEN_OP_REF?.trim() || undefined,
    resyAuthFromCdp: data.RESY_AUTH_FROM_CDP,
    resyAuthCacheTtlMs: data.RESY_AUTH_CACHE_TTL_MS,
    resyPaymentMethodId: data.RESY_PAYMENT_METHOD_ID?.trim() || undefined,
    resyBaseUrl: data.RESY_BASE_URL.replace(/\/+$/, ""),
    opServiceAccountTokenFile: data.OP_SERVICE_ACCOUNT_TOKEN_FILE?.trim() || undefined,
    chromeCdpUrl: data.CHROME_CDP_URL.replace(/\/+$/, ""),
    openTableBaseUrl: data.OPENTABLE_BASE_URL.replace(/\/+$/, ""),
    openTableBookingMode: data.OPENTABLE_BOOKING_MODE,
    rateLimitMaxPerMin: data.RATE_LIMIT_MAX_PER_MIN,
    previewTtlMs: data.PREVIEW_TTL_MS,
    requestTimeoutMs: data.REQUEST_TIMEOUT_MS,
  };
}
