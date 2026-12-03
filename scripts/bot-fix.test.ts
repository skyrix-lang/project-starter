import { describe, expect, it } from "vitest";
import {
  budgetLeft,
  nightlyNeedsFix,
  taskFor,
  verdict,
  withinBudget,
  type BotPullRequest,
  type Task,
} from "./bot-fix";

const repository = "skyrix-lang/project-starter";
const botLogin = "skyrix-maintenance-bot[bot]";
const CHECKS = "Format, types, lint, boundaries, API contract and unit tests";

const pr = (overrides: Partial<BotPullRequest> = {}): BotPullRequest => ({
  number: 7,
  headRef: "renovate/npm-minor-patch",
  headSha: "abc",
  headRepository: repository,
  author: "renovate[bot]",
  commitAuthors: ["renovate[bot]"],
  labels: [],
  mergeable: true,
  attempts: 0,
  failures: [],
  ...overrides,
});

const plan = (overrides: Partial<BotPullRequest> = {}) =>
  taskFor(pr(overrides), repository, botLogin);

describe("a conflict", () => {
  it("gets main merged in on a bot's pull request someone else committed to", () => {
    expect(
      plan({ mergeable: false, commitAuthors: ["renovate[bot]", botLogin] }),
    ).toEqual({
      kind: "conflict",
      number: 7,
      branch: "renovate/npm-minor-patch",
      sha: "abc",
    });
    expect(
      plan({
        headRef: "sync-from-starter",
        author: "skyrix-lang",
        commitAuthors: [],
        mergeable: false,
      }),
    ).toMatchObject({
      kind: "conflict",
    });
  });

  it("is left to Renovate on its own pull request, which it rebases itself", () => {
    expect(plan({ mergeable: false })).toBe("Renovate rebases it");
  });

  it("stops after 3 attempts, like any fix", () => {
    expect(
      plan({ mergeable: false, commitAuthors: [botLogin], attempts: 3 }),
    ).toBe("3 attempts already: a person takes over");
  });
});

describe("a red pull request", () => {
  const failing = (log: string) => [{ name: CHECKS, log }];

  it("gets a fix, from the run that failed", () => {
    expect(
      plan({
        failures: failing("generated doesn't match openapi.json"),
        failedRun: 42,
      }),
    ).toEqual({
      kind: "red",
      number: 7,
      branch: "renovate/npm-minor-patch",
      sha: "abc",
      run: 42,
    });
  });

  it("waits for the nightly when that's the only failure", () => {
    expect(
      plan({
        failures: failing(
          "::error::The nightly is red (#44): this pull request waits",
        ),
      }),
    ).toBe("held by the red nightly");
  });

  it("counts a log it couldn't read as a real failure", () => {
    expect(plan({ failures: failing("") })).toMatchObject({ kind: "red" });
  });

  it("isn't touched when held, when a person pushed to it, or after 3 attempts", () => {
    const failures = failing("broken");
    expect(plan({ failures, labels: ["hold"] })).toBe("labelled hold");
    expect(
      plan({ failures, commitAuthors: ["renovate[bot]", "someone"] }),
    ).toContain("someone");
    expect(plan({ failures, attempts: 3 })).toContain("a person takes over");
  });

  it("has nothing to fix when nothing failed", () => {
    expect(plan()).toBe("nothing to fix");
  });
});

describe("a red nightly", () => {
  it("gets a fix only when the code failed", () => {
    expect(nightlyNeedsFix(["Dependency audit", "report"])).toBe(false);
    expect(nightlyNeedsFix(["deploy / deploy", "report"])).toBe(false);
    expect(nightlyNeedsFix(["Database backup", "report"])).toBe(false);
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
        job("Fix (red 7)", "success"),
        job("Fix (conflict 8)", "skipped"),
      ]),
    ).toBe(19);
    expect(
      budgetLeft(
        Array.from({ length: 25 }, () => job("Fix (red 7)", "failure")),
      ),
    ).toBe(0);
  });

  it("serves the nightly and red fixes before conflicts", () => {
    const tasks: Task[] = [
      { kind: "conflict", number: 1, branch: "a", sha: "1" },
      { kind: "red", number: 2, branch: "b", sha: "2" },
      { kind: "nightly", branch: "nightly-fix", sha: "3", run: 9 },
    ];
    expect(withinBudget(tasks, 2).map((t) => t.kind)).toEqual([
      "nightly",
      "red",
    ]);
    expect(withinBudget(tasks, 0)).toEqual([]);
  });
});

describe("the push job's verdict", () => {
  const judge = (overrides: Partial<Parameters<typeof verdict>[0]> = {}) =>
    verdict({
      touched: ["packages/api/src/generated/api.ts"],
      scriptsChanged: [],
      markers: [],
      downgraded: 0,
      foreign: [],
      ...overrides,
    });

  it("pushes a fix to ordinary files", () => {
    expect(judge()).toEqual({ result: "push" });
    expect(judge({ touched: ["apps/bff/src/app.ts", "package.json"] })).toEqual(
      { result: "push" },
    );
  });

  it.each([
    "apps/web/src/routes/index.test.tsx",
    "e2e/dashboard.spec.ts",
    "scripts/merge-when-green.ts",
    "scripts/bot-fix.ts",
    "packages/ui/vitest.config.ts",
    "apps/web/tsconfig.app.json",
    ".oxlintrc.json",
    "audit-exceptions.json",
    "coverage-minimums.json",
    "default.json",
    ".yarnrc.yml",
    ".claude/settings.json",
    "packages/db/drizzle/0000_init.sql",
    "apps/bff/scripts/export-openapi.ts",
    "packages/api/orval.config.ts",
    ".gitattributes",
  ])("holds a change to %s for a person", (path) => {
    expect(judge({ touched: ["apps/bff/src/app.ts", path] })).toMatchObject({
      result: "held",
    });
  });

  it("holds a change to a workspace's scripts", () => {
    expect(
      judge({
        touched: ["apps/web/package.json"],
        scriptsChanged: ["apps/web/package.json"],
      }),
    ).toEqual({
      result: "held",
      reason: "it changes apps/web/package.json (scripts)",
    });
  });

  it("never pushes a workflow a bot changed", () => {
    expect(judge({ touched: [".github/workflows/ci.yml"] })).toMatchObject({
      result: "unpushable",
    });
  });

  it.each([
    ["conflict markers", { markers: ["a.yml:3:<<<<<<< project"] }],
    ["a package going back", { downgraded: 2 }],
    [
      "commits that aren't the fix job's",
      { foreign: ["abc1234 by someone@example.com"] },
    ],
  ])("refuses %s", (_, overrides) => {
    expect(judge(overrides)).toMatchObject({ result: "refused" });
  });
});
