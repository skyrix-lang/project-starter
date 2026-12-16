// yarn bot-fix plan | yarn bot-fix check <clean repository>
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
//   when a fix for that run was already tried or is open, nor when its issue
//   was closed (cancelled runs don't hide an earlier failure).
//
// never a pull request labelled `hold`, and at most 3 attempts per pull
// request. an attempt is what claude's fix came to (pushed, refused, nothing
// to push); a try the infrastructure stopped (the fetch failed, the branch
// moved) is a retry, capped apart so a lasting breakage still stops. claude runs at most 20 times a day per repository, red and
// nightly fixes first. a plan is a json list on stdout, for the workflow's
// matrix. needs gh with GH_TOKEN (read) and GH_REPO; BOT_LOGIN is the app's
// login.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { downgrades } from "./lock-downgrades";
import { botBranch, HOLD_LABEL, notABot, OWN_CHECK } from "./merge-when-green";

export const DAILY_CLAUDE_RUNS = 20;
export const ATTEMPTS_PER_PULL_REQUEST = 3;
/** the comment the workflow leaves on each attempt, counted for the cap */
export const ATTEMPT_MARKER = "<!-- bot-fix attempt -->";
export const RETRIES_PER_PULL_REQUEST = 5;
/** the comment left when infrastructure stopped a try: not claude's attempt */
export const RETRY_MARKER = "<!-- bot-fix retry -->";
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
  /** tries that infrastructure stopped before the fix could land */
  retries: number;
  /** the head's failed checks with their logs ("" when a log couldn't be read) */
  failures: { name: string; log: string }[];
  /** the ci run those failures come from */
  failedRun?: number;
}

/** the attempts and retries the workflow's comments on a pull request count. */
export function tries(comments: string[]): {
  attempts: number;
  retries: number;
} {
  return {
    attempts: comments.filter((body) => body.startsWith(ATTEMPT_MARKER)).length,
    retries: comments.filter((body) => body.startsWith(RETRY_MARKER)).length,
  };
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
  if (pr.retries >= RETRIES_PER_PULL_REQUEST)
    return `${pr.retries} tries stopped by the infrastructure: a person takes over`;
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

/**
 * files a bot fix may not change by itself: the tests and checks that judge
 * it, the ci and the bot's own rules, the audit, coverage and lint settings.
 * a change to one is pushed with the `hold` label for a person, or not at
 * all for .github/ (a workflow a bot edited would run with the secrets).
 */
export const PROTECTED: RegExp[] = [
  /(^|\/)[^/]+\.(test|spec)\.[cm]?[jt]sx?$/,
  /^e2e\//,
  /^\.github\//,
  /^\.claude\//,
  /(^|\/)scripts\//,
  /^docker\//,
  /(^|\/)drizzle\//,
  /(^|\/)(orval|drizzle)\.config\.[cm]?[jt]s$/,
  /(^|\/)\.gitattributes$/,
  /(^|\/)\.yarnrc\.yml$/,
  /^(audit-exceptions|coverage-minimums|renovate|default|project)\.json$/,
  /(^|\/)(vitest|vite|playwright)\.config\.[cm]?[jt]s$/,
  /(^|\/)vitest\.setup[^/]*$/,
  /(^|\/)tsconfig[^/]*\.json$/,
  /(^|\/)\.ox(lint|fmt)rc[^/]*$/,
  /^(\.nvmrc|\.mcp\.json|\.editorconfig)$/,
];

export const GENERATED = "packages/api/src/generated/";

/** whether regenerating the client was the whole fix: something changed, all of it generated. */
export function onlyGenerated(paths: string[]): boolean {
  return paths.length > 0 && paths.every((path) => path.startsWith(GENERATED));
}

const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
];
type Manifest = Record<string, unknown>;

/**
 * what a fix changed in a package.json, as `field` or `field.name`: anything
 * but `version` waits for a person (adding a dependency is the owner's call,
 * AGENTS.md). after a merge of main, a value that is the branch's or main's
 * as it was isn't the fix's: merging renovate's bumps with main's stays
 * automatic. `undefined` reads as a manifest that isn't valid json.
 */
