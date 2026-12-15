# collab launcher

Host-side helper started as the `ai` user. It listens on
`/home/omp/.omp/run/collab-launcher.sock` and starts `omp` sessions in tmux when
asked by `collab-hub`.

- `omp --session-id=<new-uuid>` (with tmux `-c <cwd>`) for a fresh session.
- `omp --resume=<sessionId>` for an old session.
- New folders are allowed only under `/home/omp/repos`; new sessions are also
  allowed in projects that already have session history.
- `op: "stop"` reads the registry meta for `instanceId`, verifies the pid is an
  `omp` process owned by the current user, sends SIGTERM and waits for exit. It
  does not delete session files; `omp --continue` works afterward.
- One tmux server, session names `collab-<id-prefix>`; attach with
  `tmux attach -t collab-<id-prefix>`.

The user cannot enable linger under systemd (`Access denied` without root), so
boot persistence uses the user's crontab (`@reboot`) and `run-launcher.sh`,
which keeps the launcher alive with `flock` + restart loop.

```bash
crontab -l | grep -q collab-launcher || \
  (crontab -l; cat /home/omp/collab-relay/launcher/crontab.example) | crontab -
```
