---
name: mobile-profiling
description: Headless native and React Native mobile profiling, memory leak dissection, FPS/hitch telemetry, crash symbolication, and network/condition testing across physical iOS, vphone, iOS Simulators, and Android (Device Farm and local). Use when diagnosing mobile jank, drops, hangs, memory leaks, OOM/Jetsam, startup latency, crashes, or network behavior.
---

# Mobile Profiling & Diagnostics

All workflows below are headless, scriptable, and emit raw structured data (JSON, NDJSON, SQL tables, XML/XPath, HAR, symbolicated stacks, `.memgraph`, `.hprof`, `.perfetto-trace`, `.trace`).

## Weapon Matrix

| Symptom                        | Physical iOS (Farm)                                                                | vphone (Farm)                                                                              | iOS Simulator                                                    | Android (Real / Emu)                                            |
| ------------------------------ | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- | --------------------------------------------------------------- |
| Live FPS / GPU                 | `device.iosDiag({ op: "fps" \| "graphics" })` or `farm ios fps`                    | `device.iosDiag({ op: "fps" \| "graphics" })` (real 53–60 FPS)                             | `device.command.perf({ area: "frames" })`                        | `device.command.perf({ area: "frames" })` (`gfxinfo`)           |
| Frame timelines & hitches      | `perf trace --kind xctrace --template "Animation Hitches"`                         | Same + export `display-surface-queue`, `metal-command-buffer-completed`, `potential-hangs` | Same                                                             | `perf trace --kind perfetto` -> `trace_processor` SQL           |
| Native CPU callstacks          | `perf cpu profile --kind xctrace --template "Time Profiler"`                       | Same                                                                                       | Same                                                             | `perf cpu profile --kind simpleperf`                            |
| Native memory / leaks          | `device.iosDiag({ op: "memgraph", bundle_id }, { out })` -> `vmmap`/`heap`/`leaks` | Same (`devicectl`/`dvt`)                                                                   | `perf memory snapshot --kind memgraph` -> `vmmap`/`heap`/`leaks` | `perf memory snapshot --kind android-hprof` -> `shark-cli`      |
| Process CPU/RAM/disk/power     | `device.iosDiag({ op: "sysmon" })` / `vm_regions`                                  | Same                                                                                       | `perf memory sample`                                             | `farm adb -- shell dumpsys meminfo <pkg>`                       |
| Startup / dynamic loader       | `device.iosDiag({ op: "dyld_metrics", bundle_id })` + `xctrace "App Launch"`       | Same                                                                                       | `xctrace "App Launch"`                                           | `perfetto` + `INCLUDE PERFETTO MODULE android.startup.startups` |
| Crash reports & symbolication  | `iosDiag crash_list` -> `crash_pull` -> `device.command.debugSymbols`              | Same                                                                                       | `~/Library/Logs/DiagnosticReports` -> `debugSymbols`             | `farm adb -- shell dumpsys dropbox --print` / `logcat -b crash` |
| App sandbox DB/plist/MMKV      | `iosDiag container_list` -> `container_pull` -> `sqlite3`/`plutil`                 | Same                                                                                       | `simctl get_app_container`                                       | `farm adb -- shell run-as <pkg> ...`                            |
| HTTPS traffic (zero-MITM)      | `perf trace --kind xctrace --template Network` -> `xctrace export --har`           | Same                                                                                       | `device.command.network()`                                       | `device.command.network()` or `mitmdump`                        |
| Network / Thermal / OOM stress | `iosDiag condition_list\|set\|clear`, `memory_warning`                             | Same                                                                                       | `simctl` / `settings`                                            | `farm adb -- shell am send-trim-memory`                         |
| React renders & Hermes heap    | `agent-device react-devtools` + `agent-device cdp` + `device.command.metroReload`  | Same                                                                                       | Same                                                             | Same (`farm adb -- reverse tcp:8081 tcp:8081`)                  |

