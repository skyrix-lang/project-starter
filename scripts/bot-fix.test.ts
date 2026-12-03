import { describe, expect, it } from "vitest";
import {
  budgetLeft,
  conflictTasks,
  nightlyNeedsFix,
  whyNotFix,
  withinBudget,
  type BotPullRequest,
  type Task,
} from "./bot-fix";

const repository = "skyrix-lang/project-starter";
const botLogin = "skyrix-maintenance-bot[bot]";

const pr = (overrides: Partial<BotPullRequest> = {}): BotPullRequest => ({
  number: 7,
  headRef: "renovate/npm-minor-patch",
  headSha: "abc",
  headRepository: repository,
  author: "renovate[bot]",
  commitAuthors: ["renovate[bot]"],
  mergeable: true,
  attempts: 0,
  ...overrides,
});

const failed = (log: string) => [
  { name: "Format, types, lint, boundaries, API contract and unit tests", log },
];

describe("conflicts", () => {
  it("plans a merge of main into a bot's pull request in conflict", () => {
    expect(
      conflictTasks(
        [pr({ mergeable: false }), pr({ number: 8 })],
        repository,
        botLogin,
      ),
    ).toEqual([
      {
        kind: "conflict",
        number: 7,
        branch: "renovate/npm-minor-patch",
        claude: true,
      },
    ]);
  });

  it("leaves a person's pull request alone", () => {
    expect(
      conflictTasks(
        [pr({ mergeable: false, headRef: "feature/x", author: "someone" })],
        repository,
        botLogin,
      ),
    ).toEqual([]);
  });
});

describe("a red pull request", () => {
  const decide = (
    overrides: { pr?: BotPullRequest | undefined; log?: string } = {},
  ) =>
    whyNotFix({
      pr: "pr" in overrides ? overrides.pr : pr(),
      repository,
      botLogin,
      failures: failed(
        overrides.log ??
          "packages/api/src/generated doesn't match openapi.json",
      ),
    });

  it("gets a fix", () => {
    expect(decide()).toBeUndefined();
  });

  it("waits for the nightly when that's the only failure", () => {
    expect(
      decide({
        log: "::error::The nightly is red (#44): this pull request waits",
      }),
    ).toBe("held by the red nightly");
  });

  it("goes to a person after 3 attempts", () => {
    expect(decide({ pr: pr({ attempts: 3 }) })).toBe(
      "3 attempts already: a person takes over",
    );
  });

  it("isn't touched when a person pushed to it", () => {
    expect(
      decide({ pr: pr({ commitAuthors: ["renovate[bot]", "someone"] }) }),
    ).toContain("someone");
  });

  it("needs an open pull request", () => {
    expect(decide({ pr: undefined })).toBe(
      "no open pull request for this commit",
    );
  });
});

describe("a red nightly", () => {
  it("gets a fix unless only the audit failed", () => {
    expect(nightlyNeedsFix(["Dependency audit", "report"])).toBe(false);
    expect(nightlyNeedsFix(["ci / Playwright (with axe)", "report"])).toBe(
      true,
    );
  });
});

describe("Claude's daily budget", () => {
  const job = (name: string, conclusion: string | null) => ({
    name,
    conclusion,
  });

  it("counts the fix jobs that ran today", () => {
    expect(
      budgetLeft([
        job("Plan", "success"),
        job("Fix (7)", "success"),
        job("Fix (8)", "skipped"),
      ]),
    ).toBe(19);
    expect(
      budgetLeft(Array.from({ length: 25 }, () => job("Fix (7)", "failure"))),
    ).toBe(0);
  });

  it("keeps the tasks that fit", () => {
    const tasks: Task[] = [1, 2, 3].map((number) => ({
      kind: "conflict",
      number,
      branch: "b",
      claude: true,
    }));
    expect(withinBudget(tasks, 2).map((t) => t.number)).toEqual([1, 2]);
    expect(withinBudget(tasks, 0)).toEqual([]);
  });
});
