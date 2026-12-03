// yarn merge-when-green [--dry-run]
//
// merges the bots' pull requests once everything is green, in public and
// private repositories alike (docs/specs/automated-maintenance.md, step 5):
// github's auto-merge doesn't exist for private repositories on every plan,
// and it leaves out syncs whose conflicts claude resolved. a plain rule, not
// a model, decides what reaches main.
//
// a pull request merges when all of these hold:
// - it's a bot's: a bot branch of this repository (renovate/*,
//   sync-from-starter, audit-exceptions, nightly-fix), opened by that bot
//   (the sync is opened with a person's token, so only its commits count),
//   and every commit is by a bot (renovate, github actions, claude, the app);
// - for renovate, renovate itself enabled automerge (majors wait for a person);
// - it isn't a draft, has no `hold` label, github sees no conflict, and a
//   sync has no conflicts left to resolve;
// - while the nightly is red, renovate's and the sync's wait (ci.yml's "Is
//   the nightly green?"), but a `security` fix doesn't;
// - the required checks, from github actions, passed on its current head,
//   and no other check or commit status failed or is still pending;
// - no review's latest word is "changes requested".
// it merges with the head's sha, so a push after the check merges nothing.
// a `hold` label also turns github's auto-merge off.
//
// reads with GH_TOKEN (the workflow's token), merges with MERGE_TOKEN (the
// bot app's, so the merge runs main's workflows), in GH_REPO. BOT_LOGIN is
// the app's login (`name[bot]`).

import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const REQUIRED_CHECKS = [
  "Format, types, lint, boundaries, API contract and unit tests",
  "Playwright (with axe)",
];
/** this workflow's own job: its runs on a pull request say nothing about it */
export const OWN_CHECK = "Merge when green";
export const HOLD_LABEL = "hold";
const SECURITY_LABEL = "security";
const RENOVATE_AUTOMERGE = "🚦 **Automerge**: Enabled.";
const CONFLICTS_LEFT = "Conflicts left to resolve";
const PASSED = new Set(["success", "skipped", "neutral"]);
const RENOVATE = "renovate[bot]";
/** commit authors that are bots (claude: claude code sessions and the github action) */
const BOT_COMMITTERS = [
  RENOVATE,
  "github-actions[bot]",
  "claude[bot]",
  "claude",
];

export interface BotBranch {
  pattern: RegExp;
  /** who must have opened it; undefined: anyone (only its commits count) */
  openedBy?: (botLogin: string) => string[];
  /** held while the nightly is red */
  heldByNightly: boolean;
}