## Concurrent Telemetry + Interaction (Code Mode)

Read-only `device.iosDiag` ops (`fps`, `graphics`, `sysmon`, `processes`, `memgraph`, `dyld_metrics`, `vm_regions`, `crash_list`, `container_list`, `condition_list`) do **not** lock the UI gesture lane. Capture telemetry during an interaction in one script:

```ts
const [fps, gpu] = await Promise.all([
  device.iosDiag({ op: "fps", duration_secs: 6 }),
  device.iosDiag({ op: "graphics", duration_secs: 6 }),
  device.command.scroll({ direction: "down", pixels: 1800, durationMs: 400 }),
]);
// fps.data -> [{ fps: 59, timestamp: "..." }, ...]
// gpu.data -> [{ "Device Utilization %": ..., "CoreAnimationFramesPerSecond": ... }, ...]
```

Mutating `iosDiag` ops (`condition_set`, `condition_clear`, `memory_warning`) hold the device lane and invalidate cached screen snapshots. Induced conditions auto-clear when the lease ends; still call `condition_clear` immediately after the test step.

## iOS: `xctrace` Extraction & vphone Rules

1. **Tarball check:** Remote `agent-device` downloads `.trace` bundles as gzipped tarballs even when named `foo.trace`. Always inspect and unpack before `xctrace export`:
   ```bash
   if file -b ./out.trace | grep -qi gzip; then
     mkdir -p ./out-unpacked && tar -xzf ./out.trace -C ./out-unpacked
     TRACE=$(find ./out-unpacked -maxdepth 2 -name '*.trace' -type d | head -n1)
   else
     TRACE=./out.trace
   fi
   xcrun xctrace export --input "$TRACE" --toc
   ```
2. **vphone `Animation Hitches`:** `hitches-frame-lifetimes` has 0 rows on vphone because the paravirt display lacks hardware IOMFB VSync kdebug. Measure FPS with `device.iosDiag({ op: "fps" })`, and extract frame/hang tables from the unpacked `.trace`:
   ```bash
   xcrun xctrace export --input "$TRACE" --xpath '/trace-toc/run[@number="1"]/data/table[@schema="display-surface-queue"]'
   xcrun xctrace export --input "$TRACE" --xpath '/trace-toc/run[@number="1"]/data/table[@schema="metal-command-buffer-completed"]'
   xcrun xctrace export --input "$TRACE" --xpath '/trace-toc/run[@number="1"]/data/table[@schema="potential-hangs"]'
   ```
