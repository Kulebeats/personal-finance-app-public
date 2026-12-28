#!/usr/bin/env bash
# OPS-011: start this job's own PostgreSQL 18 on the runner's loopback, and
# prove that it, not some other listener, is what answers there.
#
#   start-postgres.sh [docker run option ...] [-- postgres option ...]
#
# The test-target guard only accepts a server that itself reports a loopback
# address. A service container published on 127.0.0.1 reports its bridge address,
# so the image runs on the host network, listening on loopback only. Port 55432, not 5432: the guard's own
# tests treat 5432 as a shared endpoint that test code must never reach.
set -euo pipefail

readonly PORT=55432 ATTEMPTS=30
readonly IDENTITY='SELECT system_identifier FROM pg_control_system()'

run_options=()
while [ $# -gt 0 ] && [ "$1" != "--" ]; do run_options+=("$1"); shift; done
if [ $# -gt 0 ]; then shift; fi

# Sockets on the port. A closed one in TIME-WAIT does not stop a listener.
holders() { sudo ss -Htanp "sport = :$PORT" | awk '$1 != "TIME-WAIT" { print $1, $4, $6 }'; }

# The port lies in Linux's automatic range, so an outgoing connection can take
# it first. Reserve it, then let any earlier holder finish.
reserved=$(sysctl -n net.ipv4.ip_local_reserved_ports)
sudo sysctl -qw "net.ipv4.ip_local_reserved_ports=${reserved:+$reserved,}$PORT"
for ((attempt = 1; attempt <= ATTEMPTS; attempt++)); do
  held=$(holders)
  if [ -z "$held" ]; then break; fi
  sleep 2
done
if [ -n "$held" ]; then
  echo "::error::Port $PORT is held by another program, so no database was started." >&2
  head -n 5 <<< "$held" >&2
  exit 1
fi

container=$(docker run -d --name pfa-postgres --network host "${run_options[@]}" \
  -e POSTGRES_USER=ci -e POSTGRES_PASSWORD=ci -e POSTGRES_DB=postgres -e PGPORT=$PORT \
  postgres:18 -c listen_addresses=127.0.0.1 "$@")

fail() {
  echo "::error::$1" >&2
  docker logs --tail 50 "$container" >&2
  exit 1
}

# The socket lives inside the new container, so only this job's cluster answers on it.
identity() { docker exec -e PGPASSWORD=ci "$container" psql -X -U ci -d postgres -h "$1" -p $PORT -tAc "$IDENTITY" 2>/dev/null || true; }

for ((attempt = 1; attempt <= ATTEMPTS; attempt++)); do
  if [ "$(docker inspect -f '{{.State.Running}}' "$container")" != "true" ]; then fail "This job's PostgreSQL stopped before it was ready."; fi
  own=$(identity /var/run/postgresql)
  answering=$(identity 127.0.0.1)
  if [[ "$own" =~ ^[0-9]+$ && "$answering" =~ ^[0-9]+$ ]]; then
    if [ "$own" != "$answering" ]; then fail "Another PostgreSQL answers on 127.0.0.1:$PORT."; fi
    # server/testing/bootstrap-database.mjs checks this again on its own connection before it creates anything.
    echo "TEST_DATABASE_CLUSTER_ID=$own" >> "$GITHUB_ENV"
    exit 0
  fi
  sleep 2
done
fail "This job's PostgreSQL did not answer on 127.0.0.1:$PORT."
