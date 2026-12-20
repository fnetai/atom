#!/bin/sh
# Starts the old Atom's database in a container of its own and prints the URL to put in
# ATOM_ORACLE_URL. It is empty and local: it listens on 127.0.0.1 only.
#
#   ATOM_DB_DIR   a checkout of fnetai/atom-db (default: ../atom-db next to this repository)
set -eu

here=$(cd "$(dirname "$0")" && pwd)
atom_db=${ATOM_DB_DIR:-$here/../../atom-db}
queries=$atom_db/queries/default
name=atom-oracle
port=${ATOM_ORACLE_PORT:-54329}

[ -f "$queries/01-setup.sql" ] || { echo "No queries/default in $atom_db; set ATOM_DB_DIR" >&2; exit 1; }

if ! docker ps -a --format '{{.Names}}' | grep -qx "$name"; then
  docker run -d --name "$name" --label com.avioos.test=1 --tmpfs /var/lib/postgresql/data \
    -e POSTGRES_PASSWORD=oracle -e POSTGRES_DB=atom_oracle \
    -p "127.0.0.1:$port:5432" postgres:16-alpine >/dev/null
else
  docker start "$name" >/dev/null
fi

i=0
until docker exec "$name" pg_isready -q -U postgres -d atom_oracle; do
  i=$((i + 1)); [ "$i" -lt 60 ] || { echo "PostgreSQL did not start" >&2; exit 1; }
  sleep 1
done

# The old setup, as fnet-atom-db-cli runs it: every file in name order, each rendered with
# the one variable the templates take. The files are written to be run again.
for file in "$queries"/*.sql "$queries"/*.sql.njk; do
  sed 's/{{HASHID_SECRET | safe}}/oracle/' "$file" |
    docker exec -i -e PGOPTIONS="-c client_min_messages=warning" "$name" psql -q -v ON_ERROR_STOP=1 -1 -U postgres -d atom_oracle >/dev/null
done

echo "ATOM_ORACLE_URL=postgres://postgres:oracle@127.0.0.1:$port/atom_oracle"
