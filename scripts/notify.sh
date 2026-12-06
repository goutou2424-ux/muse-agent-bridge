#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

if [[ -f "${ROOT_DIR}/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "${ROOT_DIR}/.env"
  set +a
fi

TITLE="${1:-}"
MESSAGE="${2:-}"
LEVEL="${3:-info}"

if [[ -z "$TITLE" && -z "$MESSAGE" ]]; then
  echo "Usage: $0 <title> <message> [info|warn|alert]" >&2
  exit 1
fi

HOST="${BRIDGE_HOST:-127.0.0.1}"
PORT="${BRIDGE_PORT:-8787}"
BRIDGE_URL="${BRIDGE_URL:-http://${HOST}:${PORT}}"
TOKEN="${BRIDGE_TOKEN:-}"

if [[ -z "$TOKEN" ]]; then
  echo "Error: BRIDGE_TOKEN is not set (export it or define it in .env)" >&2
  exit 1
fi

node - "$BRIDGE_URL" "$TOKEN" "$TITLE" "$MESSAGE" "$LEVEL" <<'NODE'
const [bridgeUrl, token, title, message, level] = process.argv.slice(2);
const url = `${bridgeUrl.replace(/\/$/, '')}/notify`;

fetch(url, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Token': token
  },
  body: JSON.stringify({ title, message, level }),
  signal: AbortSignal.timeout(10000)
})
  .then(async (res) => {
    const text = await res.text();
    if (!res.ok) {
      console.error(`HTTP ${res.status}: ${text}`);
      process.exit(1);
    }
    console.log(text);
  })
  .catch((err) => {
    console.error(err.message || String(err));
    process.exit(1);
  });
NODE
