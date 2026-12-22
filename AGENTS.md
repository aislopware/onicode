# Onicode

Onicode is an open-source desktop (`apps/desktop` + `apps/web` renderer) and mobile (`apps/mobile`) GUI backed by a Node WebSocket server (`apps/server`), shared wire schemas (`packages/contracts`), and shared client runtime (`packages/client-runtime`). There is no web app. Sync t3code with `node scripts/upstream-sync.ts --pr`, never `git merge upstream/main`; do not review its commits one by one (`docs/operations/upstream-sync.md`). Keep Onicode features in their own files and change t3code's files as little as possible.

## Safety

- Never kill processes by pattern (`pkill -f`, `pgrep | kill`, or path-matched PIDs); stop only PIDs you spawned. Never detach dev servers/builds with `nohup`/`setsid`/`tmux`/`systemd-run`.
- Never write to live `~/.onicode/userdata` (copy read-only via `vp run migrate-dev-db`).
- Never edit or import from `.repos/`.

## Commands

- Install: `vp i` (wait if `.onicode/setup-running` names a live PID).
- Verify changed files: `vp run check:changed` (do not run repo-wide `vp run -r test` unless asked).
- Iterate: `vp test run <files>`, `vp run check <paths>` (format, lint, type errors, and Effect rules; plain `vp lint`/`vp check` fail on `effecttsgo`).
- Dev server: `vp run dev:desktop` (desktop + server) or `vp run dev:server`.
