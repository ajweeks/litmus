#!/usr/bin/env bash
# Build and serve litmus, and expose it through a Cloudflare Tunnel.
#
#   next start (127.0.0.1:3000)  <-  cloudflared  <-  https://litmus.ajweeks.com
#
# One-time setup:
#   cloudflared tunnel create litmus
#   cloudflared tunnel route dns litmus litmus.ajweeks.com
#
# Settings come from .env / .env.local (see .env.example): the Turnstile keys are required here;
# ACCESS_PASSWORD is optional (unset, visitors only solve the captcha). Users bring their own API keys, so the server needs none.
# Ctrl-C (or either process exiting) stops both.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

TUNNEL_NAME="${TUNNEL_NAME:-litmus}"
PORT="${PORT:-3000}"

for cmd in node npm cloudflared curl; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "error: $cmd is not installed" >&2; exit 1; }
done
if ! cloudflared tunnel info "$TUNNEL_NAME" >/dev/null 2>&1; then
  echo "error: no Cloudflare tunnel named '$TUNNEL_NAME'. Create it with:" >&2
  echo "  cloudflared tunnel create $TUNNEL_NAME" >&2
  echo "  cloudflared tunnel route dns $TUNNEL_NAME litmus.ajweeks.com" >&2
  exit 1
fi

set -a
for f in .env .env.local; do [[ -f "$f" ]] && source "$f"; done
set +a

# Public, so the sign-in page is required: Turnstile keeps bots out. ACCESS_PASSWORD, if set, also
# keeps strangers out; without it anyone who passes the captcha can use the app (with their own keys).
missing=()
for var in TURNSTILE_SITE_KEY TURNSTILE_SECRET_KEY; do
  [[ -n "${!var:-}" ]] || missing+=("$var")
done
if (( ${#missing[@]} )); then
  echo "error: missing in .env: ${missing[*]} (see .env.example)" >&2
  exit 1
fi
[[ -n "${ACCESS_PASSWORD:-}" ]] || echo "note: ACCESS_PASSWORD is unset; sign-in is the captcha alone." >&2

# Strangers share this server, so one person's chat mustn't shape another's verdicts unless
# FACTCHECK_SHARED_VERDICTS is set explicitly in .env.
export FACTCHECK_SHARED_VERDICTS="${FACTCHECK_SHARED_VERDICTS:-off}"
# Requests arrive from the tunnel on localhost; the visitor's address is in CF-Connecting-IP.
# Only trusted here: without the tunnel in front, those headers are whatever the client sends.
export TRUST_PROXY=1
export NODE_ENV=production

[[ -d node_modules ]] || npm ci
npm run build

pids=()
cleanup() {
  trap - EXIT INT TERM
  kill "${pids[@]}" 2>/dev/null || true
  wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# Bound to loopback, so the tunnel is the only way in.
npx --no-install next start -H 127.0.0.1 -p "$PORT" &
pids+=("$!")

healthy=""
for _ in {1..60}; do
  if curl -fsS -o /dev/null "http://127.0.0.1:$PORT/"; then healthy=1; break; fi
  kill -0 "${pids[0]}" 2>/dev/null || break
  sleep 0.5
done
[[ -n "$healthy" ]] || { echo "error: litmus did not start; see the output above." >&2; exit 1; }

echo "Starting Cloudflare tunnel '$TUNNEL_NAME' -> http://127.0.0.1:$PORT"
cloudflared tunnel --no-autoupdate run --url "http://127.0.0.1:$PORT" "$TUNNEL_NAME" &
pids+=("$!")

# Return as soon as either process exits; the EXIT trap then stops the other.
wait -n
