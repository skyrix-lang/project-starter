import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BLOCK_END,
  BLOCK_START,
  fixFor,
  inRange,
  normalizeRepository,
  parseAudit,
  parseLock,
  plan,
  problems,
  readRecord,
  shippingPackages,
  trustedEarly,
  withBlock,
  yarnrcBlock,
  type Advisory,
  type AuditRecord,
  type Exception,
  type Release,
} from "./audit-exceptions";

const today = new Date("2026-12-02T12:00:00Z");
const daysAgo = (days: number) =>
  new Date(today.getTime() - days * 86_400_000).toISOString();
const REPO = "github.com/isaacs/node-tar";

const advisory = (overrides: Partial<Advisory> = {}): Advisory => ({
  id: 1,
  package: "tar",
  title: "Symlink escape",
  url: "https://github.com/advisories/GHSA-test",
  severity: "high",
  vulnerable: "<8.0.0",
  treeVersions: ["7.5.22"],
  ...overrides,
});

const release = (
  version: string,
  age: number,
  provenance = false,
  repository = REPO,
): Release => ({
  version,
  time: daysAgo(age),
  provenance,
  repository,
});

const exception = (overrides: Partial<Exception> = {}): Exception => ({
  id: 1,
  package: "tar",
  url: "",
  fixedVersion: "8.0.0",
  until: "2026-12-07",
  ships: true,
  ...overrides,
});

const none: AuditRecord = { exceptions: [], preapproved: [] };

const decide = (
  overrides: {
    advisory?: Partial<Advisory>;
    releases?: Release[];
    ships?: boolean;
    existing?: AuditRecord;
  } = {},
) =>
  plan({
    advisories: [advisory(overrides.advisory)],
    releases: {
      tar: overrides.releases ?? [release("7.5.22", 30), release("8.0.0", 3)],
    },
    shipping: new Set(overrides.ships ? ["tar"] : []),
    existing: overrides.existing ?? none,
    today,
  });

// a fix with provenance, from the repository that published the release before it
const trusted = [release("7.5.22", 30, true), release("8.0.0", 1, true)];