export const BOT_BRANCHES: BotBranch[] = [
  { pattern: /^renovate\//, openedBy: () => [RENOVATE], heldByNightly: true },
  { pattern: /^sync-from-starter$/, heldByNightly: true },
  {
    pattern: /^audit-exceptions$/,
    openedBy: (bot) => [bot],
    heldByNightly: false,
  },
  { pattern: /^nightly-fix$/, openedBy: (bot) => [bot], heldByNightly: false },
];

export interface PullRequest {
  number: number;
  draft: boolean;
  headRef: string;
  headSha: string;
  /** owner/name of the head's repository: a fork's branch never merges */
  headRepository: string;
  author: string;
  body: string;
  /** github's view: false on a conflict, null while it's still computing */
  mergeable: boolean | null;
  labels: string[];
  autoMerge: boolean;
  /** the github login behind each commit's author ("" when none) */
  commitAuthors: string[];
}

export interface Check {
  name: string;
  status: string;
  conclusion: string | null;
  /** the app that posted it (github-actions for the workflows) */
  app: string;
}

/** a commit status (the older api some services use), latest per context */
export interface Status {
  context: string;
  state: string;
}

export interface Review {
  user: string;
  state: string;
  submittedAt: string;
}

export type Decision = { merge: true } | { merge: false; reason: string };

export function botBranch(headRef: string): BotBranch | undefined {
  return BOT_BRANCHES.find((branch) => branch.pattern.test(headRef));
}

/**
 * why a pull request isn't a bot's, if it isn't: a bot branch of this
 * repository, opened by that bot (the sync: by anyone, judged by its
 * commits), every commit by a bot. the fix and merge workflows only act on
 * a bot's pull requests (docs/specs/automated-maintenance.md).
 */
export function notABot(
  pr: Pick<
    PullRequest,
    "headRepository" | "headRef" | "author" | "commitAuthors"
  >,
  repository: string,
  botLogin: string,
): string | undefined {
  if (pr.headRepository !== repository) return "from a fork";
  const branch = botBranch(pr.headRef);
  if (!branch) return "not a bot's branch";
  const openers = branch.openedBy?.(botLogin);
  if (openers && !openers.includes(pr.author))
    return `opened by ${pr.author}, not a bot`;
  const allowed = [...BOT_COMMITTERS, botLogin];
  const person = pr.commitAuthors.find((login) => !allowed.includes(login));
  if (person !== undefined)
    return `has a commit by ${person || "an unknown author"}, not a bot`;
  return undefined;
}

/** whether a pull request merges now, and if not, why. */
export function decide(input: {
  pullRequest: PullRequest;
  repository: string;
  botLogin: string;
  nightlyRed: boolean;
  checks: Check[];
  statuses: Status[];
  reviews: Review[];
  required?: string[];
}): Decision {
  const { pullRequest: pr } = input;
  const wait = (reason: string): Decision => ({ merge: false, reason });
  const notBot = notABot(pr, input.repository, input.botLogin);
  if (notBot) return wait(notBot);
  const branch = botBranch(pr.headRef)!;
  if (
    pr.headRef.startsWith("renovate/") &&
    !pr.body.includes(RENOVATE_AUTOMERGE)
  ) {
    return wait(
      "Renovate didn't enable automerge (a major): a person merges it",
    );
  }
  if (pr.draft) return wait("a draft");
  if (pr.labels.includes(HOLD_LABEL)) return wait(`labelled ${HOLD_LABEL}`);
  if (pr.body.includes(CONFLICTS_LEFT))
    return wait("conflicts left to resolve");
  if (pr.mergeable === false) return wait("a conflict with the base");
  if (pr.mergeable === null)
    return wait("GitHub is still checking for conflicts");
  if (
    input.nightlyRed &&
    branch.heldByNightly &&
    !pr.labels.includes(SECURITY_LABEL)
  ) {
    return wait("the nightly is red");
  }

  // the latest run of each check: a re-run replaces a failure
  const latest = new Map<string, Check>();
  for (const check of input.checks) {
    if (check.name === OWN_CHECK) continue;
    latest.set(check.name, check);
  }
  for (const name of input.required ?? REQUIRED_CHECKS) {
    const check = latest.get(name);
    if (!check) return wait(`${name} hasn't run on this commit`);
    // any app with checks: write could post a check with this name
    if (check.app !== "github-actions")
      return wait(`${name} comes from ${check.app}, not GitHub Actions`);
  }
  for (const check of latest.values()) {
    if (check.status !== "completed")
      return wait(`${check.name} is still running`);
    if (!PASSED.has(check.conclusion ?? ""))
      return wait(`${check.name}: ${check.conclusion}`);
  }
  for (const status of input.statuses) {
    if (status.state !== "success")
      return wait(`${status.context}: ${status.state}`);
  }

  const lastWord = new Map<string, Review>();
  for (const review of [...input.reviews].sort((a, b) =>
    a.submittedAt.localeCompare(b.submittedAt),
  )) {
    // comments don't change a reviewer's verdict
    if (review.state === "COMMENTED") continue;
    lastWord.set(review.user, review);
  }
  const blocking = [...lastWord.values()].find(
    (review) => review.state === "CHANGES_REQUESTED",
  );
  if (blocking) return wait(`${blocking.user} asked for changes`);
  return { merge: true };
}

function gh<T>(path: string): T {
  return JSON.parse(
    execFileSync("gh", ["api", path], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }),
  ) as T;
}

/** every page of a list endpoint (gh's --paginate can stop after the first). */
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

/** one line, for a workflow annotation */
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

interface ApiPull {
  number: number;
  draft: boolean;
  body: string | null;
  user: { login: string } | null;
  labels: { name: string }[];
  auto_merge: unknown;
  mergeable: boolean | null;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
}

