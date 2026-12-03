import { describe, expect, it } from "vitest";
import {
  decide,
  REQUIRED_CHECKS,
  type Check,
  type PullRequest,
  type Review,
} from "./merge-when-green";

const repository = "skyrix-lang/project-starter";

const pr = (overrides: Partial<PullRequest> = {}): PullRequest => ({
  number: 1,
  draft: false,
  headRef: "renovate/npm-minor-patch",
  headSha: "abc",
  headRepository: repository,
  body: "🚦 **Automerge**: Enabled.",
  mergeable: true,
  labels: [],
  ...overrides,
});

const green: Check[] = [
  ...REQUIRED_CHECKS.map((name) => ({
    name,
    status: "completed",
    conclusion: "success",
  })),
  {
    name: "Image (SBOM, provenance, signature)",
    status: "completed",
    conclusion: "skipped",
  },
];

const run = (
  overrides: {
    pullRequest?: Partial<PullRequest>;
    checks?: Check[];
    reviews?: Review[];
  } = {},
) =>
  decide({
    pullRequest: pr(overrides.pullRequest),
    repository,
    checks: overrides.checks ?? green,
    reviews: overrides.reviews ?? [],
  });

describe("merge when green", () => {
  it.each([
    "renovate/npm-minor-patch",
    "sync-from-starter",
    "audit-exceptions",
    "nightly-fix",
  ])("merges a green %s pull request", (headRef) => {
    expect(run({ pullRequest: { headRef } })).toEqual({ merge: true });
  });

  it.each([
    ["a person's branch", { headRef: "feature/x" }, "not a bot's branch"],
    [
      "a fork's bot-named branch",
      { headRepository: "someone/fork" },
      "from a fork",
    ],
    [
      "a Renovate major",
      {
        body: "🚦 **Automerge**: Disabled by config. Please merge this manually once you are satisfied.",
      },
      "a major",
    ],
    ["a draft", { draft: true }, "a draft"],
    [
      "one labelled hold",
      { labels: ["dependencies", "hold"] },
      "labelled hold",
    ],
    ["a conflict", { mergeable: false }, "a conflict"],
    ["an unknown mergeability", { mergeable: null }, "still checking"],
  ])("leaves %s", (_, pullRequest, reason) => {
    const decision = run({ pullRequest });
    expect(decision.merge).toBe(false);
    expect(!decision.merge && decision.reason).toContain(reason);
  });

  it("waits for the required checks to run on this commit", () => {
    const decision = run({
      checks: green.filter((check) => check.name !== "Playwright (with axe)"),
    });
    expect(!decision.merge && decision.reason).toBe(
      "Playwright (with axe) hasn't run on this commit",
    );
  });

  it("waits while a check runs, and leaves a failed one", () => {
    const running = run({
      checks: [
        ...green,
        { name: "review", status: "in_progress", conclusion: null },
      ],
    });
    expect(!running.merge && running.reason).toBe("review is still running");
    const failed = run({
      checks: [
        ...green,
        { name: "review", status: "completed", conclusion: "failure" },
      ],
    });
    expect(!failed.merge && failed.reason).toBe("review: failure");
  });

  it("reads a re-run's result, not the run it replaced", () => {
    const rerun: Check[] = [
      { name: REQUIRED_CHECKS[0]!, status: "completed", conclusion: "failure" },
      ...green,
    ];
    expect(run({ checks: rerun })).toEqual({ merge: true });
  });

  it("leaves a pull request someone asked changes on, until they approve", () => {
    const asked: Review = {
      user: "owner",
      state: "CHANGES_REQUESTED",
      submittedAt: "2026-12-03T10:00:00Z",
    };
    const comment: Review = {
      user: "owner",
      state: "COMMENTED",
      submittedAt: "2026-12-03T11:00:00Z",
    };
    const decision = run({ reviews: [asked, comment] });
    expect(!decision.merge && decision.reason).toBe("owner asked for changes");
    const approved: Review = {
      user: "owner",
      state: "APPROVED",
      submittedAt: "2026-12-03T12:00:00Z",
    };
    expect(run({ reviews: [approved, asked, comment] })).toEqual({
      merge: true,
    });
  });
});
