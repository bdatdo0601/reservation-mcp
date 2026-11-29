#!/usr/bin/env bash
set -euo pipefail

# Turnkey local setup for running reservation-mcp on an always-on Mac mini
# alongside Fleet's Always-On Assistant (lighthouse).
#
# Usage:
#   bash scripts/setup-mac-mini.sh [--port 9222] [--skip-chrome] [--install-skill [VAULT_DIR]]
#   bash scripts/setup-mac-mini.sh --status
#   bash scripts/setup-mac-mini.sh --uninstall

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
PLIST_LABEL="io.github.bdatdo0601.reservation-mcp.chrome"
PLIST_PATH="${HOME}/Library/LaunchAgents/${PLIST_LABEL}.plist"
CHROME_PROFILE_DIR="${HOME}/.chrome-reservation-mcp"
CHROME_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

CDP_PORT="9222"
SKIP_CHROME=false
INSTALL_SKILL=false
VAULT_DIR="${HOME}/agent-ob-vault"
ACTION="install"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port)
      CDP_PORT="${2:-9222}"
      shift 2
      ;;
    --skip-chrome)
      SKIP_CHROME=true
      shift
      ;;
    --install-skill)
      INSTALL_SKILL=true
      if [[ -n "${2:-}" && "${2}" != --* ]]; then
        VAULT_DIR="$2"
        shift 2
      else
        shift
      fi
      ;;
    --status)
      ACTION="status"
      shift
      ;;
    --uninstall)
      ACTION="uninstall"
      shift
      ;;
    -h|--help)
      sed -n '3,11p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

cdp_active_port_matches() {
  local port="$1"
  local f
  for f in \
    "${HOME}/Library/Application Support/Google/Chrome/DevToolsActivePort" \
    "${CHROME_PROFILE_DIR}/DevToolsActivePort"; do
    if [[ -f "${f}" ]] && [[ "$(head -n 1 "${f}" 2>/dev/null | tr -d '[:space:]')" == "${port}" ]]; then
      echo "${f}"
      return 0
    fi
  done
  return 1
}

check_status() {
  echo "=== reservation-mcp Mac mini Status ==="
  echo "Repo: ${REPO_DIR}"
  if [[ -f "${REPO_DIR}/dist/index.js" ]]; then
    echo "Build: OK (${REPO_DIR}/dist/index.js)"
  else
    echo "Build: MISSING (run npm run build)"
  fi

  if command -v node >/dev/null 2>&1; then
    echo "Node: $(command -v node) ($(node -v))"
  else
    echo "Node: NOT FOUND"
  fi

  if command -v op >/dev/null 2>&1; then
    echo "1Password CLI: $(command -v op)"
  elif [[ -x /opt/homebrew/bin/op ]]; then
    echo "1Password CLI: /opt/homebrew/bin/op"
  else
    echo "1Password CLI: NOT FOUND (optional)"
  fi

  if [[ -f "${PLIST_PATH}" ]]; then
    echo "Chrome LaunchAgent: installed (${PLIST_PATH})"
  else
    echo "Chrome LaunchAgent: not installed"
  fi

  if curl -fsS "http://127.0.0.1:${CDP_PORT}/json/version" >/dev/null 2>&1; then
    echo "Chrome CDP (127.0.0.1:${CDP_PORT}): LISTENING (/json/version)"
  elif active_file="$(cdp_active_port_matches "${CDP_PORT}")"; then
    echo "Chrome CDP (127.0.0.1:${CDP_PORT}): LISTENING (DevToolsActivePort: ${active_file})"
  else
    echo "Chrome CDP (127.0.0.1:${CDP_PORT}): NOT LISTENING"
  fi
}

uninstall_chrome_agent() {
  if [[ -f "${PLIST_PATH}" ]]; then
    launchctl bootout "gui/$(id -u)" "${PLIST_PATH}" >/dev/null 2>&1 || true
    rm -f "${PLIST_PATH}"
    echo "Removed Chrome CDP LaunchAgent (${PLIST_PATH})."
  else
    echo "Chrome CDP LaunchAgent not installed."
  fi
}

if [[ "${ACTION}" == "status" ]]; then
  check_status
  exit 0
fi