export function manifestChanges(
  head: Manifest | undefined,
  before: Manifest | undefined,
  main?: Manifest,
): string[] {
  if (!head || !before) return ["package.json (unreadable)"];
  const same = (a: unknown, b: unknown) =>
    JSON.stringify(a) === JSON.stringify(b);
  const changes: string[] = [];
  const fields = new Set([
    ...Object.keys(head),
    ...Object.keys(before),
    ...Object.keys(main ?? {}),
  ]);
  for (const field of fields) {
    if (field === "version") continue;
    if (DEPENDENCY_FIELDS.includes(field)) {
      const now = (head[field] ?? {}) as Record<string, unknown>;
      const was = (before[field] ?? {}) as Record<string, unknown>;
      const mains = (main?.[field] ?? {}) as Record<string, unknown>;
      for (const name of Object.keys(now)) {
        if (
          same(now[name], was[name]) ||
          (main && same(now[name], mains[name]))
        )
          continue;
        changes.push(`${field}.${name}`);
      }
      continue;
    }
    if (
      same(head[field], before[field]) ||
      (main && same(head[field], main[field]))
    )
      continue;
    changes.push(field);
  }
  return changes;
}

export type Verdict =
  | { result: "push" }
  | { result: "held"; reason: string }
  | { result: "unpushable"; reason: string }
  | { result: "refused"; reason: string };

/** what the push job does with a fix, from what it changed. */
export function verdict(input: {
  /** files the fix changed, leaving out what came from main as it is */
  touched: string[];
  /** what the fix changed in package.json files, as `path (field)` */
  manifests: string[];
  /** lines with a conflict marker */
  markers: string[];
  /** packages the fix took back a version */
  downgraded: number;
  /** commits that aren't the bot's, or don't sit on the judged commit */
  foreign: string[];
}): Verdict {
  if (input.foreign.length > 0)
    return {
      result: "refused",
      reason: `not the fix job's commits: ${input.foreign.join(", ")}`,
    };
  if (input.markers.length > 0)
    return {
      result: "refused",
      reason: `conflict markers left: ${input.markers.join(", ")}`,
    };
  if (input.downgraded > 0)
    return {
      result: "refused",
      reason: `${input.downgraded} packages go back a version`,
    };
  const workflows = input.touched.filter((path) => path.startsWith(".github/"));
  if (workflows.length > 0)
    return {
      result: "unpushable",
      reason: `it changes ${workflows.join(", ")}`,
    };
  const held = [
    ...input.touched.filter((path) =>
      PROTECTED.some((pattern) => pattern.test(path)),
    ),
    ...input.manifests,
  ];
  if (held.length > 0)
    return { result: "held", reason: `it changes ${held.join(", ")}` };
  return { result: "push" };
}

// what follows talks to git and github; the rules above are what the tests cover.

