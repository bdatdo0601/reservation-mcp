import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const KEYCHAIN_SERVICE = "reservation-mcp";
export const RESY_KEYCHAIN_ACCOUNT = "resy-auth-token";

export type KeychainCommandRunner = (
  file: string,
  args: string[],
) => Promise<{ stdout: string; stderr: string }>;

const defaultRunner: KeychainCommandRunner = async (file, args) => {
  return execFileAsync(file, args, { timeout: 5_000 });
};

export interface KeychainOptions {
  platform?: NodeJS.Platform;
  runner?: KeychainCommandRunner;
}

export async function getKeychainSecret(
  service: string,
  account: string,
  options: KeychainOptions = {},
): Promise<string | undefined> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return undefined;
  }

  const runner = options.runner ?? defaultRunner;
  try {
    const { stdout } = await runner("security", [
      "find-generic-password",
      "-s",
      service,
      "-a",
      account,
      "-w",
    ]);
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

export async function setKeychainSecret(
  service: string,
  account: string,
  secret: string,
  options: KeychainOptions = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    throw new Error("macOS Keychain is only supported on darwin.");
  }
  const trimmed = secret.trim();
  if (!trimmed) {
    throw new Error("Secret value cannot be empty.");
  }

  const runner = options.runner ?? defaultRunner;
  await runner("security", [
    "add-generic-password",
    "-U",
    "-s",
    service,
    "-a",
    account,
    "-w",
    trimmed,
  ]);
}

export async function deleteKeychainSecret(
  service: string,
  account: string,
  options: KeychainOptions = {},
): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return false;
  }

  const runner = options.runner ?? defaultRunner;
  try {
    await runner("security", [
      "delete-generic-password",
      "-s",
      service,
      "-a",
      account,
    ]);
    return true;
  } catch {
    return false;
  }
}

export interface ResolvedSecret {
  token?: string;
  source: "env" | "keychain" | "none";
}

export async function resolveResyAuthToken(
  envToken?: string,
  options: KeychainOptions = {},
): Promise<ResolvedSecret> {
  const trimmedEnv = envToken?.trim();
  if (trimmedEnv) {
    return { token: trimmedEnv, source: "env" };
  }

  const keychainToken = await getKeychainSecret(
    KEYCHAIN_SERVICE,
    RESY_KEYCHAIN_ACCOUNT,
    options,
  );
  if (keychainToken) {
    return { token: keychainToken, source: "keychain" };
  }

  return { source: "none" };
}
