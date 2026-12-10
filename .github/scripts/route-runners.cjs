// Routes Linux jobs to idle GCE Spot runners (waking stopped VMs via WIF) or hosted ubuntu-26.04,
// and --mac jobs to the MacBook while its heartbeat is fresh or hosted macos-26. GitHub never moves
// a queued job to another label, so this checks and wakes first.
// Usage: node route-runners.cjs <job>... [--mac <job>...] -> writes `runners` JSON output.
const fs = require("node:fs");

const GCE = ["self-hosted", "gce-linux"];
const HOSTED = "ubuntu-26.04";
const MAC = ["self-hosted", "macOS", "ARM64", "onicode-mac"];
const MAC_HOSTED = "macos-26";
// The MacBook's agent writes the MAC_RUNNER_HEARTBEAT variable every minute while it can take jobs.
const MAC_HEARTBEAT_SECONDS = 180;
const RUNNERS_PER_GCE_VM = 3;
const GCE_WAKE_WAIT_MS = 60_000;
const GCE_POLL_INTERVAL_MS = 5_000;
const GCE_BOOTING_GRACE_MS = 90_000;

/** GCE runners for the first `idle` jobs; `override` ("gce" or "hosted") routes them all. */
function plan({ jobs, idle, override }) {
  return Object.fromEntries(
    jobs.map((job, index) => {
      const selfHosted = override === "gce" || (override !== "hosted" && index < idle);
      return [job, selfHosted ? GCE : HOSTED];
    }),
  );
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
function macRunsOn({ repository, ref, eventName, heartbeat, now }) {
  const ours =
    repository === "aislopware/onicode" &&
    ref === "refs/heads/main" &&
    ["workflow_dispatch", "schedule"].includes(eventName);
  const beat = Number(heartbeat);
  const alive = Number.isFinite(beat) && beat > 0 && now - beat <= MAC_HEARTBEAT_SECONDS;
  return ours && alive ? MAC : MAC_HOSTED;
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

/** Returns idle `gce-linux` runner count, or `null` when GitHub runner status cannot be read. */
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
    return runners.filter(
      (runner) =>
        runner.status === "online" &&
        !runner.busy &&
        runner.labels.some((label) => label.name === "gce-linux"),
    ).length;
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

async function wakeGceVms(
  { vms, vmsToStart, wifProvider, wifSa, oidcUrl, oidcToken, nowMs = Date.now() },
  fetchImpl = fetch,
) {
  if (vms.length === 0 || vmsToStart <= 0 || !wifProvider || !wifSa || !oidcUrl || !oidcToken) {
    return { started: 0, staging: 0 };
  }
  try {
    const token = await getGcpAccessToken({ wifProvider, wifSa, oidcUrl, oidcToken }, fetchImpl);
    const headers = { authorization: `Bearer ${token}` };
    const statuses = await Promise.all(
      vms.map(async (vm) => {
        const base = `https://compute.googleapis.com/compute/v1/projects/${vm.project}/zones/${vm.zone}/instances/${vm.instance}`;
        const res = await fetchImpl(base, { headers, signal: AbortSignal.timeout(10_000) });
        if (!res.ok) return { vm, status: "UNKNOWN", lastStartMs: 0 };
        const data = await res.json();
        const lastStartMs = data.lastStartTimestamp ? Date.parse(data.lastStartTimestamp) : 0;
        return { vm, base, status: data.status, lastStartMs };
      }),
    );

    let staging = 0;
    const stopped = [];
    for (const item of statuses) {
      const recentlyBooted =
        item.status === "RUNNING" &&
        Number.isFinite(item.lastStartMs) &&
        nowMs - item.lastStartMs < GCE_BOOTING_GRACE_MS;
      if (item.status === "PROVISIONING" || item.status === "STAGING" || recentlyBooted) {
        staging += 1;
      } else if (item.status === "TERMINATED" || item.status === "STOPPED") {
        stopped.push(item);
      }
    }

    const toStart = stopped.slice(0, Math.max(0, vmsToStart - staging));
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
          console.log(`Started GCE runner VM ${item.vm.instance} (${item.vm.zone})`);
        } else {
          console.log(
            `::warning::Could not start GCE runner VM ${item.vm.instance} (HTTP ${res.status}); continuing with hosted fallback.`,
          );
        }
      }),
    );
    return { started, staging };
  } catch (error) {
    console.log(
      `::warning::Could not wake GCE runner VMs (${error.message}); using hosted fallback.`,
    );
    return { started: 0, staging: 0 };
  }
}

