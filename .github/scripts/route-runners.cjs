// Picks each job's runner: office-1's idle self-hosted runners first, in the order given (the
// longest jobs, which gain most from a warm runner), and hosted runners for the rest. GitHub queues
// a job for its label and never moves it to another, so this looks before the jobs are created.
// Usage: node route-runners.cjs <job key>...   Writes `runners`, a JSON object of runs-on values.
const fs = require("node:fs");

const OFFICE = ["self-hosted", "office-linux"];
const HOSTED = "ubuntu-26.04";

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

async function main(jobs) {
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const override = overrideFor({
    repository: process.env.GITHUB_REPOSITORY,
    eventName: process.env.GITHUB_EVENT_NAME,
    event,
  });
  const idle = override ? 0 : await idleOfficeRunners(process.env.OFFICE_RUNNERS_TOKEN);
  const runners = plan({ jobs, idle, override });
  const summary = [
    `Office-1 idle runners: ${override ? `not asked (${override})` : idle}`,
    ...jobs.map((job) => `- ${job}: ${[runners[job]].flat().join(", ")}`),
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

module.exports = { plan, overrideFor, OFFICE, HOSTED };
