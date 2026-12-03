// yarn bot-fix plan
//
// decides what the bot fix workflow does (docs/specs/automated-maintenance.md,
// steps 3, 4 and 6), from the event that started it:
//
// - a bot's pull request in conflict with main (on a push to main, or
//   hourly): `conflict`. the workflow merges main in, resolves yarn.lock and
//   the generated client by itself, and calls claude only for the rest;
// - ci failed on a bot's pull request: `red`, claude finds the cause and
//   fixes it. not when the only failure is the nightly hold (it waits for
//   the nightly), nor after 3 attempts on the same pull request;
// - the nightly failed: `nightly`, claude proposes a fix on `nightly-fix`.
//   not when only the audit failed: the audit exceptions workflow handles it.
//
// claude runs at most 20 times a day per repository; past that, nothing
// that needs it is planned. a plan is a json list on stdout, for the
// workflow's matrix. needs gh with GH_TOKEN (read) and GH_REPO; BOT_LOGIN
// is the app's login.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { notABot } from "./merge-when-green";

export const DAILY_CLAUDE_RUNS = 20;
export const ATTEMPTS_PER_PULL_REQUEST = 3;
/** a comment the workflow leaves on each attempt, counted for the cap */
export const ATTEMPT_MARKER = "<!-- bot-fix attempt -->";
/** the job that calls claude, counted for the daily cap */
export const CLAUDE_JOB = "Fix";
/** the nightly's jobs a failed audit fails; anything else needs a fix */
const AUDIT_ONLY = new Set(["Dependency audit", "report"]);
const NIGHTLY_HOLD = "The nightly is red";

export interface Task {
  kind: "conflict" | "red" | "nightly";
  /** the pull request, for conflict and red */
  number?: number;
  branch: string;
  /** whether claude may be needed: a conflict may resolve without it */
  claude: boolean;
}

export interface BotPullRequest {
  number: number;
  headRef: string;
  headSha: string;
  headRepository: string;
  author: string;
  commitAuthors: string[];
  mergeable: boolean | null;
  attempts: number;
}

/** pull requests to merge main into: a bot's, in conflict. */
export function conflictTasks(
  pulls: BotPullRequest[],
  repository: string,
  botLogin: string,
): Task[] {
  return pulls
    .filter(
      (pr) => pr.mergeable === false && !notABot(pr, repository, botLogin),
    )
    .map((pr) => ({
      kind: "conflict",
      number: pr.number,
      branch: pr.headRef,
      claude: true,
    }));
}

/** why a red pull request gets no fix, if it doesn't. */
export function whyNotFix(input: {
  pr: BotPullRequest | undefined;
  repository: string;
  botLogin: string;
  /** the failed jobs' names and logs */
  failures: { name: string; log: string }[];
}): string | undefined {
  const { pr } = input;
  if (!pr) return "no open pull request for this commit";
  const notBot = notABot(pr, input.repository, input.botLogin);
  if (notBot) return notBot;
  if (input.failures.length === 0) return "nothing failed";
  if (input.failures.every((f) => f.log.includes(NIGHTLY_HOLD)))
    return "held by the red nightly";
  if (pr.attempts >= ATTEMPTS_PER_PULL_REQUEST)
    return `${pr.attempts} attempts already: a person takes over`;
  return undefined;
}

/** whether a failed nightly needs a fix from claude, or only the audit failed. */
export function nightlyNeedsFix(failedJobs: string[]): boolean {
  return failedJobs.some((name) => !AUDIT_ONLY.has(name));
}

/** claude runs left today, from the day's runs of this workflow and their jobs. */
export function budgetLeft(
  jobs: { name: string; conclusion: string | null }[],
): number {
  const used = jobs.filter(
    (job) => job.name.startsWith(CLAUDE_JOB) && job.conclusion !== "skipped",
  ).length;
  return Math.max(0, DAILY_CLAUDE_RUNS - used);
}

/** the tasks that fit in what's left of the day's budget, first come first served. */
export function withinBudget(tasks: Task[], left: number): Task[] {
  return tasks.slice(0, Math.max(0, left));
}

// what follows talks to github; the rules above are what the tests cover.

function gh<T>(path: string): T {
  return JSON.parse(
    execFileSync("gh", ["api", path], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }),
  ) as T;
}

