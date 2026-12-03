// yarn merge-when-green [--dry-run]
//
// merges the bots' pull requests once everything is green, in public and
// private repositories alike (docs/specs/automated-maintenance.md, step 5):
// github's auto-merge doesn't exist for private repositories on every plan,
// and it leaves out syncs whose conflicts claude resolved. a plain rule, not
// a model, decides what reaches main.
//
// a pull request merges when all of these hold:
// - it comes from a bot branch of this repository: renovate/*,
//   sync-from-starter, audit-exceptions, nightly-fix;
// - for renovate, renovate itself enabled automerge (majors wait for a person);
// - it isn't a draft, has no `hold` label (a person's way to keep it), and
//   github sees no conflict;
// - the required checks ran on its current head and passed, and no other
//   check failed or is still running;
// - no review's latest word is "changes requested".
// it merges with the head's sha, so a push after the check merges nothing.
//
// needs gh with GH_TOKEN (the bot app's token, so the merge runs main's
// workflows) and GH_REPO.

import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const BOT_BRANCHES = [
  /^renovate\//,
  /^sync-from-starter$/,
  /^audit-exceptions$/,
  /^nightly-fix$/,
];
export const REQUIRED_CHECKS = [
  "Format, types, lint, boundaries, API contract and unit tests",
  "Playwright (with axe)",
];
export const HOLD_LABEL = "hold";
const RENOVATE_AUTOMERGE = "🚦 **Automerge**: Enabled.";
const PASSED = new Set(["success", "skipped", "neutral"]);

export interface PullRequest {
  number: number;
  draft: boolean;
  headRef: string;
  headSha: string;
  /** owner/name of the head's repository: a fork's branch never merges */
  headRepository: string;
  body: string;
  /** github's view: false on a conflict, null while it's still computing */
  mergeable: boolean | null;
  labels: string[];
}

export interface Check {
  name: string;
  status: string;
  conclusion: string | null;
}

export interface Review {
  user: string;
  state: string;
  submittedAt: string;
}

export type Decision = { merge: true } | { merge: false; reason: string };

/** whether a pull request merges now, and if not, why. */
export function decide(input: {
  pullRequest: PullRequest;
  repository: string;
  checks: Check[];
  reviews: Review[];
  required?: string[];
}): Decision {
  const { pullRequest: pr, checks } = input;
  const wait = (reason: string): Decision => ({ merge: false, reason });
  if (pr.headRepository !== input.repository) return wait("from a fork");
  if (!BOT_BRANCHES.some((pattern) => pattern.test(pr.headRef)))
    return wait("not a bot's branch");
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
  if (pr.mergeable === false) return wait("a conflict with the base");
  if (pr.mergeable === null)
    return wait("GitHub is still checking for conflicts");

  // the latest run of each check: a re-run replaces a failure
  const latest = new Map<string, Check>();
  for (const check of checks) latest.set(check.name, check);
  for (const name of input.required ?? REQUIRED_CHECKS) {
    const check = latest.get(name);
    if (!check) return wait(`${name} hasn't run on this commit`);
  }
  for (const check of latest.values()) {
    if (check.status !== "completed")
      return wait(`${check.name} is still running`);
    if (!PASSED.has(check.conclusion ?? ""))
      return wait(`${check.name}: ${check.conclusion}`);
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

function main(argv: string[]): void {
  const repository = process.env.GH_REPO;
  if (!repository) throw new Error("GH_REPO isn't set.");
  const dryRun = argv.includes("--dry-run");
  interface ApiPull {
    number: number;
    draft: boolean;
    body: string | null;
    labels: { name: string }[];
    head: { ref: string; sha: string; repo: { full_name: string } | null };
  }
  for (const listed of all<ApiPull>(`repos/${repository}/pulls?state=open`)) {
    if (!BOT_BRANCHES.some((pattern) => pattern.test(listed.head.ref)))
      continue;
    // the single pull request carries `mergeable`; the list doesn't
    const full = gh<ApiPull & { mergeable: boolean | null }>(
      `repos/${repository}/pulls/${listed.number}`,
    );
    const pullRequest: PullRequest = {
      number: full.number,
      draft: full.draft,
      headRef: full.head.ref,
      headSha: full.head.sha,
      headRepository: full.head.repo?.full_name ?? "",
      body: full.body ?? "",
      mergeable: full.mergeable,
      labels: full.labels.map((label) => label.name),
    };
    const checks = all<{
      name: string;
      status: string;
      conclusion: string | null;
      started_at: string;
    }>(
      `repos/${repository}/commits/${pullRequest.headSha}/check-runs`,
      "check_runs",
    )
      .sort((a, b) => (a.started_at ?? "").localeCompare(b.started_at ?? ""))
      .map(({ name, status, conclusion }) => ({ name, status, conclusion }));
    const reviews = all<{
      user: { login: string } | null;
      state: string;
      submitted_at: string;
    }>(`repos/${repository}/pulls/${pullRequest.number}/reviews`).map(
      (review) => ({
        user: review.user?.login ?? "",
        state: review.state,
        submittedAt: review.submitted_at ?? "",
      }),
    );
    const decision = decide({ pullRequest, repository, checks, reviews });
    if (!decision.merge) {
      console.log(
        `#${pullRequest.number} (${pullRequest.headRef}) waits: ${decision.reason}.`,
      );
      continue;
    }
    if (dryRun) {
      console.log(
        `#${pullRequest.number} (${pullRequest.headRef}) would merge.`,
      );
      continue;
    }
    try {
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
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      console.log(`#${pullRequest.number} (${pullRequest.headRef}) merged.`);
    } catch (error) {
      // a new push, or the base moved on: the next run looks again
      console.log(
        `::warning::#${pullRequest.number} didn't merge: ${(error as { stderr?: string }).stderr ?? String(error)}`,
      );
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2));
}