async function waitForGceRunners({
  token,
  initialIdle,
  targetIdle,
  waitMs = GCE_WAKE_WAIT_MS,
  pollMs = GCE_POLL_INTERVAL_MS,
  fetchImpl = fetch,
}) {
  let idle = initialIdle;
  const deadline = Date.now() + waitMs;
  while (idle < targetIdle && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    const current = await idleGceRunners(token, fetchImpl);
    if (current !== null) idle = current;
  }
  return idle;
}

async function main(args) {
  const split = args.indexOf("--mac");
  const jobs = split === -1 ? args : args.slice(0, split);
  const macJobs = split === -1 ? [] : args.slice(split + 1);
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const override = overrideFor({
    repository: process.env.GITHUB_REPOSITORY,
    eventName: process.env.GITHUB_EVENT_NAME,
    event,
    paused: process.env.GCE_RUNNERS_PAUSED === "true",
  });

  let idle = 0;
  let wokeVms = 0;
  if (jobs.length > 0 && override !== "hosted") {
    const token = process.env.OFFICE_RUNNERS_TOKEN;
    const initial = await idleGceRunners(token);
    if (initial !== null) {
      idle = initial;
      if (idle < jobs.length) {
        const vms = parseRunnerVms(process.env.GCE_RUNNER_VMS);
        const vmsToStart = Math.ceil((jobs.length - idle) / RUNNERS_PER_GCE_VM);
        const { started, staging } = await wakeGceVms({
          vms,
          vmsToStart,
          wifProvider: process.env.GCE_WIF_PROVIDER,
          wifSa: process.env.GCE_WIF_SA,
          oidcUrl: process.env.ACTIONS_ID_TOKEN_REQUEST_URL,
          oidcToken: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
        });
        wokeVms = started;
        if (started > 0 || staging > 0) {
          const targetIdle = Math.min(jobs.length, idle + (started + staging) * RUNNERS_PER_GCE_VM);
          idle = await waitForGceRunners({ token, initialIdle: idle, targetIdle });
        }
      }
    } else if (override === "gce") {
      // Explicit ci:gce label without runner-read token: still wake VMs without polling.
      const vms = parseRunnerVms(process.env.GCE_RUNNER_VMS);
      const { started } = await wakeGceVms({
        vms,
        vmsToStart: Math.ceil(jobs.length / RUNNERS_PER_GCE_VM),
        wifProvider: process.env.GCE_WIF_PROVIDER,
        wifSa: process.env.GCE_WIF_SA,
        oidcUrl: process.env.ACTIONS_ID_TOKEN_REQUEST_URL,
        oidcToken: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
      });
      wokeVms = started;
    }
  }

  const mac = macRunsOn({
    repository: process.env.GITHUB_REPOSITORY,
    ref: process.env.GITHUB_REF,
    eventName: process.env.GITHUB_EVENT_NAME,
    heartbeat: process.env.MAC_RUNNER_HEARTBEAT,
    now: Math.floor(Date.now() / 1000),
  });
  const runners = {
    ...plan({ jobs, idle, override }),
    ...Object.fromEntries(macJobs.map((job) => [job, mac])),
  };
  const all = [...jobs, ...macJobs];
  const summary = [
    ...(jobs.length > 0
      ? [
          `GCE idle runners: ${override === "hosted" ? "not asked (hosted)" : idle}${wokeVms > 0 ? ` (woke ${wokeVms} VM${wokeVms > 1 ? "s" : ""})` : ""}`,
        ]
      : []),
    ...(macJobs.length > 0 ? [`MacBook: ${mac === MAC ? "taking jobs" : "not reporting in"}`] : []),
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
  parseRunnerVms,
  idleGceRunners,
  wakeGceVms,
  waitForGceRunners,
  GCE,
  HOSTED,
  MAC,
  MAC_HOSTED,
};
