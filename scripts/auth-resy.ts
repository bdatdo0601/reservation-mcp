import { createInterface } from "node:readline/promises";
import {
  deleteKeychainSecret,
  KEYCHAIN_SERVICE,
  RESY_KEYCHAIN_ACCOUNT,
  setKeychainSecret,
} from "../src/auth/keychain.js";
import { writeOnePasswordSecret } from "../src/auth/onepassword.js";
import { ResyAuthResolver } from "../src/auth/resy-auth.js";
import { extractResyTokenFromCdpDetailed } from "../src/auth/resy-cdp.js";
import { loadConfig } from "../src/config.js";
import { ReservationError } from "../src/errors.js";
import { ResyClient } from "../src/platforms/resy/client.js";
import { TokenBucketRateLimiter } from "../src/rate-limit.js";

function parseFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && args[idx + 1] && !args[idx + 1]!.startsWith("--")) {
    return args[idx + 1]!.trim();
  }
  const eqPrefix = `${flag}=`;
  const eqArg = args.find((a) => a.startsWith(eqPrefix));
  return eqArg ? eqArg.slice(eqPrefix.length).trim() : undefined;
}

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
      "Paste your Resy x-resy-auth-token (never printed back; stored in Keychain or 1Password):\n",
    );
    const token = await rl.question("RESY_AUTH_TOKEN: ");
    return token.trim();
  } finally {
    rl.close();
  }
}

async function verifyResyToken(token: string, config: ReturnType<typeof loadConfig>): Promise<number> {
  const client = new ResyClient({
    baseUrl: config.resyBaseUrl,
    apiKey: config.resyApiKey,
    authToken: token,
    timeoutMs: config.requestTimeoutMs,
    rateLimiter: new TokenBucketRateLimiter({ maxPerMinute: 10 }),
    resolveAuth: async () => ({ token, source: "env" }),
  });
  const user = await client.getUser();
  return user.payment_methods?.length ?? 0;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const config = loadConfig(process.env, []);

  if (args.includes("--help") || args.includes("-h")) {
    process.stderr.write(
      [
        "Usage: npm run auth:resy -- [options]",
        "",
        "Options:",
        "  --from-chrome             Extract Resy token from signed-in Chrome CDP session",
        "  --op-ref <op://...>       Save token to 1Password item instead of macOS Keychain",
        "  --status                  Verify currently resolved Resy token without printing it",
        "  --clear                   Remove Resy token from macOS Keychain",
        "  --no-verify               Skip live GET /2/user verification before saving",
        "",
      ].join("\n"),
    );
    return;
  }

  if (args.includes("--clear")) {
    const deleted = await deleteKeychainSecret(KEYCHAIN_SERVICE, RESY_KEYCHAIN_ACCOUNT);
    process.stderr.write(
      deleted
        ? "Removed Resy auth token from macOS Keychain.\n"
        : "No Resy auth token found in macOS Keychain.\n",
    );
    return;
  }

  if (args.includes("--status")) {
    const resolver = new ResyAuthResolver({
      envToken: config.resyAuthToken,
      opRef: config.resyAuthTokenOpRef,
      opServiceAccountTokenFile: config.opServiceAccountTokenFile,
      allowCdpFallback: config.resyAuthFromCdp,
      chromeCdpUrl: config.chromeCdpUrl,
    });
    const resolved = await resolver.resolve({ forceRefresh: true });
    if (!resolved.token) {
      process.stderr.write("Resy auth status: NOT_CONFIGURED (no token found).\n");
      process.exit(1);
    }
    const paymentCount = await verifyResyToken(resolved.token, config);
    process.stderr.write(
      `Resy auth status: OK (source=${resolved.source}, payment_methods=${paymentCount}, token_len=${resolved.token.length}).\n`,
    );
    return;
  }

  const opRef = parseFlagValue(args, "--op-ref") ?? config.resyAuthTokenOpRef;
  const fromChrome = args.includes("--from-chrome");
  const skipVerify = args.includes("--no-verify");

  let token = "";
  let verifiedPaymentCount: number | undefined;

  if (fromChrome) {
    process.stderr.write(
      `Reading signed-in Resy session from Chrome CDP (${config.chromeCdpUrl})...\n` +
        `(If Chrome shows an "Allow remote debugging?" dialog, click Allow.)\n`,
    );
    const extracted = await extractResyTokenFromCdpDetailed(config.chromeCdpUrl, {
      timeoutMs: 20_000,
    });

    if (extracted.candidates.length === 0) {
      process.stderr.write(
        [
          "Error: Could not find any Resy token candidates in Chrome.",
          `Diagnostics: endpoint_source=${extracted.endpointSource ?? "none"}, found_resy_tab=${extracted.foundResyTab}, resy_cookies=${extracted.resyCookieCount}, cookie_names=[${extracted.resyCookieNames.join(",")}], storage_keys=[${extracted.resyStorageKeys.join(",")}]${extracted.error ? `, detail=${extracted.error}` : ""}`,
          "Make sure Chrome remote debugging is active (--remote-debugging-port=9222 or chrome://inspect/#remote-debugging) and you are signed into https://resy.com.",
        ].join("\n") + "\n",
      );
      process.exit(1);
    }

    if (skipVerify) {
      token = extracted.candidates[0]!.token;
    } else {
      const attemptResults: string[] = [];
      for (const cand of extracted.candidates.slice(0, 5)) {
        const expLabel = cand.jwtExpIso ? ` exp=${cand.jwtExpIso}` : "";
        const expiredLabel = cand.isExpired ? " expired=true" : "";
        try {
          verifiedPaymentCount = await verifyResyToken(cand.token, config);
          token = cand.token;
          process.stderr.write(
            `Verified candidate ${cand.sourceKind}:${cand.keyName}${expLabel} (${verifiedPaymentCount} saved payment method${verifiedPaymentCount === 1 ? "" : "s"}).\n`,
          );
          break;
        } catch (err) {
          const code = err instanceof ReservationError ? `${err.code}${err.httpStatus ? `:${err.httpStatus}` : ""}` : "ERROR";
          attemptResults.push(`${cand.sourceKind}:${cand.keyName}(${code}${expiredLabel}${expLabel})`);
        }
      }

      if (!token) {
        process.stderr.write(
          [
            "Error: Found Resy token candidate(s) in Chrome, but none passed GET /2/user verification.",
            `Tested candidates: ${attemptResults.join(", ")}`,
            `Diagnostics: endpoint_source=${extracted.endpointSource ?? "none"}, found_resy_tab=${extracted.foundResyTab}, cookie_names=[${extracted.resyCookieNames.join(",")}], storage_keys=[${extracted.resyStorageKeys.join(",")}]`,
            "Please sign out and sign back into https://resy.com in Chrome, then re-run `npm run auth:resy:chrome`.",
          ].join("\n") + "\n",
        );
        process.exit(1);
      }
    }
  } else {
    token = await readTokenFromStdinOrPrompt();
  }

  if (!token) {
    process.stderr.write("Error: empty token provided.\n");
    process.exit(1);
  }

  if (!skipVerify && verifiedPaymentCount === undefined) {
    verifiedPaymentCount = await verifyResyToken(token, config);
    process.stderr.write(
      `Verified Resy token against /2/user (${verifiedPaymentCount} saved payment method${verifiedPaymentCount === 1 ? "" : "s"}).\n`,
    );
  }

  if (opRef) {
    await writeOnePasswordSecret(opRef, token, {
      serviceAccountTokenFile: config.opServiceAccountTokenFile,
    });
    process.stderr.write(`Updated Resy auth token in 1Password (${opRef}, length=${token.length}).\n`);
    return;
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
