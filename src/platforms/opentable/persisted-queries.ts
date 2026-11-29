import { ReservationError } from "../../errors.js";

export type OpenTableOperation =
  | "Autocomplete"
  | "RestaurantsAvailability"
  | "SlotLock"
  | "CancelReservation";

export interface PersistedQueryDefinition {
  operationName: OpenTableOperation;
  sha256Hash: string;
  envOverrideKey: string;
}

/**
 * Isolated OpenTable GraphQL persisted-query definitions.
 * If OpenTable rotates a persisted-query hash, override via the corresponding
 * OPENTABLE_GQL_HASH_<OPNAME> environment variable or update this map.
 */
export const OPENTABLE_PERSISTED_QUERIES: Record<OpenTableOperation, PersistedQueryDefinition> = {
  Autocomplete: {
    operationName: "Autocomplete",
    sha256Hash: "8f3b2e8e23f4a8b099b9b7f5a3e67a9f2d8c113d7f2a1f4a3c7c6f65e7b2c1a0",
    envOverrideKey: "OPENTABLE_GQL_HASH_AUTOCOMPLETE",
  },
  RestaurantsAvailability: {
    operationName: "RestaurantsAvailability",
    sha256Hash: "b2d05a06151b3cb21d9dfce4f021303eeba288fac347068b29c1cb66badc46af",
    envOverrideKey: "OPENTABLE_GQL_HASH_RESTAURANTSAVAILABILITY",
  },
  SlotLock: {
    operationName: "SlotLock",
    sha256Hash: "110591c1e1d3df66e92d50f1aa251f9c282467c326bb94f6cb5a43e16f4eb4e0",
    envOverrideKey: "OPENTABLE_GQL_HASH_SLOTLOCK",
  },
  CancelReservation: {
    operationName: "CancelReservation",
    sha256Hash: "f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8",
    envOverrideKey: "OPENTABLE_GQL_HASH_CANCELRESERVATION",
  },
};

export function resolvePersistedQueryHash(
  operation: OpenTableOperation,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const def = OPENTABLE_PERSISTED_QUERIES[operation];
  const override = env[def.envOverrideKey]?.trim();
  return override || def.sha256Hash;
}

export function buildPersistedQueryBody(
  operation: OpenTableOperation,
  variables: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  return {
    operationName: operation,
    variables,
    extensions: {
      persistedQuery: {
        version: 1,
        sha256Hash: resolvePersistedQueryHash(operation, env),
      },
    },
  };
}

export function assertNoPersistedQueryError(
  payload: unknown,
  operation: OpenTableOperation,
): void {
  if (!payload || typeof payload !== "object") return;
  const errors = (payload as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return;

  for (const err of errors) {
    if (!err || typeof err !== "object") continue;
    const msg = String((err as { message?: unknown }).message ?? "");
    const code = String(
      ((err as { extensions?: { code?: unknown } }).extensions?.code) ?? "",
    );
    if (
      msg.includes("PersistedQueryNotFound") ||
      code === "PERSISTED_QUERY_NOT_FOUND"
    ) {
      throw new ReservationError(
        "PERSISTED_QUERY_NOT_FOUND",
        `OpenTable rejected the persisted GraphQL query hash for "${operation}". Update ${OPENTABLE_PERSISTED_QUERIES[operation].envOverrideKey} or src/platforms/opentable/persisted-queries.ts.`,
        {
          platform: "opentable",
          details: { operation },
        },
      );
    }
  }
}