if [[ "${ACTION}" == "uninstall" ]]; then
  uninstall_chrome_agent
  exit 0
fi

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Warning: setup-mac-mini.sh is designed for macOS; skipping LaunchAgent steps." >&2
  SKIP_CHROME=true
fi

echo "==> Checking Node.js..."
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js (>=20) is required." >&2
  exit 1
fi
NODE_BIN="$(command -v node)"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [[ "${NODE_MAJOR}" -lt 20 ]]; then
  echo "Error: Node.js >= 20 required, found $(node -v)." >&2
  exit 1
fi

echo "==> Installing dependencies & building reservation-mcp..."
cd "${REPO_DIR}"
npm ci
npm run build

if [[ "${SKIP_CHROME}" == false ]]; then
  if [[ ! -x "${CHROME_BIN}" ]]; then
    echo "Warning: Google Chrome not found at '${CHROME_BIN}'. Skipping Chrome CDP LaunchAgent." >&2
  else
    echo "==> Configuring persistent Chrome CDP LaunchAgent on 127.0.0.1:${CDP_PORT}..."
    mkdir -p "${HOME}/Library/LaunchAgents" "${CHROME_PROFILE_DIR}" "${HOME}/.reservation-mcp"

    cat > "${PLIST_PATH}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${PLIST_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${CHROME_BIN}</string>
    <string>--remote-debugging-port=${CDP_PORT}</string>
    <string>--remote-debugging-address=127.0.0.1</string>
    <string>--user-data-dir=${CHROME_PROFILE_DIR}</string>
    <string>--no-first-run</string>
    <string>--no-default-browser-check</string>
    <string>https://www.opentable.com</string>
    <string>https://resy.com</string>
  </array>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${HOME}/.reservation-mcp/chrome-cdp.out.log</string>
  <key>StandardErrorPath</key>
  <string>${HOME}/.reservation-mcp/chrome-cdp.err.log</string>
</dict>
</plist>
EOF

    if curl -fsS "http://127.0.0.1:${CDP_PORT}/json/version" >/dev/null 2>&1 || cdp_active_port_matches "${CDP_PORT}" >/dev/null; then
      echo "Chrome CDP is already listening on 127.0.0.1:${CDP_PORT}; skipping launchctl restart."
    else
      launchctl bootout "gui/$(id -u)" "${PLIST_PATH}" >/dev/null 2>&1 || true
      launchctl bootstrap "gui/$(id -u)" "${PLIST_PATH}"
      launchctl kickstart -k "gui/$(id -u)/${PLIST_LABEL}" >/dev/null 2>&1 || true
    fi
  fi
fi

if [[ "${INSTALL_SKILL}" == true ]]; then
  TARGET_SKILL_DIR="${VAULT_DIR}/_skills/reservations"
  mkdir -p "${TARGET_SKILL_DIR}"
  cp "${REPO_DIR}/deploy/fleet/SKILL.md" "${TARGET_SKILL_DIR}/SKILL.md"
  echo "==> Installed Fleet Assistant skill to ${TARGET_SKILL_DIR}/SKILL.md"
fi

echo ""
echo "==> Done! Add this server block to ~/.fleet/assistant.json under \"mcp_servers\":"
cat <<EOF
{
  "name": "reservations",
  "transport": "stdio",
  "command": "${NODE_BIN}",
  "args": ["${REPO_DIR}/dist/index.js"],
  "env": {
    "CHROME_CDP_URL": "http://127.0.0.1:${CDP_PORT}",
    "OPENTABLE_BOOKING_MODE": "handoff",
    "RESY_AUTH_FROM_CDP": "true",
    "RESY_AUTH_TOKEN_OP_REF": "op://Fleet-Agent/Resy/auth_token"
  },
  "enabled": true,
  "exposure": "personal_devices",
  "require_approval_tools": ["confirm_booking", "cancel_reservation"]
}
EOF
echo ""
echo "Next steps on Mac mini:"
echo "  1. Open Screen Sharing on Mac mini and sign into https://www.opentable.com and https://resy.com in the Chrome window."
echo "  2. Optionally save your Resy token to 1Password (or Keychain): npm run auth:resy:chrome"
echo "  3. Reload Fleet Assistant in #chat or run: npm run smoke:read"
