// Routes Linux jobs to GCE Spot or ubuntu-26.04, and --mac / --ios jobs to onicode-mac or
// xcode-27 (macOS 27 + newest Xcode 27.x / iOS 27.1+ Duo SDK). Checks real GCE VM state and wakes stopped VMs first.
// Usage: node route-runners.cjs <job>... [--mac <job>...] [--ios <job>...] -> writes `runners` JSON output.
const fs = require("node:fs");

const GCE = ["self-hosted", "gce-linux"];
const HOSTED = "ubuntu-26.04";
const MAC = ["self-hosted", "macOS", "ARM64", "onicode-mac"];
const MAC_HOSTED = "xcode-27";
const IOS_HOSTED = "xcode-27";
// The MacBook's agent writes the MAC_RUNNER_HEARTBEAT variable every minute while it can take jobs.
const MAC_HEARTBEAT_SECONDS = 180;
const RUNNERS_PER_GCE_VM = 3;
// Cold GCE c3d-highcpu-16 Spot VMs take ~65-80s to boot systemd + Docker + register all 3 runners;
// waiting past 60s avoids stranding freshly woken VMs and falling back to 500s hosted server shards.
const GCE_WAKE_WAIT_MS = 105_000;
const GCE_POLL_INTERVAL_MS = 5_000;
const GCE_BOOTING_GRACE_MS = 90_000;

function gceShardRunsOn(shard) {
  return [...GCE, `gce-shard-${shard}`];
}

function shardOfJob(job) {
  const match = /^test_server-(\d+)$/.exec(job);
  return match ? Number(match[1]) : null;
}

/**
 * Assigns GCE runners to `jobs` with shard affinity (`gce-shard-N`) when available so each server
 * shard hits its own warm local task/vitest cache; falls back to any idle GCE runner, then hosted.
 */
function plan({ jobs, idle, idleShards = [], override }) {
  if (override === "hosted") {
    return Object.fromEntries(jobs.map((job) => [job, HOSTED]));
  }
  if (override === "gce") {
    return Object.fromEntries(
      jobs.map((job) => {
        const shard = shardOfJob(job);
        return [job, shard !== null ? gceShardRunsOn(shard) : GCE];
      }),
    );
  }
  const availableShards = new Set(idleShards);
  let remaining = idle;
  const assigned = new Map();

  // Pass 1: exact shard affinity for maximum cache hits.
  for (const job of jobs) {
    if (remaining <= 0) break;
    const shard = shardOfJob(job);
    if (shard !== null && availableShards.has(shard)) {
      assigned.set(job, gceShardRunsOn(shard));
      availableShards.delete(shard);
      remaining -= 1;
    }
  }
  // Pass 2: any remaining idle GCE runners, then hosted fallback.
  for (const job of jobs) {
    if (assigned.has(job)) continue;
    if (remaining > 0) {
      assigned.set(job, GCE);
      remaining -= 1;
    } else {
      assigned.set(job, HOSTED);
    }
  }
  return Object.fromEntries(jobs.map((job) => [job, assigned.get(job)]));
}

/** GCE runners execute only code a maintainer pushed; their job-started hook refuses anything else too. */
function overrideFor({ repository, eventName, event, paused = false }) {
  if (repository !== "aislopware/onicode") return "hosted";
  if (paused) return "hosted";
  if (eventName === "pull_request") {
    if (event.pull_request?.head?.repo?.full_name !== repository) return "hosted";
    const labels = (event.pull_request.labels ?? []).map((label) => label.name);
    if (labels.includes("ci:hosted")) return "hosted";
    if (labels.includes("ci:gce") || labels.includes("ci:office")) return "gce";
  } else if (!["push", "workflow_dispatch", "schedule", "merge_group"].includes(eventName)) {
    return "hosted";
  }
  return undefined;
}

/**
 * The MacBook takes only main's own runs (its runner group admits nothing else) and only while
 * its agent's heartbeat is fresh; a job sent to it waits for it, so a stale one goes hosted.
 */
function macRunsOn({ repository, ref, eventName, heartbeat, now, hosted = MAC_HOSTED }) {
  const ours =
    repository === "aislopware/onicode" &&
    ref === "refs/heads/main" &&
    ["workflow_dispatch", "schedule"].includes(eventName);
  const beat = Number(heartbeat);
  const alive = Number.isFinite(beat) && beat > 0 && now - beat <= MAC_HEARTBEAT_SECONDS;
  return ours && alive ? MAC : hosted;
}

