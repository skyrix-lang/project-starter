import { describe, expect, it } from "vitest";
import {
  budgetLeft,
  failureText,
  manifestChanges,
  onlyGenerated,
  nightlyNeedsFix,
  taskFor,
  tries,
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
  retries: 0,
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

describe("a try the infrastructure stopped", () => {
  const failures = [{ name: CHECKS, log: "error TS2322" }];

  it("is counted apart from the attempts, from the workflow's comments", () => {
    expect(
      tries([
        "<!-- bot-fix attempt -->\nBot fix (red): refused: yarn verify fails.",
        "<!-- bot-fix retry -->\nBot fix (red): the push was refused: the branch moved since the plan.",
        "<!-- bot-fix retry -->\nBot fix (red): fetching the repository failed (see the run).",
        "A person's comment quoting <!-- bot-fix attempt --> counts for nothing.",
      ]),
    ).toEqual({ attempts: 1, retries: 2 });
  });

  it("leaves the fix tried again until the 5th", () => {
    expect(plan({ failures, retries: 4 })).toMatchObject({ kind: "red" });
  });

  it("stops after 5, so a lasting breakage doesn't spend the daily budget", () => {
    expect(plan({ failures, retries: 5 })).toBe(
      "5 tries stopped by the infrastructure: a person takes over",
    );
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

  it("sees the nightly hold in the check's annotations when its log can't be read", () => {
    const annotations = [
      "Process completed with exit code 1.",
      "The nightly is red (#54): this pull request waits until it's fixed.",
    ];
    expect(plan({ failures: failing(failureText(annotations, "")) })).toBe(
      "held by the red nightly",
    );
  });

  it("still reads the log when the annotations couldn't be read", () => {
    expect(
      plan({
        failures: failing(
          failureText([], "::error::The nightly is red (#54): waits"),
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
      manifests: [],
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
    "playwright.config.ts",
    "vitest.config.ts",
    "apps/web/vitest.setup-dom.ts",
    ".nvmrc",
    ".mcp.json",
    ".editorconfig",
  ])("holds a change to %s for a person", (path) => {
    expect(judge({ touched: ["apps/bff/src/app.ts", path] })).toMatchObject({
      result: "held",
    });
  });

  it("holds a change to a package.json", () => {
    expect(
      judge({
        touched: ["apps/web/package.json"],
        manifests: ["apps/web/package.json (scripts)"],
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

describe("manifestChanges", () => {
  const before = {
    name: "x",
    version: "1.0.0",
    scripts: { check: "tsc" },
    dependencies: { hono: "^4.6.0" },
  };

  it("lets a version change through, nothing else", () => {
    expect(manifestChanges({ ...before, version: "1.1.0" }, before)).toEqual(
      [],
    );
    expect(
      manifestChanges({ ...before, scripts: { check: "true" } }, before),
    ).toEqual(["scripts"]);
    expect(
      manifestChanges(
        { ...before, dependencies: { hono: "^4.6.0", "left-pad": "^1.0.0" } },
        before,
      ),
    ).toEqual(["dependencies.left-pad"]);
    expect(
      manifestChanges({ ...before, resolutions: { tar: "^8.0.2" } }, before),
    ).toEqual(["resolutions"]);
    expect(
      manifestChanges({ ...before, packageManager: "yarn@9.9.9" }, before),
    ).toEqual(["packageManager"]);
  });

  it("takes after a merge what the branch or main had, but not a new value", () => {
    const branch = { ...before, dependencies: { hono: "^4.7.0" } };
    const main = { ...before, devDependencies: { oxfmt: "^0.80.0" } };
    const merged = {
      ...before,
      dependencies: { hono: "^4.7.0" },
      devDependencies: { oxfmt: "^0.80.0" },
    };
    expect(manifestChanges(merged, branch, main)).toEqual([]);
    expect(
      manifestChanges(
        { ...merged, dependencies: { hono: "^4.7.0", evil: "^1.0.0" } },
        branch,
        main,
      ),
    ).toEqual(["dependencies.evil"]);
  });

  it("holds a manifest it can't read", () => {
    expect(manifestChanges(undefined, before)).toEqual([
      "package.json (unreadable)",
    ]);
  });
});

describe("onlyGenerated", () => {
  it("is the whole fix when every change is in the generated client", () => {
    expect(
      onlyGenerated([
        "packages/api/src/generated/api.ts",
        "packages/api/src/generated/new.ts",
      ]),
    ).toBe(true);
  });

  it("isn't when nothing changed or anything else did", () => {
    expect(onlyGenerated([])).toBe(false);
    expect(
      onlyGenerated([
        "packages/api/src/generated/api.ts",
        "apps/bff/src/app.ts",
      ]),
    ).toBe(false);
  });
});
