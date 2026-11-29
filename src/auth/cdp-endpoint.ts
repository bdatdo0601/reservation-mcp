import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ReservationError } from "../errors.js";

export type CdpEndpointSource = "ws_url" | "json_version" | "devtools_active_port";

export interface ResolvedCdpEndpoint {
  wsEndpoint: string;
  source: CdpEndpointSource;
}

export interface ResolveCdpEndpointOptions {
  userDataDir?: string;
  candidateFiles?: string[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function getCandidateDevToolsActivePortFiles(userDataDir?: string): string[] {
  const home = os.homedir();
  const candidates: string[] = [];

  if (userDataDir?.trim()) {
    candidates.push(path.join(userDataDir.trim(), "DevToolsActivePort"));
  }
  if (process.env.CHROME_USER_DATA_DIR?.trim()) {
    candidates.push(path.join(process.env.CHROME_USER_DATA_DIR.trim(), "DevToolsActivePort"));
  }

  candidates.push(
    path.join(home, "Library", "Application Support", "Google", "Chrome", "DevToolsActivePort"),
    path.join(home, ".chrome-reservation-mcp", "DevToolsActivePort"),
    path.join(home, "Library", "Application Support", "Google", "Chrome Canary", "DevToolsActivePort"),
    path.join(home, ".config", "google-chrome", "DevToolsActivePort"),
  );

  return [...new Set(candidates)];
}

/**
 * Resolves a Chrome CDP HTTP or WebSocket URL into a concrete WebSocket URL.
 * Supports:
 * - Direct `ws://` / `wss://` URLs
 * - Standard `--remote-debugging-port` (`GET /json/version`)
 * - Chrome `chrome://inspect/#remote-debugging` (`DevToolsActivePort`, where `/json/version` returns 404)
 */
export async function resolveCdpEndpoint(
  cdpUrl: string,
  options: ResolveCdpEndpointOptions = {},
): Promise<ResolvedCdpEndpoint> {
  const trimmed = cdpUrl.trim().replace(/\/+$/, "");
  if (trimmed.startsWith("ws://") || trimmed.startsWith("wss://")) {
    return { wsEndpoint: trimmed, source: "ws_url" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new ReservationError("CDP_UNAVAILABLE", `Invalid CHROME_CDP_URL: ${cdpUrl}`, {
      platform: "opentable",
      cause: err,
    });
  }

  const targetPort = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = Math.min(options.timeoutMs ?? 2_000, 5_000);

  let probeError: string | undefined;
  try {
    const resp = await fetchImpl(`${trimmed}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (resp.ok) {
      const json = (await resp.json()) as { webSocketDebuggerUrl?: unknown };
      if (typeof json.webSocketDebuggerUrl === "string" && json.webSocketDebuggerUrl.startsWith("ws")) {
        return {
          wsEndpoint: json.webSocketDebuggerUrl,
          source: "json_version",
        };
      }
      probeError = "/json/version did not include webSocketDebuggerUrl";
    } else {
      probeError = `/json/version returned HTTP ${resp.status}`;
    }
  } catch (err) {
    probeError = err instanceof Error ? err.message : String(err);
  }

  const candidates =
    options.candidateFiles ?? getCandidateDevToolsActivePortFiles(options.userDataDir);

  for (const filePath of candidates) {
    try {
      const content = await readFile(filePath, "utf8");
      const lines = content
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const filePort = lines[0];
      const wsPath = lines[1];
      if (filePort === targetPort && wsPath && wsPath.startsWith("/")) {
        const wsScheme = parsed.protocol === "https:" ? "wss:" : "ws:";
        return {
          wsEndpoint: `${wsScheme}//${parsed.hostname}:${filePort}${wsPath}`,
          source: "devtools_active_port",
        };
      }
    } catch {
      // File missing or unreadable; check next candidate.
    }
  }

  throw new ReservationError(
    "CDP_UNAVAILABLE",
    `Cannot resolve Chrome CDP WebSocket at ${cdpUrl} (${probeError ?? "unreachable"}, and no matching DevToolsActivePort file for port ${targetPort}). Launch Chrome with --remote-debugging-port=${targetPort} or enable chrome://inspect/#remote-debugging.`,
    { platform: "opentable" },
  );
}
