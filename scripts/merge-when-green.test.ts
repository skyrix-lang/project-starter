import { describe, expect, it } from "vitest";
import {
  decide,
  OWN_CHECK,
  raced,
  REQUIRED_CHECKS,
  type Check,
  type PullRequest,
  type Review,
  type Status,
} from "./merge-when-green";

const repository = "skyrix-lang/project-starter";
const botLogin = "skyrix-maintenance-bot[bot]";

const pr = (overrides: Partial<PullRequest> = {}): PullRequest => ({
  number: 1,
  draft: false,
  headRef: "renovate/npm-minor-patch",
  headSha: "abc",
  headRepository: repository,
  author: "renovate[bot]",
  body: "🚦 **Automerge**: Enabled.",
  mergeable: true,
  labels: [],
  autoMerge: true,
  commitAuthors: ["renovate[bot]"],
  ...overrides,
});

const green: Check[] = [
  ...REQUIRED_CHECKS.map((name) => ({
    name,
    status: "completed",
    conclusion: "success",
    app: "github-actions",
  })),
  {
    name: "Image (SBOM, provenance, signature)",
    status: "completed",
    conclusion: "skipped",
    app: "github-actions",
  },
];

const run = (
  overrides: {
    pullRequest?: Partial<PullRequest>;
    checks?: Check[];
    statuses?: Status[];
    reviews?: Review[];
    nightlyRed?: boolean;
  } = {},
) =>
  decide({
    pullRequest: pr(overrides.pullRequest),
    repository,
    botLogin,
    nightlyRed: overrides.nightlyRed ?? false,
    checks: overrides.checks ?? green,
    statuses: overrides.statuses ?? [],
    reviews: overrides.reviews ?? [],
  });

const reason = (decision: ReturnType<typeof decide>) =>
  decision.merge ? "merges" : decision.reason;

describe("merge when green", () => {
  it.each([
    ["Renovate's", {}],
    [
      "the sync's, opened with a person's token, its commits by bots and Claude",
      {
        headRef: "sync-from-starter",
        author: "skyrix-lang",
        commitAuthors: ["github-actions[bot]", "claude"],
      },
    ],
    [
      "the audit exceptions'",
      {
        headRef: "audit-exceptions",
        author: botLogin,
        commitAuthors: [botLogin],
      },
    ],
    [
      "a nightly fix",
      {
        headRef: "nightly-fix",
        author: botLogin,
        commitAuthors: ["claude[bot]", botLogin],
      },
    ],
  ])("merges %s pull request once green", (_, pullRequest) => {
    expect(run({ pullRequest })).toEqual({ merge: true });
  });

  it.each([
    ["a person's branch", { headRef: "feature/x" }, "not a bot's branch"],
    [
      "a fork's bot-named branch",
      { headRepository: "someone/fork" },
      "from a fork",
    ],
    [
      "a bot-named branch a person opened",
      { headRef: "nightly-fix", author: "someone", commitAuthors: ["someone"] },
      "opened by someone, not a bot",
    ],
    [
      "a Renovate branch a person pushed to",
      { commitAuthors: ["renovate[bot]", "someone"] },
      "has a commit by someone, not a bot",
    ],
    [
      "a commit with no GitHub author",
      { commitAuthors: [""] },
      "an unknown author",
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
    [
      "a sync with conflicts left",
      {
        headRef: "sync-from-starter",
        author: "skyrix-lang",
        commitAuthors: [],
        body: "> Conflicts left to resolve",
      },
      "conflicts left to resolve",
    ],
    ["a conflict", { mergeable: false }, "a conflict"],
    ["an unknown mergeability", { mergeable: null }, "still checking"],
  ])("leaves %s", (_, pullRequest, expected) => {
    expect(reason(run({ pullRequest }))).toContain(expected);
  });

  describe("while the nightly is red", () => {
    it("holds Renovate's and the sync's", () => {
      expect(reason(run({ nightlyRed: true }))).toBe("the nightly is red");
      expect(
        reason(
          run({
            nightlyRed: true,
            pullRequest: {
              headRef: "sync-from-starter",
              author: "x",
              commitAuthors: [],
            },
          }),
        ),
      ).toBe("the nightly is red");
    });

    it("lets through a security fix and the audit exceptions, which may turn it green", () => {
      expect(
        run({ nightlyRed: true, pullRequest: { labels: ["security"] } }),
      ).toEqual({ merge: true });
      expect(
        run({
          nightlyRed: true,
          pullRequest: {
            headRef: "audit-exceptions",
            author: botLogin,
            commitAuthors: [botLogin],
          },
        }),
      ).toEqual({ merge: true });
    });
  });

  it("waits for the required checks to run on this commit", () => {
    expect(
      reason(
        run({
          checks: green.filter(
            (check) => check.name !== "Playwright (with axe)",
          ),
        }),
      ),
    ).toBe("Playwright (with axe) hasn't run on this commit");
  });

  it("only trusts the required checks from GitHub Actions", () => {
    const forged = green.map((check) =>
      check.name === "Playwright (with axe)"
        ? { ...check, app: "other-app" }
        : check,
    );
    expect(reason(run({ checks: forged }))).toBe(
      "Playwright (with axe) comes from other-app, not GitHub Actions",
    );
  });

  it("waits while a check runs, and leaves a failed one", () => {
    const review = (status: string, conclusion: string | null): Check => ({
      name: "review",
      status,
      conclusion,
      app: "github-actions",
    });
    expect(
      reason(run({ checks: [...green, review("in_progress", null)] })),
    ).toBe("review is still running");
    expect(
      reason(run({ checks: [...green, review("completed", "failure")] })),
    ).toBe("review: failure");
  });

  it("ignores its own runs, cancelled or not", () => {
    const own: Check = {
      name: OWN_CHECK,
      status: "completed",
      conclusion: "cancelled",
      app: "github-actions",
    };
    expect(run({ checks: [...green, own] })).toEqual({ merge: true });
  });

  it("waits on a commit status that isn't a success", () => {
    expect(
      reason(run({ statuses: [{ context: "other-ci", state: "pending" }] })),
    ).toBe("other-ci: pending");
    expect(
      reason(run({ statuses: [{ context: "other-ci", state: "failure" }] })),
    ).toBe("other-ci: failure");
    expect(
      run({ statuses: [{ context: "other-ci", state: "success" }] }),
    ).toEqual({ merge: true });
  });

  it("reads a re-run's result, not the run it replaced", () => {
    const rerun: Check[] = [
      {
        name: REQUIRED_CHECKS[0]!,
        status: "completed",
        conclusion: "failure",
        app: "github-actions",
      },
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
    expect(reason(run({ reviews: [asked, comment] }))).toBe(
      "owner asked for changes",
    );
    const approved: Review = {
      user: "owner",
      state: "APPROVED",
      submittedAt: "2026-12-03T12:00:00Z",
    };
    expect(run({ reviews: [approved, asked, comment] })).toEqual({
      merge: true,
    });
  });

  it("takes github's refusals when the branch moved as a race, not a failure", () => {
    expect(
      raced(
        "gh: Base branch was modified. Review and try the merge again. (HTTP 405)",
      ),
    ).toBe(true);
    expect(
      raced(
        "gh: Head branch was modified. Review and try the merge again. (HTTP 409)",
      ),
    ).toBe(true);
    expect(raced("gh: Server Error (HTTP 500)")).toBe(false);
    expect(raced("gh: Resource not accessible by integration (HTTP 403)")).toBe(
      false,
    );
  });
});
