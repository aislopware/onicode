# Syncing from t3code

Onicode is a fork of [t3code](https://github.com/pingdotgg/t3code), kept as the `upstream` remote. We take everything t3code ships, in one merge, and do not review its commits one by one.

```sh
git switch main && git pull
node scripts/upstream-sync.ts --pr
```

This merges everything new in t3code, commits it on a `sync/t3code-<sha>` branch, opens the pull request, and merges it when CI is green. Leave out `--pr` to stop after the local commit. Pass a t3code commit to sync only up to it.

When both sides changed the same lines, the script lists the files and stops. Fix them, `git add` them, and run `node scripts/upstream-sync.ts --continue --pr`. Git remembers each fix and applies it when the same conflict returns. Sync often: the fewer commits in a sync, the fewer conflicts.

## What the script does

A plain `git merge upstream/main` conflicts everywhere because Onicode renamed the code (`@t3tools` → `@onicode`, `T3CODE_` → `ONICODE_`, `t3` paths → `oni`). So the script renames the t3code files that changed since the last sync, before and after the change, and lets git merge that difference into Onicode. `scripts/upstream-sync.json` holds the t3code commit of the last sync.

- Files in folders Onicode removed (the relay, the marketing site, `apps/mobile-nitro`) are left out. Changed files Onicode lacks elsewhere are left out and listed.
- New database migrations get the next free Onicode number. Installed databases skip any number below their highest, so never reuse t3code's.
- `package.json` files merge by key: t3code's versions win, dependencies Onicode dropped stay dropped, and Onicode keeps its own version.
- Documents merge as usual, and keep Onicode's wording where both sides changed the same lines.
- The lockfile, translations and the bundled HTML renderer are regenerated.

It prints added lines that still name T3. Look at those before you merge.

## Tests

t3code already tested its code, so CI on a sync runs lint, type checks, the build, and only the tests Onicode added or changed. The script writes that list to `scripts/onicode-tests.txt`. The nightly run on `main` still runs every test. Do not run the suites or the scenarios locally for a sync.

## Staying close to t3code

Every line that differs from t3code can conflict in a later sync. Put Onicode features in their own files, touch t3code's files as little as possible, and do not rewrite or optimize code t3code owns.