function parseJobArgs(args) {
  const jobs = [];
  const macJobs = [];
  const iosJobs = [];
  let bucket = jobs;
  for (const arg of args) {
    if (arg === "--mac") {
      bucket = macJobs;
    } else if (arg === "--ios") {
      bucket = iosJobs;
    } else {
      bucket.push(arg);
    }
  }
  return { jobs, macJobs, iosJobs };
}

/** Parses `project/zone/instance,...` from GCE_RUNNER_VMS. */
function parseRunnerVms(raw) {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const parts = entry.split("/");
      if (parts.length !== 3 || parts.some((part) => !part)) return null;
      return { project: parts[0], zone: parts[1], instance: parts[2] };
    })
    .filter(Boolean);
}

/** Returns idle `gce-linux` count and shard numbers, or `null` when runner status cannot be read. */
async function idleGceRunners(token, fetchImpl = fetch) {
  // GITHUB_TOKEN cannot list an organization's runners; this read-only token can.
  if (!token) {
    console.log("::notice::OFFICE_RUNNERS_TOKEN is not set, so every job runs on a hosted runner.");
    return null;
  }
  try {
    const response = await fetchImpl(
      "https://api.github.com/orgs/aislopware/actions/runners?per_page=100",
      {
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { runners } = await response.json();
    const idleRunners = runners.filter(
      (runner) =>
        runner.status === "online" &&
        !runner.busy &&
        runner.labels.some((label) => label.name === "gce-linux"),
    );
    const idleShards = [];
    for (const runner of idleRunners) {
      for (const label of runner.labels) {
        const match = /^gce-shard-(\d+)$/.exec(label.name);
        if (match) idleShards.push(Number(match[1]));
      }
    }
    return { total: idleRunners.length, idleShards };
  } catch (error) {
    console.log(`::warning::Could not read GCE runners (${error.message}); using hosted runners.`);
    return null;
  }
}

async function getGcpAccessToken({ wifProvider, wifSa, oidcUrl, oidcToken }, fetchImpl = fetch) {
  const audience = `//iam.googleapis.com/${wifProvider}`;
  const oidcRes = await fetchImpl(
    `${oidcUrl}&audience=${encodeURIComponent(`https:${audience}`)}`,
    {
      headers: { authorization: `Bearer ${oidcToken}` },
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!oidcRes.ok) throw new Error(`GitHub OIDC HTTP ${oidcRes.status}`);
  const { value: subjectToken } = await oidcRes.json();

  const stsRes = await fetchImpl("https://sts.googleapis.com/v1/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      audience,
      scope: "https://www.googleapis.com/auth/cloud-platform",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      subject_token: subjectToken,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!stsRes.ok) throw new Error(`GCP STS HTTP ${stsRes.status}`);
  const { access_token: federatedToken } = await stsRes.json();

  const saRes = await fetchImpl(
    `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(wifSa)}:generateAccessToken`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${federatedToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ scope: ["https://www.googleapis.com/auth/compute"] }),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!saRes.ok) throw new Error(`GCP IAMCredentials HTTP ${saRes.status}`);
  const { accessToken } = await saRes.json();
  return accessToken;
}

function shardsForVmIndex(index) {
  const start = index * RUNNERS_PER_GCE_VM + 1;
  return Array.from({ length: RUNNERS_PER_GCE_VM }, (_, offset) => start + offset);
}

/**
 * Checks real GCE VM states and wakes stopped VMs as needed. GitHub keeps reporting recently
 * stopped/preempted runners as `online` for several minutes, so GCE state is the source of truth.
 */
async function syncAndWakeGceVms(
  {
    vms,
    neededJobs,
    githubIdle,
    githubIdleShards = [],
    wifProvider,
    wifSa,
    oidcUrl,
    oidcToken,
    nowMs = Date.now(),
  },
  fetchImpl = fetch,
) {
  if (vms.length === 0 || neededJobs <= 0 || !wifProvider || !wifSa || !oidcUrl || !oidcToken) {
    return {
      checked: false,
      readyVms: 0,
      started: 0,
      staging: 0,
      effectiveIdle: githubIdle,
      effectiveShards: githubIdleShards,
      allowedShards: new Set(githubIdleShards),
    };
  }
  try {
    const token = await getGcpAccessToken({ wifProvider, wifSa, oidcUrl, oidcToken }, fetchImpl);
    const headers = { authorization: `Bearer ${token}` };
    const statuses = await Promise.all(
      vms.map(async (vm, index) => {
        const base = `https://compute.googleapis.com/compute/v1/projects/${vm.project}/zones/${vm.zone}/instances/${vm.instance}`;
        const res = await fetchImpl(base, { headers, signal: AbortSignal.timeout(10_000) });
        if (!res.ok) return { vm, index, status: "UNKNOWN", lastStartMs: 0 };
        const data = await res.json();
        const lastStartMs = data.lastStartTimestamp ? Date.parse(data.lastStartTimestamp) : 0;
        return { vm, index, base, status: data.status, lastStartMs };
      }),
    );

    let readyVms = 0;
    let staging = 0;
    const stopped = [];
    const readyShards = new Set();
    const allowedShards = new Set();
    for (const item of statuses) {
      const vmShards = shardsForVmIndex(item.index);
      const recentlyBooted =
        item.status === "RUNNING" &&
        Number.isFinite(item.lastStartMs) &&
        nowMs - item.lastStartMs < GCE_BOOTING_GRACE_MS;
      if (item.status === "PROVISIONING" || item.status === "STAGING" || recentlyBooted) {
        staging += 1;
        for (const s of vmShards) allowedShards.add(s);
      } else if (item.status === "RUNNING") {
        readyVms += 1;
        for (const s of vmShards) {
          readyShards.add(s);
          allowedShards.add(s);
        }
      } else if (item.status === "TERMINATED" || item.status === "STOPPED") {
        stopped.push(item);
      }
    }

    // Clamp stale GitHub `online` counts against VMs that are actually running right now.
    const effectiveShards = githubIdleShards.filter((s) => readyShards.has(s));
    const effectiveIdle = Math.min(githubIdle, readyVms * RUNNERS_PER_GCE_VM);
    const shortfall = Math.max(0, neededJobs - effectiveIdle);
    const vmsToStart = Math.max(0, Math.ceil(shortfall / RUNNERS_PER_GCE_VM) - staging);
    const toStart = stopped.slice(0, vmsToStart);

    let started = 0;
    await Promise.all(
      toStart.map(async (item) => {
        const res = await fetchImpl(`${item.base}/start`, {
          method: "POST",
          headers,
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) {
          started += 1;
          for (const s of shardsForVmIndex(item.index)) allowedShards.add(s);
          console.log(`Started GCE runner VM ${item.vm.instance} (${item.vm.zone})`);
        } else {
          console.log(
            `::warning::Could not start GCE runner VM ${item.vm.instance} (HTTP ${res.status}); continuing with hosted fallback.`,
          );
        }
      }),
    );
    return {
      checked: true,
      readyVms,
      started,
      staging,
      effectiveIdle,
      effectiveShards,
      allowedShards,
    };
  } catch (error) {
    console.log(
      `::warning::Could not query/wake GCE runner VMs (${error.message}); using hosted fallback.`,
    );
    return {
      checked: false,
      readyVms: 0,
      started: 0,
      staging: 0,
      effectiveIdle: 0,
      effectiveShards: [],
      allowedShards: new Set(),
    };
  }
}

async function waitForGceRunners({
  token,
  initialIdle,
  initialShards = [],
  targetIdle,
  minWaitMs = 0,
  waitMs = GCE_WAKE_WAIT_MS,
  pollMs = GCE_POLL_INTERVAL_MS,
  fetchImpl = fetch,
}) {
  let idle = initialIdle;
  let idleShards = initialShards;
  const start = Date.now();
  const deadline = start + waitMs;
  while ((idle < targetIdle || Date.now() - start < minWaitMs) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    const current = await idleGceRunners(token, fetchImpl);
    if (current !== null) {
      idle = current.total;
      idleShards = current.idleShards;
    }
  }
  return { total: idle, idleShards };
}

async function main(args) {
  const { jobs, macJobs, iosJobs } = parseJobArgs(args);
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const override = overrideFor({
    repository: process.env.GITHUB_REPOSITORY,
    eventName: process.env.GITHUB_EVENT_NAME,
    event,
    paused: process.env.GCE_RUNNERS_PAUSED === "true",
  });

  let idle = 0;
  let idleShards = [];
  let wokeVms = 0;
  if (jobs.length > 0 && override !== "hosted") {
    const token = process.env.OFFICE_RUNNERS_TOKEN;
    const github = await idleGceRunners(token);
    const vms = parseRunnerVms(process.env.GCE_RUNNER_VMS);
    if (github !== null) {
      const gce = await syncAndWakeGceVms({
        vms,
        neededJobs: jobs.length,
        githubIdle: github.total,
        githubIdleShards: github.idleShards,
        wifProvider: process.env.GCE_WIF_PROVIDER,
        wifSa: process.env.GCE_WIF_SA,
        oidcUrl: process.env.ACTIONS_ID_TOKEN_REQUEST_URL,
        oidcToken: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
      });
      wokeVms = gce.started;
      idle = gce.effectiveIdle;
      idleShards = gce.effectiveShards;
      if (gce.started > 0 || gce.staging > 0) {
        const capacity = (gce.readyVms + gce.started + gce.staging) * RUNNERS_PER_GCE_VM;
        const targetIdle = Math.min(jobs.length, capacity);
        // If GitHub showed stale `online` runners from a recently stopped VM, wait at least 30s
        // for the freshly started VM to boot before trusting the GitHub runner count.
        const staleGhosts = github.total > gce.effectiveIdle;
        const polled = await waitForGceRunners({
          token,
          initialIdle: staleGhosts ? 0 : idle,
          initialShards: staleGhosts ? [] : idleShards,
          targetIdle,
          minWaitMs: staleGhosts && gce.started > 0 ? 30_000 : 0,
        });
        idle = Math.min(polled.total, capacity);
        idleShards = polled.idleShards.filter((s) => gce.allowedShards.has(s));
      }
    } else if (override === "gce") {
      const gce = await syncAndWakeGceVms({
        vms,
        neededJobs: jobs.length,
        githubIdle: 0,
        wifProvider: process.env.GCE_WIF_PROVIDER,
        wifSa: process.env.GCE_WIF_SA,
        oidcUrl: process.env.ACTIONS_ID_TOKEN_REQUEST_URL,
        oidcToken: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
      });
      wokeVms = gce.started;
    }
  }

  const now = Math.floor(Date.now() / 1000);
  const mac = macRunsOn({
    repository: process.env.GITHUB_REPOSITORY,
    ref: process.env.GITHUB_REF,
    eventName: process.env.GITHUB_EVENT_NAME,
    heartbeat: process.env.MAC_RUNNER_HEARTBEAT,
    now,
    hosted: MAC_HOSTED,
  });
  const ios = macRunsOn({
    repository: process.env.GITHUB_REPOSITORY,
    ref: process.env.GITHUB_REF,
    eventName: process.env.GITHUB_EVENT_NAME,
    heartbeat: process.env.MAC_RUNNER_HEARTBEAT,
    now,
    hosted: IOS_HOSTED,
  });
  const runners = {
    ...plan({ jobs, idle, idleShards, override }),
    ...Object.fromEntries(macJobs.map((job) => [job, mac])),
    ...Object.fromEntries(iosJobs.map((job) => [job, ios])),
  };
  const all = [...jobs, ...macJobs, ...iosJobs];
  const hasAppleJobs = macJobs.length > 0 || iosJobs.length > 0;
  const summary = [
    ...(jobs.length > 0
      ? [
          `GCE idle runners: ${override === "hosted" ? "not asked (hosted)" : idle}${wokeVms > 0 ? ` (woke ${wokeVms} VM${wokeVms > 1 ? "s" : ""})` : ""}`,
        ]
      : []),
    ...(hasAppleJobs ? [`MacBook: ${mac === MAC ? "taking jobs" : "not reporting in"}`] : []),
    ...all.map((job) => `- ${job}: ${[runners[job]].flat().join(", ")}`),
  ].join("\n");
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY)
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `runners=${JSON.stringify(runners)}\n`);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = {
  plan,
  overrideFor,
  macRunsOn,
  parseJobArgs,
  parseRunnerVms,
  idleGceRunners,
  syncAndWakeGceVms,
  waitForGceRunners,
  GCE,
  HOSTED,
  MAC,
  MAC_HOSTED,
  IOS_HOSTED,
};