function ghText(path: string): string {
  try {
    return execFileSync("gh", ["api", path], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return "";
  }
}

function all<T>(path: string, key?: string): T[] {
  const items: T[] = [];
  for (let page = 1; ; page++) {
    const separator = path.includes("?") ? "&" : "?";
    const response = gh<T[] | Record<string, T[]>>(
      `${path}${separator}per_page=100&page=${page}`,
    );
    const batch = Array.isArray(response)
      ? response
      : (response[key ?? ""] ?? []);
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

function botPullRequest(repository: string, number: number): BotPullRequest {
  const pr = gh<{
    number: number;
    mergeable: boolean | null;
    user: { login: string } | null;
    head: { ref: string; sha: string; repo: { full_name: string } | null };
  }>(`repos/${repository}/pulls/${number}`);
  return {
    number: pr.number,
    headRef: pr.head.ref,
    headSha: pr.head.sha,
    headRepository: pr.head.repo?.full_name ?? "",
    author: pr.user?.login ?? "",
    mergeable: pr.mergeable,
    commitAuthors: all<{ author: { login: string } | null }>(
      `repos/${repository}/pulls/${number}/commits`,
    ).map((c) => c.author?.login ?? ""),
    attempts: all<{ body: string | null }>(
      `repos/${repository}/issues/${number}/comments`,
    ).filter((c) => (c.body ?? "").includes(ATTEMPT_MARKER)).length,
  };
}

function todaysClaudeJobs(
  repository: string,
): { name: string; conclusion: string | null }[] {
  const today = new Date().toISOString().slice(0, 10);
  const runs = all<{ id: number }>(
    `repos/${repository}/actions/workflows/bot-fix.yml/runs?created=>=${today}`,
    "workflow_runs",
  );
  return runs.flatMap((run) =>
    all<{ name: string; conclusion: string | null }>(
      `repos/${repository}/actions/runs/${run.id}/jobs`,
      "jobs",
    ),
  );
}

function failedJobs(
  repository: string,
  runId: number,
): { name: string; log: string }[] {
  return all<{ id: number; name: string; conclusion: string | null }>(
    `repos/${repository}/actions/runs/${runId}/jobs`,
    "jobs",
  )
    .filter((job) => job.conclusion === "failure")
    .map((job) => ({
      name: job.name,
      log: ghText(`repos/${repository}/actions/jobs/${job.id}/logs`),
    }));
}

function plan(): Task[] {
  const repository = process.env.GH_REPO;
  const botLogin = process.env.BOT_LOGIN ?? "";
  if (!repository) throw new Error("GH_REPO isn't set.");
  const event = JSON.parse(
    readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf8"),
  ) as {
    workflow_run?: {
      id: number;
      name: string;
      conclusion: string;
      event: string;
      head_sha: string;
    };
  };
  const name = process.env.GITHUB_EVENT_NAME;
  let tasks: Task[] = [];
  const run = event.workflow_run;
  if (name === "workflow_run" && run?.conclusion === "failure") {
    if (run.name === "Nightly") {
      const failed = failedJobs(repository, run.id).map((job) => job.name);
      const open = all<{ head: { ref: string } }>(
        `repos/${repository}/pulls?state=open`,
      ).some((pr) => pr.head.ref === "nightly-fix");
      if (!nightlyNeedsFix(failed))
        console.error(
          "Only the audit failed: the audit exceptions workflow handles it.",
        );
      else if (open)
        console.error("A nightly fix is already open: it gets its own fixes.");
      else tasks = [{ kind: "nightly", branch: "nightly-fix", claude: true }];
    } else if (run.event === "pull_request") {
      const listed = all<{ number: number; head: { sha: string } }>(
        `repos/${repository}/pulls?state=open`,
      ).find((pr) => pr.head.sha === run.head_sha);
      const pr = listed ? botPullRequest(repository, listed.number) : undefined;
      const why = whyNotFix({
        pr,
        repository,
        botLogin,
        failures: failedJobs(repository, run.id),
      });
      if (why) console.error(`No fix: ${why}.`);
      else
        tasks = [
          {
            kind: "red",
            number: pr!.number,
            branch: pr!.headRef,
            claude: true,
          },
        ];
    }
  } else if (
    name === "push" ||
    name === "schedule" ||
    name === "workflow_dispatch"
  ) {
    const pulls = all<{ number: number }>(
      `repos/${repository}/pulls?state=open`,
    ).map((pr) => botPullRequest(repository, pr.number));
    tasks = conflictTasks(pulls, repository, botLogin);
  }
  const left = budgetLeft(todaysClaudeJobs(repository));
  const planned = withinBudget(tasks, left);
  if (planned.length < tasks.length) {
    console.error(
      `::warning::Claude's daily budget (${DAILY_CLAUDE_RUNS}) is spent: ${tasks.length - planned.length} fixes wait for tomorrow.`,
    );
  }
  return planned;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  if (process.argv[2] !== "plan") throw new Error("Usage: yarn bot-fix plan");
  process.stdout.write(`${JSON.stringify(plan())}\n`);
}