function git(repo: string, args: string[]): string {
  return execFileSync(
    "git",
    ["-C", repo, "-c", "core.hooksPath=/dev/null", ...args],
    {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
}

function gitOk(repo: string, args: string[]): boolean {
  try {
    git(repo, args);
    return true;
  } catch {
    return false;
  }
}

/**
 * judges the fix at `head` in a clean repository, with main's copy of this
 * script: run by the push job, which ran none of the branch's code.
 */
function check(repo: string): Verdict {
  const kind = process.env.KIND ?? "";
  const sha = process.env.SHA ?? "";
  const main = process.env.MAIN_REF ?? "";
  const botEmail = process.env.BOT_EMAIL ?? "";
  const head = "HEAD";
  const foreign: string[] = [];
  if (!gitOk(repo, ["merge-base", "--is-ancestor", sha, head]))
    foreign.push(`${sha} isn't under the fix`);
  // the fix job's own commits: not in the judged commit, not from main
  const own = git(repo, ["rev-list", head, `^${sha}`, `^${main}`])
    .split("\n")
    .filter(Boolean);
  if (own.length > 2) foreign.push(`${own.length} commits`);
  for (const commit of own) {
    const email = git(repo, ["show", "-s", "--format=%ae", commit]).trim();
    if (email !== botEmail) foreign.push(`${commit.slice(0, 7)} by ${email}`);
  }
  const fromMain = (path: string) =>
    kind === "conflict" &&
    gitOk(repo, ["diff", "--quiet", main, head, "--", path]);
  // -z: raw paths (git quotes one with a tab, a quote or an accent, which
  // would slip past the patterns); --no-renames: a move lists the path it
  // leaves too, so moving a test away still shows the test
  const touched = git(repo, [
    "diff",
    "-z",
    "--no-renames",
    "--name-only",
    sha,
    head,
  ])
    .split("\0")
    .filter(Boolean)
    .filter((path) => !fromMain(path));
  const manifest = (ref: string, path: string): Manifest | undefined => {
    try {
      return JSON.parse(git(repo, ["show", `${ref}:${path}`])) as Manifest;
    } catch {
      return undefined;
    }
  };
  const manifests = touched
    .filter((path) => path === "package.json" || path.endsWith("/package.json"))
    .flatMap((path) =>
      manifestChanges(
        manifest(head, path),
        manifest(sha, path) ?? {},
        kind === "conflict" ? manifest(main, path) : undefined,
      ).map((field) => `${path} (${field})`),
    );
  let markers: string[] = [];
  try {
    markers = git(repo, [
      "grep",
      "-n",
      "-E",
      "^(<<<<<<<|>>>>>>>) ",
      head,
      "--",
      ".",
      ":!*.lock",
    ])
      .split("\n")
      .filter(Boolean);
  } catch {
    markers = []; // git grep exits 1 when it finds nothing
  }
  const lock = (ref: string) => {
    try {
      return git(repo, ["show", `${ref}:yarn.lock`]);
    } catch {
      return "";
    }
  };
  const downgraded = downgrades(
    lock(kind === "conflict" ? main : sha),
    lock(head),
  ).length;
  return verdict({ touched, manifests, markers, downgraded, foreign });
}

function gh<T>(path: string): T {
  return JSON.parse(
    execFileSync("gh", ["api", path], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }),
  ) as T;
}

/**
 * what a failed check says: its annotations (the ::error:: lines, which the
 * api always serves) then its log (which can come back empty: a redirect
 * refused, a log not stored yet).
 */
export function failureText(annotations: string[], log: string): string {
  return [...annotations, log].filter(Boolean).join("\n");
}

/** a check's annotation messages, or none when the api refuses: the log is still read. */
function annotations(repository: string, id: number): string[] {
  try {
    return all<{ message: string | null }>(
      `repos/${repository}/check-runs/${id}/annotations`,
    ).map((annotation) => annotation.message ?? "");
  } catch {
    return [];
  }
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
  const counted = tries(
    all<{ body: string | null }>(
      `repos/${repository}/issues/${number}/comments`,
    ).map((c) => c.body ?? ""),
  );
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
    ...counted,
    failures: failedChecks.map((check) => ({
      name: check.name,
      log: failureText(
        annotations(repository, check.id),
        ghText(`repos/${repository}/actions/jobs/${check.id}/logs`),
      ),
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
  ).find((run) => run.conclusion !== "cancelled");
  if (!latest || latest.conclusion !== "failure") return undefined;
  if (openBranches.has("nightly-fix")) {
    console.error("A nightly fix is already open: it gets its own fixes.");
    return undefined;
  }
  // the attempt comment, on the nightly issue, names the run it tried; with
  // no open issue (closed by a person) there's nothing to fix, nor anywhere
  // to count the attempt
  const issues = all<{ number: number }>(
    `repos/${repository}/issues?labels=nightly&state=open`,
  );
  if (issues.length === 0) return undefined;
  const tried = issues.some((issue) =>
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
  const [command, repo] = process.argv.slice(2);
  if (command === "plan") process.stdout.write(`${JSON.stringify(plan())}\n`);
  else if (command === "only-generated") {
    // the changed paths, nul-separated, on stdin (git status -z --porcelain)
    const paths = readFileSync(0, "utf8")
      .split("\0")
      .filter(Boolean)
      .map((entry) => entry.slice(3));
    process.exit(onlyGenerated(paths) ? 0 : 1);
  } else if (command === "check" && repo)
    process.stdout.write(`${JSON.stringify(check(repo))}\n`);
  else
    throw new Error(
      "Usage: yarn bot-fix plan | yarn bot-fix check <clean repository>",
    );
}
