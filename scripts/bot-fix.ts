// yarn bot-fix plan
//
// decides what the bot fix workflow does (docs/specs/automated-maintenance.md,
// steps 3, 4 and 6). it reads the state, not only the event that started it,
// so an event github drops (one queued run replaces another) is caught by
// the next hourly run:
//
// - a bot's pull request in conflict with main: `conflict`. the workflow
//   merges main in, resolves yarn.lock and the generated client by itself,
//   and calls claude for the rest. not for renovate's own pull requests,
//   which renovate rebases itself, until someone else committed to them;
// - a bot's pull request whose ci failed on its head: `red`, claude fixes
//   it. not when the only failure is the nightly hold;
// - the latest nightly failed: `nightly`, claude proposes a fix on
//   `nightly-fix`. not when only the audit failed (audit-exceptions.yml), nor
//   when only the deploy or the backup did (infrastructure: a person), nor
//   when a fix for that run was already tried or is open.
//
// never a pull request labelled `hold`, and at most 3 attempts per pull
// request. claude runs at most 20 times a day per repository, red and
// nightly fixes first. a plan is a json list on stdout, for the workflow's
// matrix. needs gh with GH_TOKEN (read) and GH_REPO; BOT_LOGIN is the app's
// login.

import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { botBranch, HOLD_LABEL, notABot, OWN_CHECK } from "./merge-when-green";

export const DAILY_CLAUDE_RUNS = 20;
export const ATTEMPTS_PER_PULL_REQUEST = 3;
/** the comment the workflow leaves on each attempt, counted for the cap */
export const ATTEMPT_MARKER = "<!-- bot-fix attempt -->";
/** the job that may call claude, counted for the daily cap */
export const FIX_JOB = "Fix";
const NIGHTLY_HOLD = "The nightly is red";
/** the nightly's jobs whose failure isn't the code's: other workflows, or a person */
const NOT_THE_CODE = [
  /^Dependency audit$/,
  /^report$/,
  /^deploy\b/i,
  /backup/i,
];

export interface Task {
  kind: "conflict" | "red" | "nightly";
  /** the pull request, for conflict and red */
  number?: number;
  branch: string;
  /** the commit judged: the fix applies to it, and a push fails if the branch moved */
  sha: string;
  /** the failed run to read, for red and nightly */
  run?: number;
}

export interface BotPullRequest {
  number: number;
  headRef: string;
  headSha: string;
  headRepository: string;
  author: string;
  commitAuthors: string[];
  labels: string[];
  mergeable: boolean | null;
  attempts: number;
  /** the head's failed checks with their logs ("" when a log couldn't be read) */
  failures: { name: string; log: string }[];
  /** the ci run those failures come from */
  failedRun?: number;
}

/** why a pull request gets no task, if it doesn't. */
export function skip(
  pr: BotPullRequest,
  repository: string,
  botLogin: string,
): string | undefined {
  const notBot = notABot(pr, repository, botLogin);
  if (notBot) return notBot;
  if (pr.labels.includes(HOLD_LABEL)) return `labelled ${HOLD_LABEL}`;
  if (pr.attempts >= ATTEMPTS_PER_PULL_REQUEST)
    return `${pr.attempts} attempts already: a person takes over`;
  return undefined;
}

/** what a bot's pull request needs, or why nothing. */
export function taskFor(
  pr: BotPullRequest,
  repository: string,
  botLogin: string,
): Task | string {
  const why = skip(pr, repository, botLogin);
  if (why) return why;
  if (pr.mergeable === false) {
    // renovate rebases its own pull requests when they conflict, until
    // someone else commits to one
    const renovateOnly = pr.commitAuthors.every(
      (login) => login === "renovate[bot]",
    );
    if (pr.headRef.startsWith("renovate/") && renovateOnly)
      return "Renovate rebases it";
    return {
      kind: "conflict",
      number: pr.number,
      branch: pr.headRef,
      sha: pr.headSha,
    };
  }
  if (pr.failures.length > 0) {
    // a log that couldn't be read counts as a real failure: better a wasted
    // run than a missed fix
    if (pr.failures.every((f) => f.log.includes(NIGHTLY_HOLD)))
      return "held by the red nightly";
    return {
      kind: "red",
      number: pr.number,
      branch: pr.headRef,
      sha: pr.headSha,
      run: pr.failedRun,
    };
  }
  return "nothing to fix";
}

/** whether a failed nightly needs a fix from claude: the code's jobs failed. */
export function nightlyNeedsFix(failedJobs: string[]): boolean {
  return failedJobs.some(
    (name) => !NOT_THE_CODE.some((pattern) => pattern.test(name)),
  );
}

/** claude runs left today, from the day's fix jobs. */
export function budgetLeft(
  jobs: { name: string; conclusion: string | null }[],
): number {
  const used = jobs.filter(
    (job) => job.name.startsWith(FIX_JOB) && job.conclusion !== "skipped",
  ).length;
  return Math.max(0, DAILY_CLAUDE_RUNS - used);
}

