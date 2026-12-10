#!/bin/sh
# Creates .env with random local-only secrets, or fills in any that are missing or empty. Never changes a value
# that is already set, so existing passwords keep working.
set -eu
cd "$(dirname "$0")/.."
rand() { od -An -N24 -tx1 /dev/urandom | tr -d ' \n'; }
umask 077
touch .env
added=0
add() {
  current=$(grep "^$1=" .env | tail -n 1 | cut -d= -f2- || true)
  if [ -z "$current" ]; then
    grep -v "^$1=" .env >.env.tmp || true
    mv .env.tmp .env
    printf '%s=%s\n' "$1" "$2" >>.env
    added=$((added + 1))
  fi
}
add POSTGRES_PASSWORD "$(rand)"
add APP_DB_PASSWORD "$(rand)"
add SIGNING_SECRET "$(rand)$(rand)"
# The mock Stripe accepts whatever test key and webhook secret it is given; these just have Stripe's shape.
add STRIPE_SECRET_KEY "sk_test_$(rand)"
add STRIPE_WEBHOOK_SECRET "whsec_$(rand)"
# For `npm run dev` on this machine (Docker Compose sets its own values for the containers).
app_password=$(grep '^APP_DB_PASSWORD=' .env | cut -d= -f2-)
add DATABASE_URL "postgres://shop_app:${app_password}@127.0.0.1:55433/shop"
add STRIPE_API_BASE "http://127.0.0.1:12111"
chmod 600 .env
echo "Added $added value(s) to .env." >&2