function read(
  repository: string,
  number: number,
  botLogin: string,
  nightlyRed: boolean,
) {
  // the single pull request carries `mergeable`; the list doesn't
  const full = gh<ApiPull>(`repos/${repository}/pulls/${number}`);
  const pullRequest: PullRequest = {
    number: full.number,
    draft: full.draft,
    headRef: full.head.ref,
    headSha: full.head.sha,
    headRepository: full.head.repo?.full_name ?? "",
    author: full.user?.login ?? "",
    body: full.body ?? "",
    mergeable: full.mergeable,
    labels: full.labels.map((label) => label.name),
    autoMerge: Boolean(full.auto_merge),
    commitAuthors: all<{ author: { login: string } | null }>(
      `repos/${repository}/pulls/${number}/commits`,
    ).map((commit) => commit.author?.login ?? ""),
  };
  const checks = all<{
    name: string;
    status: string;
    conclusion: string | null;
    started_at: string | null;
    app: { slug: string } | null;
  }>(
    `repos/${repository}/commits/${pullRequest.headSha}/check-runs?filter=latest`,
    "check_runs",
  )
    .sort((a, b) => (a.started_at ?? "").localeCompare(b.started_at ?? ""))
    .map(({ name, status, conclusion, app }) => ({
      name,
      status,
      conclusion,
      app: app?.slug ?? "",
    }));
  const statuses = all<Status>(
    `repos/${repository}/commits/${pullRequest.headSha}/status`,
    "statuses",
  ).map(({ context, state }) => ({ context, state }));
  const reviews = all<{
    user: { login: string } | null;
    state: string;
    submitted_at: string | null;
  }>(`repos/${repository}/pulls/${number}/reviews`).map((review) => ({
    user: review.user?.login ?? "",
    state: review.state,
    submittedAt: review.submitted_at ?? "",
  }));
  return {
    pullRequest,
    decision: decide({
      pullRequest,
      repository,
      botLogin,
      nightlyRed,
      checks,
      statuses,
      reviews,
    }),
  };
}

// github refused because something moved under the merge: the next run decides again
const RACES = [
  /Base branch was modified/i,
  /Head branch was modified/i,
  /already merged/i,
];

export const raced = (detail: string): boolean =>
  RACES.some((race) => race.test(detail));

function main(argv: string[]): void {
  const repository = process.env.GH_REPO;
  const botLogin = process.env.BOT_LOGIN ?? "";
  const mergeToken = process.env.MERGE_TOKEN;
  if (!repository) throw new Error("GH_REPO isn't set.");
  const dryRun = argv.includes("--dry-run");
  if (!dryRun && !mergeToken) throw new Error("MERGE_TOKEN isn't set.");
  const asBot = { ...process.env, GH_TOKEN: mergeToken };
  const nightlyRed =
    all<unknown>(`repos/${repository}/issues?labels=nightly&state=open`)
      .length > 0;
  let failed = false;
  for (const listed of all<ApiPull>(`repos/${repository}/pulls?state=open`)) {
    if (!botBranch(listed.head.ref)) continue;
    try {
      const { pullRequest, decision } = read(
        repository,
        listed.number,
        botLogin,
        nightlyRed,
      );
      const name = `#${pullRequest.number} (${pullRequest.headRef})`;
      if (!decision.merge) {
        console.log(`${name} waits: ${decision.reason}.`);
        if (
          pullRequest.labels.includes(HOLD_LABEL) &&
          pullRequest.autoMerge &&
          !dryRun
        ) {
          // a person's hold wins over github's auto-merge too
          execFileSync(
            "gh",
            [
              "pr",
              "merge",
              String(pullRequest.number),
              "--disable-auto",
              "--repo",
              repository,
            ],
            { stdio: ["ignore", "pipe", "pipe"], env: asBot },
          );
          console.log(`${name}: auto-merge turned off (${HOLD_LABEL}).`);
        }
        continue;
      }
      if (dryRun) {
        console.log(`${name} would merge.`);
        continue;
      }
      execFileSync(
        "gh",
        [
          "api",
          "-X",
          "PUT",
          `repos/${repository}/pulls/${pullRequest.number}/merge`,
          "-f",
          "merge_method=merge",
          "-f",
          `sha=${pullRequest.headSha}`,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: asBot },
      );
      console.log(`${name} merged.`);
    } catch (error) {
      // one pull request's trouble (a new push, a closed one, a 5xx) doesn't stop the others
      const detail =
        (error as { stderr?: Buffer | string }).stderr?.toString() ||
        String(error);
      if (raced(detail)) {
        console.log(
          `#${listed.number} (${listed.head.ref}) moved during the merge, tried again next run: ${oneLine(detail)}`,
        );
        continue;
      }
      failed = true;
      console.log(
        `::warning::#${listed.number} (${listed.head.ref}): ${oneLine(detail)}`,
      );
    }
  }
  if (failed) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2));
}
