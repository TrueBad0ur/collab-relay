# collab launcher

Host-side helper started as the `ai` user. It listens on
`/home/omp/.omp/run/collab-launcher.sock` and starts `omp` sessions in tmux when
asked by `collab-hub`.

- `omp --session-id=<new-uuid>` (with tmux `-c <cwd>`) for a fresh session.
- `omp --resume=<sessionId>` for an old session.
- `op: "start", temp: true` starts a new session with cwd `/tmp`; it appears
  under the `/tmp` project and can be continued later.
- `op: "delete"` verifies the session is not active (registry metas plus a
  POSIX `lockf` on `session-owners/<id>.lock`), removes its rows from
  `~/.omp/agent/history.db`, deletes the JSONL file, matching artifact
  directory and `.lock.os` sidecar, and drops owner lock/draft files. Active
  sessions are refused with `session is active; stop it first`.
- Both get `--thinking=<value>` from the current effective `defaultThinkingLevel`
  (`omp config get defaultThinkingLevel --json` in the target folder). OMP
  otherwise restores a resumed session's saved `thinking_level_change` (often
  `high`) and ignores `defaultThinkingLevel`; the explicit flag makes
  Continue/New Session follow `~/.omp/agent/config.yml`.
- New folders are allowed only under `/home/omp/repos`; new sessions are also
  allowed in projects that already have session history.
- `op: "upload"` validates the session UUID and cwd (matches the session header
  when a JSONL exists), sanitizes the file name, creates `<cwd>/files/`, and
  writes the decoded base64 payload without overwriting existing files
  (unique `-N` suffix). Used by the guest `📎` button; max 25 MB.
- `op: "stop"` reads the registry meta for `instanceId`, verifies the pid is an
  `omp` process owned by the current user, sends SIGTERM and waits for exit. It
  does not delete session files; `omp --continue` works afterward.
- One tmux server, session names `collab-<id-prefix>`; attach with
  `tmux attach -t collab-<id-prefix>`.

OMP's `auto` thinking level is resolved to a concrete level (TUI shows the auto
icon, the web guest can show e.g. `thinking → high`); that is not a missing
config read. The TUI status icon is the source of truth for the mode.

The user cannot enable linger under systemd (`Access denied` without root), so
boot persistence uses the user's crontab (`@reboot` + per-minute keepalive) and
`run-launcher.sh`, which keeps the launcher alive with `flock` + restart loop.

Do **not** run the launcher as a transient `systemd-run --user` unit and later
`systemctl --user stop` it: the unit's `KillMode=control-group` kills the tmux
server and every OMP session under it. Cron owns the launcher now. To reload
launcher code, kill only `collab-launcher.py`; `run-launcher.sh` restarts it and
tmux survives. Never stop the cron service or kill the tmux server for a reload.

```bash
crontab -l | grep -q collab-launcher || \
  (crontab -l; cat /home/omp/collab-relay/launcher/crontab.example) | crontab -
```
