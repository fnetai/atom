#!/bin/sh
# Removes the container of the old Atom's database, and what was in it.
set -eu
docker rm -fv atom-oracle >/dev/null 2>&1 && echo "atom-oracle removed" || echo "atom-oracle was not there"
