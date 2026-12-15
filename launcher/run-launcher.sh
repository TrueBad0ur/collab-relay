#!/bin/bash
set -u
export HOME=/home/omp
export PATH=/home/omp/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
LOCK=/home/omp/.omp/run/collab-launcher.lock
exec 9>"$LOCK"
flock -n 9 || exit 0
while true; do
  /usr/bin/python3 /home/omp/collab-relay/launcher/collab-launcher.py
  sleep 2
done
