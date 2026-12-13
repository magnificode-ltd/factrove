#!/bin/sh
# API container entrypoint.
# serve (the default) starts the HTTP server and does not migrate.
# migrate runs prisma migrate deploy and exits.
# FACTROVE_MIGRATE=1 migrates and then serves. Any other value does not migrate.
# FACTROVE_EE=true (trimmed, any case) makes serve run /app/ee/api/dist/main.js instead of dist/main.js.
# That file is checked before any migration runs.
set -eu

cd /app

run_migrate() {
  node ./node_modules/prisma/build/index.js migrate deploy
}

case "${1:-serve}" in
  serve)
    ee_flag=$(printf '%s' "${FACTROVE_EE:-}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//' | tr '[:upper:]' '[:lower:]')
    if [ "$ee_flag" = "true" ] && [ ! -f /app/ee/api/dist/main.js ]; then
      echo "FACTROVE_EE is true but /app/ee/api/dist/main.js is missing. Unset FACTROVE_EE or use an image that includes the ee build." >&2
      exit 1
    fi
    if [ "${FACTROVE_MIGRATE:-}" = "1" ]; then
      run_migrate
    fi
    if [ "$ee_flag" = "true" ]; then
      exec node /app/ee/api/dist/main.js
    fi
    exec node dist/main.js
    ;;
  migrate)
    exec node ./node_modules/prisma/build/index.js migrate deploy
    ;;
  *)
    exec "$@"
    ;;
esac