3. **Zero-MITM HTTPS HAR export:** Record with `template: "Network"` (mac-studio's xcrun shim injects `--no-prompt` automatically). `--output` for `--har` **must be a directory**, never a file path:
   ```bash
   mkdir -p ./har-out
   xcrun xctrace export --input "$TRACE" --har --output ./har-out
   ```

## iOS: Real-Device Memory Graphs & Crash Symbolication

`agent-device perf memory snapshot --kind memgraph` supports iOS Simulators only. On physical iPhones and vphone, pull `.memgraph` through `iosDiag` and dissect locally with Apple's native tools:

```ts
await device.iosDiag({ op: "memgraph", bundle_id: "com.example.app" }, { out: "./app.memgraph" });
```

```bash
vmmap --summary ./app.memgraph
heap --sortBySize ./app.memgraph | head -n 60
leaks ./app.memgraph
```

Crash reports + symbolication:

```ts
const crashes = await device.iosDiag({ op: "crash_list" });
await device.iosDiag({ op: "crash_pull", path: "MyApp-2026-12-15.ips" }, { out: "./crash.ips" });
const sym = await device.command.debugSymbols({
  artifact: "./crash.ips",
  searchPath: "./build/dSYMs",
  out: "./crash-sym.ips",
});
```

## Android: PerfettoSQL (`trace_processor`) & Heap Leaks (`shark-cli`)

Capture on device via `device.command.perf`, then analyze locally on Apple Silicon (`mac-mini` has `~/.local/bin/trace_processor` and `shark-cli` in PATH; never run x86_64 `trace_processor` on non-AVX2 hosts):

```ts
await device.command.perf({ area: "trace", action: "start", kind: "perfetto" });
await device.command.scroll({ direction: "down", pixels: 1800 });
await device.command.perf({
  area: "trace",
  action: "stop",
  kind: "perfetto",
  out: "./app.perfetto-trace",
});
```

```bash
# Frame jank & dropped frames (PerfettoSQL)
trace_processor -Q "
  SELECT jank_type, COUNT(*) AS frames,
         ROUND(AVG(dur)/1e6, 2) AS avg_ms, ROUND(MAX(dur)/1e6, 2) AS max_ms
  FROM actual_frame_timeline_slice
  GROUP BY jank_type ORDER BY frames DESC;
" ./app.perfetto-trace

# Worst main-thread blockers (>16ms)
trace_processor -Q "
  SELECT s.name, COUNT(*) AS n,
         ROUND(MAX(s.dur)/1e6, 2) AS max_ms, ROUND(SUM(s.dur)/1e6, 2) AS sum_ms
  FROM slice s
  JOIN thread_track tt ON s.track_id = tt.id
  JOIN thread t USING (utid)
  WHERE t.is_main_thread = 1 AND s.dur > 16000000
  GROUP BY s.name ORDER BY max_ms DESC LIMIT 25;
" ./app.perfetto-trace

# Cold/warm startup breakdown
trace_processor -Q "
  INCLUDE PERFETTO MODULE android.startup.startups;
  SELECT package, startup_type, ROUND(dur/1e6, 1) AS dur_ms FROM android_startups;
" ./app.perfetto-trace
```

Android Java/Kotlin heap leak detection:

```ts
await device.command.perf({
  area: "memory",
  action: "snapshot",
  kind: "android-hprof",
  out: "./app.hprof",
});
```

```bash
shark-cli -h ./app.hprof analyze            # add -m ./mapping.txt for R8-obfuscated release builds
```

## React Native & Hermes (React DevTools + CDP)

`react-devtools` and `cdp` connect directly from the host running Metro (`/json/list`), so they work identically against local simulators/emulators and Device Farm leases (for Android Farm leases, forward Metro first with `farm adb -- reverse tcp:8081 tcp:8081`):

```bash
# React fiber tree, component renders, commit flamegraph
agent-device react-devtools profile start --json
# ... drive interaction ...
agent-device react-devtools profile stop --json
agent-device react-devtools profile report --json
agent-device react-devtools errors --json

# Hermes JS heap leak triplet (baseline -> action -> GC -> diff -> retainers)
agent-device cdp memory snapshot leak-triplet --json
agent-device cdp memory allocation start --json
# ... drive interaction ...
agent-device cdp memory allocation hotspots --json
agent-device cdp runtime eval "globalThis.__DEV__" --json
```

Reload JS bundle cleanly mid-session via `await device.command.metroReload()`.

## Farm CLI Equivalent (`farm ios`)

When scripting outside Code Mode against a leased Farm iOS device (`FARM_LEASE` or active lease):

```bash
farm ios fps -d 5
farm ios graphics -d 5
farm ios sysmon
farm ios processes
farm ios crashes ls
farm ios crashes pull <rel-path> -o ./crash.ips
farm ios container ls <bundle-id> [--subdir Library/Preferences]
farm ios container pull <bundle-id> <rel-path> -o ./out.db
farm ios memgraph -b <bundle-id> -o ./app.memgraph
farm ios dyld-metrics -b <bundle-id>
farm ios vm-regions -b <bundle-id>
farm ios memory-warning -b <bundle-id>
farm ios condition ls
farm ios condition set SlowNetworkVeryBadNetwork
farm ios condition clear
```
