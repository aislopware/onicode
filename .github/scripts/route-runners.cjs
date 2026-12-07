// Picks each job's runner: idle office-1 runners for the first jobs, then hosted; jobs after --mac
// go to the MacBook while it reports in, else hosted macOS. GitHub never moves a queued job to
// another label, so this looks first. Usage: node route-runners.cjs <job>... [--mac <job>...]
// Writes `runners`, a JSON object of runs-on values.
const fs = require("node:fs");

const OFFICE = ["self-hosted", "office-linux"];
const HOSTED = "ubuntu-26.04";
const MAC = ["self-hosted", "macOS", "ARM64", "onicode-mac"];
const MAC_HOSTED = "macos-26";
// The MacBook's agent writes the MAC_RUNNER_HEARTBEAT variable every minute while it can take jobs.
const MAC_HEARTBEAT_SECONDS = 180;

/** Office runners for the first `idle` jobs; `override` ("office" or "hosted") routes them all. */
function plan({ jobs, idle, override }) {
  return Object.fromEntries(
    jobs.map((job, index) => {
      const office = override === "office" || (override !== "hosted" && index < idle);
      return [job, office ? OFFICE : HOSTED];
    }),
  );
}

/** Office-1 runs only code a maintainer pushed; its job-started hook refuses anything else too. */
function overrideFor({ repository, eventName, event }) {
  if (repository !== "aislopware/onicode") return "hosted";
  if (eventName === "pull_request") {
    if (event.pull_request?.head?.repo?.full_name !== repository) return "hosted";
    const labels = (event.pull_request.labels ?? []).map((label) => label.name);
    if (labels.includes("ci:hosted")) return "hosted";
    if (labels.includes("ci:office")) return "office";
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

async function idleOfficeRunners(token) {
  // GITHUB_TOKEN cannot list an organization's runners; this read-only token can.
  if (!token) {
    console.log("::notice::OFFICE_RUNNERS_TOKEN is not set, so every job runs on a hosted runner.");
    return 0;
  }
  try {
    const response = await fetch(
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
        runner.labels.some((label) => label.name === "office-linux"),
    ).length;
  } catch (error) {
    console.log(
      `::warning::Could not read office-1's runners (${error.message}); using hosted runners.`,
    );
    return 0;
  }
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
  });
  const idle =
    override || jobs.length === 0 ? 0 : await idleOfficeRunners(process.env.OFFICE_RUNNERS_TOKEN);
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
      ? [`Office-1 idle runners: ${override ? `not asked (${override})` : idle}`]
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

module.exports = { plan, overrideFor, macRunsOn, OFFICE, HOSTED, MAC, MAC_HOSTED };
