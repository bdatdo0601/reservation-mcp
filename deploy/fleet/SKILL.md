---
name: reservations
description: >-
  Search restaurants, check availability, preview fees, and safely book or
  cancel reservations on Resy and OpenTable via the reservations MCP server.
---

# Restaurant Reservations Playbook

## Core Safety Workflow
1. Always start read queries with `search_restaurants` and `check_availability`.
2. **Mandatory two-step booking:**
   - Call `preview_booking(restaurant_id, slot_id, date, party_size)` first.
   - Present the exact date, time, party size, seating type, cancellation/deposit fees, card requirement, and `expires_at` (3-minute TTL) clearly to the user.
   - Only call `confirm_booking(preview_id, confirm: true)` after the user explicitly confirms.
3. **Delayed HITL approvals (`PREVIEW_EXPIRED`):**
   - Fleet `#chat` approvals can outlive the 3-minute preview TTL. If `confirm_booking` returns `PREVIEW_EXPIRED`, immediately re-run `preview_booking` for the same slot, report any updated fee/policy terms, and request confirmation again.
4. **OpenTable handoff / challenges / card verification:**
   - If `confirm_booking` returns `status: "handoff_required"` or any tool returns `CHALLENGE_REQUIRED` or `CARD_REQUIRED` with a `booking_url`, stop immediately (do not retry) and render the `booking_url` prominently as a tappable link so the user can finish on their phone or Mac.
5. **Cancellation:**
   - Always run `cancel_reservation` with `confirm: false` first if summarizing, and only pass `confirm: true` when the user confirms cancellation.

## Expired Tokens (`AUTH_EXPIRED` / `CDP_UNAVAILABLE`)
1. First run `restaurant_health(refresh_auth: true)` once — this clears cached auth and re-reads live sources (1Password `RESY_AUTH_TOKEN_OP_REF`, macOS Keychain, and signed-in Chrome CDP).
2. If Resy still reports `AUTH_EXPIRED` or `NOT_CONFIGURED`:
   - Tell the user to sign into `https://resy.com` in the Mac mini Chrome session (if `RESY_AUTH_FROM_CDP=true`), OR update `op://Fleet-Agent/Resy/auth_token` in 1Password, OR run `npm run auth:resy:chrome` on the Mac mini. Then re-run `restaurant_health(refresh_auth: true)` — no server restart is needed.
3. If OpenTable reports `CDP_UNAVAILABLE` or `AUTH_EXPIRED`:
   - Tell the user to check Chrome CDP on the Mac mini (`npm run setup:mac-mini -- --status`) and ensure `https://www.opentable.com` is signed in.
