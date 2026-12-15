#!/bin/sh
# Boots a built API image twice against a throwaway PostgreSQL: once with FACTROVE_EE unset
# (core dist/main.js) and once with FACTROVE_EE=true (/app/ee/api/dist/main.js), and checks
# that each answers /api/v1/health and runs the expected entry. Run it after building the api target.
# Usage: docker build --target api --tag factrove-api:local . && sh scripts/api-image-smoke.sh factrove-api:local
# Container and network names are unique per run, and cleanup removes only what this run created.
set -eu

image="${1:?usage: sh scripts/api-image-smoke.sh <image>}"
suffix="$$-$(date +%s)"
network="factrove-smoke-${suffix}"
db="factrove-smoke-db-${suffix}"
api="factrove-smoke-api-${suffix}"
database_url="postgresql://factrove:factrove@${db}:5432/factrove"
network_created=""
db_created=""
api_created=""

cleanup() {
  if [ -n "$api_created" ]; then
    docker rm -f "$api" >/dev/null 2>&1 || true
  fi
  if [ -n "$db_created" ]; then
    docker rm -fv "$db" >/dev/null 2>&1 || true
  fi
  if [ -n "$network_created" ]; then
    docker network rm "$network" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

network_created=1
docker network create "$network" >/dev/null
db_created=1
docker run -d --name "$db" --network "$network" \
  -e POSTGRES_USER=factrove -e POSTGRES_PASSWORD=factrove -e POSTGRES_DB=factrove \
  postgres:17.11@sha256:2d2b8998d31037bf721cfdf764d76ba74171b4fab3431b7f72c27c56ddbdf9e3 >/dev/null
# -h 127.0.0.1 waits for the TCP listener, not the temporary socket-only server used during init.
tries=0
until docker exec "$db" pg_isready -h 127.0.0.1 -U factrove -d factrove >/dev/null 2>&1; do
  tries=$((tries + 1))
  if [ "$tries" -ge 60 ]; then
    echo "PostgreSQL did not start" >&2
    exit 1
  fi
  sleep 1
done

docker run --rm --network "$network" -e DATABASE_URL="$database_url" "$image" migrate

# boot <unset|true> <expected process args>
boot() {
  ee="$1"
  entry="$2"
  set -- \
    -e DATABASE_URL="$database_url" \
    -e BETTER_AUTH_SECRET=smoke-test-only-secret-with-32-plus-chars \
    -e WEB_ORIGIN=http://localhost:3000 \
    -e API_PUBLIC_ORIGIN=http://localhost:3001 \
    -e PUBLIC_BASE_URL=http://localhost:3000 \
    -e EMAIL_TRANSPORT=log \
    -e S3_BUCKET=factrove \
    -e S3_REGION=us-east-1 \
    -e S3_ENDPOINT=http://127.0.0.1:3900 \
    -e S3_FORCE_PATH_STYLE=true \
    -e AWS_ACCESS_KEY_ID=smoke \
    -e AWS_SECRET_ACCESS_KEY=smoke
  # The core run leaves FACTROVE_EE out of the environment entirely.
  if [ "$ee" = "true" ]; then
    set -- "$@" -e FACTROVE_EE=true
  fi
  api_created=1
  docker run -d --name "$api" --network "$network" "$@" "$image" >/dev/null
  tries=0
  until docker exec "$api" node -e "fetch('http://127.0.0.1:3001/api/v1/health').then((response)=>process.exit(response.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; do
    tries=$((tries + 1))
    if [ "$tries" -ge 60 ]; then
      docker logs "$api" >&2 || true
      echo "API did not become healthy with FACTROVE_EE=${ee}" >&2
      exit 1
    fi
    sleep 1
  done
  if ! docker top "$api" -o args | grep -F "$entry" >/dev/null; then
    docker top "$api" -o args >&2 || true
    echo "Expected the process ${entry} with FACTROVE_EE=${ee}" >&2
    exit 1
  fi
  echo "Healthy with FACTROVE_EE=${ee}: ${entry}"
  docker rm -f "$api" >/dev/null
  api_created=""
}

boot unset "node dist/main.js"
boot true "node /app/ee/api/dist/main.js"
