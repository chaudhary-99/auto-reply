#!/usr/bin/env bash
# A local preview of the console with sample data, for working on the UI without touching the live Worker or its
# database. Builds a throwaway D1 under .wrangler/preview (schema + every migration + scripts/preview-seed.mjs) the
# first time, then runs `wrangler dev --local`. It prints a sign-in link (one use, 10 minutes; run it again
# for a new one). Its throwaway key is in .dev.vars (created here if missing; preview only, git-ignored).
#
#   bash scripts/preview.sh           # start (builds the sample database if it isn't there)
#   bash scripts/preview.sh --reset   # rebuild the sample database first
set -euo pipefail
cd "$(dirname "$0")/.."
[ -d node_modules ] || npm install --no-audit --no-fund
DIR=.wrangler/preview
DB="$(node -e 'console.log(require("fs").readFileSync("wrangler.jsonc","utf8").match(/"database_name":\s*"([^"]+)"/)[1])')"
if [ "${1:-}" = "--reset" ] || [ ! -f "$DIR/seeded" ]; then
  rm -rf "$DIR" && mkdir -p "$DIR"
  run() { npx wrangler d1 execute "$DB" --local --persist-to "$DIR" -y "$@" >/dev/null; }
  run --file schema.sql
  for f in $(ls migrations/*.sql | sort); do run --file "$f"; done
  node scripts/preview-seed.mjs > "$DIR/seed.sql"
  run --file "$DIR/seed.sql"
  touch "$DIR/seeded"
fi
if [ ! -f .dev.vars ]; then
  printf 'CONSOLE_KEY=%s\nREVIEW_KEY=preview-review\nINBOUND_SECRET=dev\nMETA_VERIFY_TOKEN=dev\nMETA_APP_SECRET=dev-app-secret\nANTHROPIC_API_KEY=dev\n' "$(openssl rand -hex 32)" > .dev.vars
fi
echo "When it's ready, open: $(node --input-type=module -e '
import { readFileSync } from "node:fs"; import { signInLink } from "./scripts/link.mjs";
console.log(signInLink("http://localhost:" + process.argv[1], readFileSync(".dev.vars", "utf8").match(/^CONSOLE_KEY=(.*)$/m)[1]));' "${PORT:-8791}")"
exec npx wrangler dev --local --port "${PORT:-8791}" --persist-to "$DIR"