describe("parseAudit", () => {
  it("reads yarn npm audit's json lines", () => {
    const line = JSON.stringify({
      value: "tar",
      children: {
        ID: 1251052,
        Issue: "UnpackSync never completes",
        URL: "https://github.com/advisories/GHSA-25mm-r35j-6hgm",
        Severity: "high",
        "Vulnerable Versions": ">=7.5.22 <8.0.0",
        "Tree Versions": ["7.5.22"],
        Dependents: ["node-gyp@npm:13.1.0"],
      },
    });
    expect(parseAudit(`${line}\n\n`)).toEqual([
      {
        id: 1251052,
        package: "tar",
        title: "UnpackSync never completes",
        url: "https://github.com/advisories/GHSA-25mm-r35j-6hgm",
        severity: "high",
        vulnerable: ">=7.5.22 <8.0.0",
        treeVersions: ["7.5.22"],
      },
    ]);
  });

  it("stops on anything that isn't an advisory, rather than seeing none", () => {
    expect(() =>
      parseAudit('{"type":"error","message":"registry down"}'),
    ).toThrow(/isn't an advisory/);
    expect(() => parseAudit("Internal Error")).toThrow(/isn't JSON/);
  });
});

describe("inRange", () => {
  it.each([
    ["7.5.22", ">=7.5.22 <8.0.0", true],
    ["8.0.0", ">=7.5.22 <8.0.0", false],
    ["7.5.21", ">=7.5.22 <8.0.0", false],
    ["7.0.6", ">= 7.0.0 < 7.1.0", true],
    ["7.1.0", ">= 7.0.0 < 7.1.0", false],
    ["8.1.0", "<8.0.2 || >=8.1.0 <8.1.1", true],
    ["8.0.5", "<8.0.2 || >=8.1.0 <8.1.1", false],
  ])("%s in %s: %s", (version, range, expected) => {
    expect(inRange(version, range)).toBe(expected);
  });

  it.each(["1.0.0 - 2.0.0", "~1.2", "1.2", "^7", "weird"])(
    "counts %s as matching every version, so it never hides a flaw",
    (range) => {
      expect(inRange("3.0.0", range)).toBe(true);
    },
  );
});

describe("fixFor", () => {
  it("takes the lowest stable release above the installed one that isn't affected", () => {
    const releases = [
      release("7.5.24", 10),
      release("8.0.0-rc.1", 9),
      release("8.0.2", 4),
      release("8.0.0", 5),
    ];
    expect(fixFor(advisory(), releases)?.version).toBe("8.0.0");
  });

  it("skips deprecated releases", () => {
    const releases = [
      { ...release("8.0.0", 5), deprecated: true },
      release("8.0.1", 4),
    ];
    expect(fixFor(advisory(), releases)?.version).toBe("8.0.1");
  });

  it("finds nothing when every release is affected", () => {
    expect(
      fixFor(advisory({ vulnerable: "*" }), [release("8.0.0", 3)]),
    ).toBeUndefined();
  });
});

describe("trustedEarly", () => {
  it("trusts a fix with provenance from the same repository as the last release past the gate", () => {
    expect(trustedEarly(trusted[1]!, trusted, today)).toBe(true);
  });

  it.each([
    ["without provenance", [release("7.5.22", 30, true), release("8.0.0", 1)]],
    [
      "when the release before had none",
      [release("7.5.22", 30), release("8.0.0", 1, true)],
    ],
    [
      "from another repository, as a stolen token would publish",
      [
        release("7.5.22", 30, true),
        release("8.0.0", 1, true, "github.com/attacker/tar"),
      ],
    ],
    [
      "when the release before it is fresh too, as a stolen token can publish two in a row",
      [
        release("7.5.22", 30, true),
        release("7.5.99", 2, true, "github.com/attacker/tar"),
        release("8.0.0", 1, true, "github.com/attacker/tar"),
      ],
    ],
  ])("doesn't trust it %s", (_, releases) => {
    expect(trustedEarly(releases.at(-1)!, releases, today)).toBe(false);
  });
});

describe("normalizeRepository", () => {
  it.each([
    ["git+https://github.com/isaacs/node-tar.git", REPO],
    [{ type: "git", url: "https://github.com/Isaacs/Node-Tar" }, REPO],
    ["github:isaacs/node-tar", REPO],
    ["https://gitlab.com/x/y", undefined],
  ])("%j", (value, expected) => {
    expect(normalizeRepository(value)).toBe(expected);
  });
});

describe("plan", () => {
  it("adds an exception until the day after the fix is 7 days old", () => {
    const result = decide();
    expect(result.exceptions).toEqual([
      exception({
        ships: false,
        url: "https://github.com/advisories/GHSA-test",
      }),
    ]);
    expect(result.upgrades).toEqual([]);
    expect(result.notices).toEqual([]);
  });

  it("tells the owner once when the package ships", () => {
    expect(decide({ ships: true }).notices).toHaveLength(1);
    expect(
      decide({
        ships: true,
        existing: { exceptions: [exception()], preapproved: [] },
      }).notices,
    ).toHaveLength(0);
  });

  it("upgrades when the fix is old enough, which ends the exception", () => {
    const result = decide({
      releases: [release("8.0.0", 8)],
      existing: { exceptions: [exception()], preapproved: [] },
    });
    expect(result.exceptions).toEqual([]);
    expect(result.ended).toEqual([exception()]);
    expect(result.upgrades).toEqual([
      {
        package: "tar",
        version: "8.0.0",
        preapproved: false,
        advisories: [1],
        vulnerable: ["<8.0.0"],
      },
    ]);
  });

  it("upgrades at once a critical flaw in a package that ships, when the fix is trusted", () => {
    const result = decide({
      advisory: { severity: "critical" },
      releases: trusted,
      ships: true,
    });
    expect(result.upgrades).toEqual([
      {
        package: "tar",
        version: "8.0.0",
        preapproved: true,
        advisories: [1],
        vulnerable: ["<8.0.0"],
      },
    ]);
    expect(result.preapproved).toEqual([
      { package: "tar", version: "8.0.0", until: "2026-12-09" },
    ]);
    expect(result.exceptions).toEqual([]);
    expect(result.notices.map((n) => n.title)).toEqual([
      "Audit: tar 8.0.0 installed before the age gate",
    ]);
  });

  it.each([
    [
      "when the fix isn't trusted",
      {
        advisory: { severity: "critical" },
        releases: [release("7.5.22", 30), release("8.0.0", 1, true)],
        ships: true,
      },
    ],
    [
      "when it doesn't ship",
      { advisory: { severity: "critical" }, releases: trusted, ships: false },
    ],
    [
      "when it isn't critical",
      { advisory: { severity: "high" }, releases: trusted, ships: true },
    ],
  ])("falls back to an exception %s", (_, overrides) => {
    const result = decide(overrides);
    expect(result.upgrades).toEqual([]);
    expect(result.preapproved).toEqual([]);
    expect(result.exceptions).toHaveLength(1);
  });

  it("tells once per package about an early upgrade, for the version it ends on", () => {
    const result = plan({
      advisories: [
        advisory({ id: 1, severity: "critical" }),
        advisory({ id: 2, severity: "critical", vulnerable: "<8.0.1" }),
      ],
      releases: {
        tar: [
          release("7.5.22", 30, true),
          release("8.0.0", 2, true),
          release("8.0.1", 1, true),
        ],
      },
      shipping: new Set(["tar"]),
      existing: none,
      today,
    });
    expect(result.notices.map((n) => n.title)).toEqual([
      "Audit: tar 8.0.1 installed before the age gate",
    ]);
  });

  it("keeps a preapproved version until it's old enough, then drops it", () => {
    const existing = {
      exceptions: [],
      preapproved: [{ package: "tar", version: "8.0.0", until: "2026-12-05" }],
    };
    const input = {
      advisories: [],
      releases: {},
      shipping: new Set<string>(),
      existing,
    };
    expect(plan({ ...input, today }).preapproved).toHaveLength(1);
    expect(
      plan({ ...input, today: new Date("2026-12-05T01:00:00Z") }).preapproved,
    ).toEqual([]);
  });

  it("leaves a flaw with no fix to a person", () => {
    const result = decide({ advisory: { vulnerable: "*" } });
    expect(result.unfixable).toHaveLength(1);
    expect(result.exceptions).toEqual([]);
    expect(result.upgrades).toEqual([]);
  });

  describe("a person's exception", () => {
    const accepted = exception({
      fixedVersion: "",
      until: "2026-12-20",
      manual: true,
      reason: "No fix yet; tar never runs here.",
    });

    it("stays until its day while there's no fix, then ends", () => {
      const before = decide({
        advisory: { vulnerable: "*" },
        existing: { exceptions: [accepted], preapproved: [] },
      });
      expect(before.exceptions).toEqual([accepted]);
      expect(before.unfixable).toEqual([]);
      const after = plan({
        advisories: [advisory({ vulnerable: "*" })],
        releases: { tar: [] },
        shipping: new Set(),
        existing: { exceptions: [accepted], preapproved: [] },
        today: new Date("2026-12-20T08:00:00Z"),
      });
      expect(after.exceptions).toEqual([]);
      expect(after.unfixable).toHaveLength(1);
    });

    it("gives way to a fix once the fix is old enough", () => {
      const result = decide({
        releases: [release("8.0.0", 10)],
        existing: { exceptions: [accepted], preapproved: [] },
      });
      expect(result.exceptions).toEqual([]);
      expect(result.ended).toEqual([accepted]);
      expect(result.upgrades.map((u) => u.version)).toEqual(["8.0.0"]);
    });
  });

  it("upgrades a package once, to the highest fix its advisories need", () => {
    const result = plan({
      advisories: [
        advisory({ id: 1 }),
        advisory({ id: 2, vulnerable: "<8.0.2" }),
      ],
      releases: { tar: [release("8.0.0", 9), release("8.0.2", 8)] },
      shipping: new Set(),
      existing: none,
      today,
    });
    expect(result.upgrades).toEqual([
      {
        package: "tar",
        version: "8.0.2",
        preapproved: false,
        advisories: [1, 2],
        vulnerable: ["<8.0.0", "<8.0.2"],
      },
    ]);
  });
});

describe(".yarnrc.yml block", () => {
  const record: AuditRecord = {
    exceptions: [exception({ id: 7, ships: false })],
    preapproved: [{ package: "tar", version: "8.0.5", until: "2026-12-09" }],
  };

  it("lists the exceptions and the preapproved versions between its markers", () => {
    expect(yarnrcBlock(record)).toBe(
      [
        BLOCK_START,
        "npmAuditIgnoreAdvisories:",
        '  - "7" # tar, until 2026-12-07',
        "npmPreapprovedPackages:",
        '  - "tar@8.0.5" # until 2026-12-09',
        BLOCK_END,
      ].join("\n"),
    );
  });

  it("is added at the end, then replaced in place", () => {
    const first = withBlock("enableScripts: false\n", yarnrcBlock(record));
    expect(first).toBe(`enableScripts: false\n\n${yarnrcBlock(record)}\n`);
    expect(withBlock(first, yarnrcBlock(none))).toBe(
      `enableScripts: false\n\n${BLOCK_START}\n${BLOCK_END}\n`,
    );
  });

  it("refuses a damaged block rather than adding a second one", () => {
    expect(() =>
      withBlock(
        `a: 1\n${BLOCK_START}\nnpmAuditIgnoreAdvisories:\n`,
        yarnrcBlock(none),
      ),
    ).toThrow(/damaged/);
  });
});

describe("problems (yarn audit:exceptions --check, in the nightly)", () => {
  const record: AuditRecord = { exceptions: [exception()], preapproved: [] };
  const yarnrc = withBlock("enableScripts: false\n", yarnrcBlock(record));

  it("finds none when the block matches the record and nothing has ended", () => {
    expect(problems(yarnrc, record, today)).toEqual([]);
  });

  it("fails the day after its last day, even if the script never runs again", () => {
    expect(problems(yarnrc, record, new Date("2026-12-07T23:59:00Z"))).toEqual(
      [],
    );
    expect(problems(yarnrc, record, new Date("2026-12-08T00:30:00Z"))).toEqual([
      "The exception for 1 in tar ended on 2026-12-07.",
    ]);
  });

  it("leaves the workflow time to upgrade a fix published late in the day", () => {
    // published 2026-11-29 at 23:00: its exception lasts until 2026-12-07
    const late = {
      version: "8.0.0",
      time: "2026-11-29T23:00:00Z",
      provenance: false,
    };
    const input = {
      advisories: [advisory()],
      releases: { tar: [late] },
      shipping: new Set<string>(),
    };
    const first = plan({
      ...input,
      existing: none,
      today: new Date("2026-11-30T21:17:00Z"),
    });
    expect(first.exceptions.map((e) => e.until)).toEqual(["2026-12-07"]);
    const kept = { exceptions: first.exceptions, preapproved: [] };
    const block = withBlock("enableScripts: false\n", yarnrcBlock(kept));
    // the nightly before the workflow on the last day: still green
    expect(problems(block, kept, new Date("2026-12-07T00:13:00Z"))).toEqual([]);
    // the workflow that evening: the fix is 7 days old, so it upgrades
    const last = plan({
      ...input,
      existing: kept,
      today: new Date("2026-12-07T21:17:00Z"),
    });
    expect(last.exceptions).toEqual([]);
    expect(last.upgrades.map((u) => u.version)).toEqual(["8.0.0"]);
  });

  it("fails when the block disagrees with the record", () => {
    expect(problems(yarnrc, none, today)).toEqual([
      ".yarnrc.yml's block doesn't match audit-exceptions.json: run yarn audit:exceptions --write.",
    ]);
  });

  it("fails on an exception added by hand outside the block", () => {
    expect(
      problems(`npmAuditIgnoreAdvisories:\n  - "9"\n${yarnrc}`, record, today),
    ).toEqual([
      "npmAuditIgnoreAdvisories is set outside the block in .yarnrc.yml: put the entry in audit-exceptions.json instead.",
    ]);
  });

  it("reads a record without preapproved versions", () => {
    expect(readRecord('{"exceptions":[]}')).toEqual(none);
    expect(readRecord(undefined)).toEqual(none);
  });
});

describe("shippingPackages", () => {
  const lock = parseLock(
    [
      "__metadata:",
      "  version: 8",
      "",
      '"hono@npm:^4.0.0, hono@npm:^4.1.0":',
      "  version: 4.6.0",
      "  dependencies:",
      '    "@hono/node-server": "npm:^1.0.0"',
      "",
      '"@hono/node-server@npm:^1.0.0":',
      "  version: 1.2.0",
      "",
      '"vitest@npm:^5.0.0":',
      "  version: 5.1.0",
      "  dependencies:",
      '    tar: "npm:^7.5.7"',
      "",
    ].join("\n"),
  );

  it("reads versions and dependencies from yarn.lock", () => {
    expect(lock.get("hono@npm:^4.1.0")).toEqual({
      name: "hono",
      version: "4.6.0",
      dependencies: ["@hono/node-server@npm:^1.0.0"],
    });
  });

  it("follows production dependencies through workspaces and the lock file", () => {
    const shipping = shippingPackages({
      roots: ["apps/bff"],
      workspaces: new Map<string, { dependencies: Record<string, string> }>([
        [
          "apps/bff",
          { dependencies: { "@booking/core": "workspace:^", hono: "^4.1.0" } },
        ],
        ["packages/core", { dependencies: {} }],
      ]),
      workspaceByName: new Map([["@booking/core", "packages/core"]]),
      lock,
    });
    expect([...shipping].sort()).toEqual(["@hono/node-server", "hono"]);
  });

  it("finds the bff's real dependencies, not the tools", () => {
    const workspaces = new Map<
      string,
      { dependencies: Record<string, string> }
    >();
    const workspaceByName = new Map<string, string>();
    for (const parent of ["apps", "packages"]) {
      for (const name of readdirSync(parent)) {
        const manifest = JSON.parse(
          readFileSync(join(parent, name, "package.json"), "utf8"),
        ) as {
          name: string;
          dependencies?: Record<string, string>;
        };
        workspaces.set(join(parent, name), {
          dependencies: manifest.dependencies ?? {},
        });
        workspaceByName.set(manifest.name, join(parent, name));
      }
    }
    const shipping = shippingPackages({
      roots: ["apps/bff", "apps/web"],
      workspaces,
      workspaceByName,
      lock: parseLock(readFileSync("yarn.lock", "utf8")),
    });
    expect(shipping.has("hono")).toBe(true);
    expect(shipping.has("react")).toBe(true);
    expect(shipping.has("vitest")).toBe(false);
    expect(shipping.has("tar")).toBe(false);
  });
});

it("keeps this repository's record and .yarnrc.yml in step", () => {
  const record = readRecord(readFileSync("audit-exceptions.json", "utf8"));
  expect(
    problems(readFileSync(".yarnrc.yml", "utf8"), record, new Date(0)),
  ).toEqual([]);
});
