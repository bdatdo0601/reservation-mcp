import { createInterface } from "node:readline/promises";
import {
  deleteKeychainSecret,
  KEYCHAIN_SERVICE,
  RESY_KEYCHAIN_ACCOUNT,
  setKeychainSecret,
} from "../src/auth/keychain.js";

async function readTokenFromStdinOrPrompt(): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString("utf8").trim();
  }

  const rl = createInterface({
    input: process.stdin,
    output: process.stderr,
  });

  try {
    process.stderr.write(
      "Paste your Resy x-resy-auth-token (input will be stored in macOS Keychain under service 'reservation-mcp'):\n",
    );
    const token = await rl.question("RESY_AUTH_TOKEN: ");
    return token.trim();
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--clear")) {
    const deleted = await deleteKeychainSecret(KEYCHAIN_SERVICE, RESY_KEYCHAIN_ACCOUNT);
    process.stderr.write(
      deleted
        ? "Removed Resy auth token from macOS Keychain.\n"
        : "No Resy auth token found in macOS Keychain.\n",
    );
    return;
  }

  const token = await readTokenFromStdinOrPrompt();
  if (!token) {
    process.stderr.write("Error: empty token provided.\n");
    process.exit(1);
  }

  await setKeychainSecret(KEYCHAIN_SERVICE, RESY_KEYCHAIN_ACCOUNT, token);
  process.stderr.write(
    `Saved Resy auth token to macOS Keychain (service="${KEYCHAIN_SERVICE}", account="${RESY_KEYCHAIN_ACCOUNT}", length=${token.length}).\n`,
  );
}

main().catch((err) => {
  process.stderr.write(`Failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
