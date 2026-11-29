import { randomBytes } from "node:crypto";
import { ReservationError } from "./errors.js";
import type { StoredPreviewPayload } from "./platforms/types.js";

interface StoredEntry {
  payload: StoredPreviewPayload;
  expiresAtMs: number;
}

export interface PreviewStoreOptions {
  ttlMs?: number;
  now?: () => number;
}

/**
 * In-memory, single-use store for two-step booking previews.
 * Enforces strict TTL (default 3 minutes) and single consumption.
 */
export class PreviewStore {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, StoredEntry>();

  constructor(options: PreviewStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? 180_000;
    this.now = options.now ?? (() => Date.now());
  }

  private pruneExpired(currentNow: number): void {
    for (const [id, entry] of this.entries.entries()) {
      if (currentNow >= entry.expiresAtMs) {
        this.entries.delete(id);
      }
    }
  }

  create(payload: StoredPreviewPayload): { previewId: string; expiresAt: string } {
    const currentNow = this.now();
    this.pruneExpired(currentNow);

    const previewId = `prv_${randomBytes(18).toString("base64url")}`;
    const expiresAtMs = currentNow + this.ttlMs;

    this.entries.set(previewId, {
      payload,
      expiresAtMs,
    });

    return {
      previewId,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  consume(previewId: string): StoredPreviewPayload {
    const currentNow = this.now();
    this.pruneExpired(currentNow);

    const entry = this.entries.get(previewId);
    if (!entry) {
      throw new ReservationError(
        "PREVIEW_EXPIRED",
        "Booking preview not found, expired, or already used. Run preview_booking again.",
      );
    }

    // Single-use: delete immediately on retrieval regardless of downstream outcome.
    this.entries.delete(previewId);

    if (currentNow >= entry.expiresAtMs) {
      throw new ReservationError(
        "PREVIEW_EXPIRED",
        "Booking preview has expired. Run preview_booking again to fetch fresh terms.",
      );
    }

    return entry.payload;
  }

  size(): number {
    this.pruneExpired(this.now());
    return this.entries.size;
  }
}
