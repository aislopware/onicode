# Onicode

An open-source desktop (`apps/desktop`, rendering `apps/web`) and mobile (`apps/mobile`) GUI over a Node WebSocket server (`apps/server`). There is no web app.

- Never kill processes by pattern (`pkill -f`, `pgrep | kill`, path-matched PIDs); stop only PIDs you spawned. Never detach dev servers or builds with `nohup`, `setsid`, `tmux` or `systemd-run`.
- Never write to live `~/.onicode/userdata`: copy it with `vp run migrate-dev-db`.
- Never edit or import from `.repos/`.
- Sync t3code with `node scripts/upstream-sync.ts --pr`, never `git merge upstream/main`, and do not review its commits one by one ([docs/operations/upstream-sync.md](docs/operations/upstream-sync.md)).
- Keep Onicode features in their own files and change t3code's files as little as possible.
- Check with `vp run check:changed`, or `vp run check <paths>` and `vp test run <files>` while iterating. Plain `vp lint` and `vp check` fail on `effecttsgo`. Run the repo-wide `vp run -r test` only when asked.
- Install with `vp i`, but wait while `.onicode/setup-running` names a live PID.
