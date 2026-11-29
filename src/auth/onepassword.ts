import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const CANDIDATE_OP_BINARIES = [
  "/opt/homebrew/bin/op",
  "/usr/local/bin/op",
  "op",
];

export type OpCommandRunner = (
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) => Promise<{ stdout: string; stderr: string }>;

const defaultRunner: OpCommandRunner = async (file, args, env) => {
  return execFileAsync(file, args, { env, timeout: 10_000 });
};

export interface OnePasswordOptions {
  serviceAccountTokenFile?: string;
  env?: NodeJS.ProcessEnv;
  runner?: OpCommandRunner;
  opBinary?: string;
}

export function resolveOpBinary(override?: string): string {
  if (override) return override;
  for (const candidate of CANDIDATE_OP_BINARIES) {
    if (candidate === "op" || existsSync(candidate)) {
      return candidate;
    }
  }
  return "op";
}

async function buildOpEnv(options: OnePasswordOptions): Promise<NodeJS.ProcessEnv> {
  const baseEnv: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
  if (baseEnv.OP_SERVICE_ACCOUNT_TOKEN?.trim()) {
    return baseEnv;
  }

  const tokenFile =
    options.serviceAccountTokenFile ??
    baseEnv.OP_SERVICE_ACCOUNT_TOKEN_FILE ??
    path.join(os.homedir(), ".fleet", "op-service-account.token");

  try {
    const fileToken = (await readFile(tokenFile, "utf8")).trim();
    if (fileToken) {
      baseEnv.OP_SERVICE_ACCOUNT_TOKEN = fileToken;
    }
  } catch {
    // Missing service-account file is fine; interactive `op` biometric/CLI session may still work.
  }

  return baseEnv;
}

export function parseOpRef(opRef: string): { vault: string; item: string; field: string } | null {
  const trimmed = opRef.trim();
  if (!trimmed.startsWith("op://")) return null;
  const parts = trimmed.slice("op://".length).split("/").filter(Boolean);
  if (parts.length < 3) return null;
  const [vault, item, ...fieldParts] = parts;
  if (!vault || !item || fieldParts.length === 0) return null;
  return {
    vault,
    item,
    field: fieldParts.join("."),
  };
}

export async function readOnePasswordSecret(
  opRef: string,
  options: OnePasswordOptions = {},
): Promise<string | undefined> {
  const trimmed = opRef.trim();
  if (!trimmed.startsWith("op://")) {
    return undefined;
  }

  const opBin = resolveOpBinary(options.opBinary);
  const runner = options.runner ?? defaultRunner;
  const env = await buildOpEnv(options);

  try {
    const { stdout } = await runner(opBin, ["read", trimmed, "--no-newline"], env);
    const value = stdout.trim();
    return value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

export async function writeOnePasswordSecret(
  opRef: string,
  secretValue: string,
  options: OnePasswordOptions = {},
): Promise<void> {
  const parsed = parseOpRef(opRef);
  if (!parsed) {
    throw new Error(`Invalid 1Password reference "${opRef}". Expected op://<vault>/<item>/<field>.`);
  }
  const trimmedSecret = secretValue.trim();
  if (!trimmedSecret) {
    throw new Error("Secret value cannot be empty.");
  }

  const opBin = resolveOpBinary(options.opBinary);
  const runner = options.runner ?? defaultRunner;
  const env = await buildOpEnv(options);

  try {
    await runner(
      opBin,
      ["item", "edit", parsed.item, "--vault", parsed.vault, `${parsed.field}=${trimmedSecret}`],
      env,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
    const itemMissing =
      msg.includes("not found") ||
      msg.includes("isn't an item") ||
      msg.includes("could not find");
    if (!itemMissing) {
      throw err;
    }

    await runner(
      opBin,
      [
        "item",
        "create",
        "--category",
        "API Credential",
        "--title",
        parsed.item,
        "--vault",
        parsed.vault,
        `${parsed.field}[password]=${trimmedSecret}`,
      ],
      env,
    );
  }
}
