#!/bin/sh
# Push a notification into Muse Agent Bridge outbox (/notify)
# Usage: notify.sh [title] [message] [level] [source]
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
ROOT_DIR="$(dirname -- "$SCRIPT_DIR")"
ENV_FILE="${ENV_FILE:-$ROOT_DIR/.env}"

read_env_key() {
  key="$1"
  [ -f "$ENV_FILE" ] || return 0
  awk -v k="$key" '
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
    {
      pos = index($0, "=")
      if (pos > 0) {
        lhs = substr($0, 1, pos - 1)
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", lhs)
        if (lhs == k) {
          val = substr($0, pos + 1)
          gsub(/^[[:space:]]+|[[:space:]]+$/, "", val)
          gsub(/^["\x27]|["\x27]$/, "", val)
          print val
          exit
        }
      }
    }
  ' "$ENV_FILE"
}

BRIDGE_HOST="${BRIDGE_HOST:-$(read_env_key BRIDGE_HOST)}"
BRIDGE_PORT="${BRIDGE_PORT:-$(read_env_key BRIDGE_PORT)}"
BRIDGE_TOKEN="${BRIDGE_TOKEN:-$(read_env_key BRIDGE_TOKEN)}"
NODE_NAME="${NODE_NAME:-$(read_env_key NODE_NAME)}"

BRIDGE_HOST="${BRIDGE_HOST:-127.0.0.1}"
BRIDGE_PORT="${BRIDGE_PORT:-8787}"
NODE_NAME="${NODE_NAME:-agent-bridge}"

TITLE="${1:-Agent Bridge Notification}"
MESSAGE="${2:-}"
LEVEL="${3:-info}"
SOURCE="${4:-$NODE_NAME}"

if [ -z "$MESSAGE" ]; then
  echo "Usage: $0 [title] <message> [level] [source]" >&2
  exit 1
fi

if [ -z "$BRIDGE_TOKEN" ]; then
  echo "Error: BRIDGE_TOKEN is not set." >&2
  exit 1
fi

export BRIDGE_HOST BRIDGE_PORT BRIDGE_TOKEN TITLE MESSAGE LEVEL SOURCE

node -e '
  const host = process.env.BRIDGE_HOST;
  const port = process.env.BRIDGE_PORT;
  const token = process.env.BRIDGE_TOKEN;
  const payload = {
    title: process.env.TITLE,
    message: process.env.MESSAGE,
    level: process.env.LEVEL,
    source: process.env.SOURCE
  };
  fetch(`http://${host}:${port}/notify`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Token": token },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000)
  }).then(async (r) => {
    const t = await r.text();
    if (!r.ok) { console.error(t); process.exit(1); }
    console.log(t);
  }).catch((e) => { console.error(e.message || e); process.exit(1); });
'