/** the tasks that fit in today's budget: nightly and red fixes before conflicts. */
export function withinBudget(tasks: Task[], left: number): Task[] {
  const order = { nightly: 0, red: 1, conflict: 2 };
  return [...tasks]
    .sort((a, b) => order[a.kind] - order[b.kind])
    .slice(0, Math.max(0, left));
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
    labels: { name: string }[];
    head: { ref: string; sha: string; repo: { full_name: string } | null };
  }>(`repos/${repository}/pulls/${number}`);
  // a check run from github actions is a job: its id reads its log
  const failedChecks = all<{
    id: number;
    name: string;
    conclusion: string | null;
    details_url: string | null;
    app: { slug: string } | null;
  }>(
    `repos/${repository}/commits/${pr.head.sha}/check-runs?filter=latest`,
    "check_runs",
  ).filter(
    (check) =>
      check.conclusion === "failure" &&
      check.name !== OWN_CHECK &&
      check.app?.slug === "github-actions",
  );
  const run = /\/actions\/runs\/(\d+)/.exec(
    failedChecks[0]?.details_url ?? "",
  )?.[1];
  return {
    number: pr.number,
    headRef: pr.head.ref,
    headSha: pr.head.sha,
    headRepository: pr.head.repo?.full_name ?? "",
    author: pr.user?.login ?? "",
    labels: pr.labels.map((label) => label.name),
    mergeable: pr.mergeable,
    commitAuthors: all<{ author: { login: string } | null }>(
      `repos/${repository}/pulls/${number}/commits`,
    ).map((c) => c.author?.login ?? ""),
    attempts: all<{ body: string | null }>(
      `repos/${repository}/issues/${number}/comments`,
    ).filter((c) => (c.body ?? "").includes(ATTEMPT_MARKER)).length,
    failures: failedChecks.map((check) => ({
      name: check.name,
      log: ghText(`repos/${repository}/actions/jobs/${check.id}/logs`),
    })),
    failedRun: run ? Number(run) : undefined,
  };
}

function todaysFixJobs(
  repository: string,
): { name: string; conclusion: string | null }[] {
  const today = new Date().toISOString().slice(0, 10);
  let runs: { id: number }[];
  try {
    runs = all<{ id: number }>(
      `repos/${repository}/actions/workflows/bot-fix.yml/runs?created=>=${today}`,
      "workflow_runs",
    );
  } catch {
    // the workflow isn't on the default branch yet: nothing ran
    return [];
  }
  return runs.flatMap((run) =>
    all<{ name: string; conclusion: string | null }>(
      `repos/${repository}/actions/runs/${run.id}/jobs`,
      "jobs",
    ),
  );
}

/** the latest nightly, if it failed in the code and nobody tried to fix that run yet. */
function nightlyTask(
  repository: string,
  openBranches: Set<string>,
): Task | undefined {
  const latest = all<{
    id: number;
    conclusion: string | null;
    head_sha: string;
  }>(
    `repos/${repository}/actions/workflows/nightly.yml/runs?status=completed`,
    "workflow_runs",
  )[0];
  if (!latest || latest.conclusion !== "failure") return undefined;
  if (openBranches.has("nightly-fix")) {
    console.error("A nightly fix is already open: it gets its own fixes.");
    return undefined;
  }
  // the attempt comment, on the nightly issue, names the run it tried
  const tried = all<{ number: number }>(
    `repos/${repository}/issues?labels=nightly&state=open`,
  ).some((issue) =>
    all<{ body: string | null }>(
      `repos/${repository}/issues/${issue.number}/comments`,
    ).some((c) =>
      (c.body ?? "").includes(`${ATTEMPT_MARKER} nightly ${latest.id}`),
    ),
  );
  if (tried) return undefined;
  const failed = all<{ name: string; conclusion: string | null }>(
    `repos/${repository}/actions/runs/${latest.id}/jobs`,
    "jobs",
  )
    .filter((job) => job.conclusion === "failure")
    .map((job) => job.name);
  if (!nightlyNeedsFix(failed)) {
    console.error(
      `The nightly failed outside the code (${failed.join(", ")}): audit exceptions, or a person.`,
    );
    return undefined;
  }
  return {
    kind: "nightly",
    branch: "nightly-fix",
    sha: latest.head_sha,
    run: latest.id,
  };
}

function plan(): Task[] {
  const repository = process.env.GH_REPO;
  const botLogin = process.env.BOT_LOGIN ?? "";
  if (!repository) throw new Error("GH_REPO isn't set.");
  const open = all<{ number: number; head: { ref: string } }>(
    `repos/${repository}/pulls?state=open`,
  );
  const tasks: Task[] = [];
  for (const listed of open) {
    if (!botBranch(listed.head.ref)) continue;
    const task = taskFor(
      botPullRequest(repository, listed.number),
      repository,
      botLogin,
    );
    if (typeof task === "string")
      console.error(`#${listed.number} (${listed.head.ref}): ${task}.`);
    else tasks.push(task);
  }
  const nightly = nightlyTask(
    repository,
    new Set(open.map((pr) => pr.head.ref)),
  );
  if (nightly) tasks.push(nightly);
  const planned = withinBudget(tasks, budgetLeft(todaysFixJobs(repository)));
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
