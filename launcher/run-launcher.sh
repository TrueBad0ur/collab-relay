#!/bin/bash
set -u
export HOME="${HOME:-/home/omp}"
export OMP_HOME="${OMP_HOME:-$HOME}"
export PATH="${HOME}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
LOCK="${OMP_HOME}/.omp/run/collab-launcher.lock"
exec 9>"$LOCK"
flock -n 9 || exit 0
while true; do
  /usr/bin/python3 "${HOME}/collab-relay/launcher/collab-launcher.py"
  sleep 2
done
