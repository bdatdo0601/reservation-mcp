import { loadConfig } from "../src/config.js";
import { serializeError } from "../src/errors.js";
import { createRuntimeDeps } from "../src/server.js";

/**
 * Read-only live smoke test: checks platform health and searches restaurants.
 * Never calls preview_booking, confirm_booking, or cancel_reservation.
 */
async function main(): Promise<void> {
  const config = loadConfig(process.env, []);
  const deps = createRuntimeDeps(config);

  try {
    const health = await Promise.all([
      deps.adapters.resy.health(),
      deps.adapters.opentable.health(),
    ]);

    const query = process.argv[2] ?? "Carbone";
    const location = process.argv[3] ?? "New York";
    const date = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

    const searchSettled = await Promise.allSettled([
      deps.adapters.resy.searchRestaurants({ query, location, date, partySize: 2 }),
      deps.adapters.opentable.searchRestaurants({ query, location, date, partySize: 2 }),
    ]);

    const report = {
      health,
      search: {
        query,
        location,
        date,
        resy:
          searchSettled[0].status === "fulfilled"
            ? { count: searchSettled[0].value.length, sample: searchSettled[0].value.slice(0, 3) }
            : { error: serializeError(searchSettled[0].reason) },
        opentable:
          searchSettled[1].status === "fulfilled"
            ? { count: searchSettled[1].value.length, sample: searchSettled[1].value.slice(0, 3) }
            : { error: serializeError(searchSettled[1].reason) },
      },
    };

    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } finally {
    if (deps.close) {
      await deps.close();
    }
  }
}

main().catch((err) => {
  process.stderr.write(`${JSON.stringify({ error: serializeError(err) })}\n`);
  process.exit(1);
});
