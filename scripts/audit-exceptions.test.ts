import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BLOCK_END,
  BLOCK_START,
  fixFor,
  inRange,
  parseAudit,
  parseLock,
  plan,
  shippingPackages,
  withBlock,
  yarnrcBlock,
  type Advisory,
  type Release,
} from "./audit-exceptions";

const today = new Date("2026-12-02T12:00:00Z");
const daysAgo = (days: number) =>
  new Date(today.getTime() - days * 86_400_000).toISOString();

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
): Release => ({
  version,
  time: daysAgo(age),
  provenance,
});

const decide = (
  overrides: {
    advisory?: Partial<Advisory>;
    releases?: Release[];
    ships?: boolean;
    existing?: number[];
  } = {},
) =>
  plan({
    advisories: [advisory(overrides.advisory)],
    releases: {
      tar: overrides.releases ?? [release("7.5.22", 30), release("8.0.0", 3)],
    },
    shipping: new Set(overrides.ships ? ["tar"] : []),
    existing: (overrides.existing ?? []).map((id) => ({
      id,
      package: "tar",
      url: "",
      fixedVersion: "8.0.0",
      until: "2026-12-07",
      ships: true,
    })),
    today,
  });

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
});

describe("inRange", () => {
  it.each([
    ["7.5.22", ">=7.5.22 <8.0.0", true],
    ["8.0.0", ">=7.5.22 <8.0.0", false],
    ["7.5.21", ">=7.5.22 <8.0.0", false],
    ["7.0.6", ">=7.0.0 <7.1.0", true],
    ["8.1.0", "<8.0.2 || >=8.1.0 <8.1.1", true],
    ["8.0.5", "<8.0.2 || >=8.1.0 <8.1.1", false],
  ])("%s in %s: %s", (version, range, expected) => {
    expect(inRange(version, range)).toBe(expected);
  });

  it("counts an unreadable range as matching, so it never hides a flaw", () => {
    expect(inRange("1.0.0", "~>weird")).toBe(true);
  });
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

  it("finds nothing when every release is affected", () => {
    expect(
      fixFor(advisory({ vulnerable: "*" }), [release("8.0.0", 3)]),
    ).toBeUndefined();
  });
});

describe("plan", () => {
  it("adds an exception until the day after the fix is 7 days old", () => {
    const result = decide();
    expect(result.exceptions).toEqual([
      expect.objectContaining({
        id: 1,
        package: "tar",
        fixedVersion: "8.0.0",
        until: "2026-12-07",
        ships: false,
      }),
    ]);
    expect(result.upgrades).toEqual([]);
    expect(result.notices).toEqual([]);
  });

  it("tells the owner once when the package ships", () => {
    expect(decide({ ships: true }).notices).toHaveLength(1);
    expect(decide({ ships: true, existing: [1] }).notices).toHaveLength(0);
  });

  it("upgrades when the fix is old enough, which also ends an expired exception", () => {
    const result = decide({ releases: [release("8.0.0", 8)], existing: [1] });
    expect(result.exceptions).toEqual([]);
    expect(result.upgrades).toEqual([
      { package: "tar", version: "8.0.0", preapproved: false, advisories: [1] },
    ]);
  });

  it("upgrades at once a critical flaw in a package that ships, when the fix has provenance", () => {
    const result = decide({
      advisory: { severity: "critical" },
      releases: [release("8.0.0", 1, true)],
      ships: true,
    });
    expect(result.upgrades).toEqual([
      { package: "tar", version: "8.0.0", preapproved: true, advisories: [1] },
    ]);
    expect(result.exceptions).toEqual([]);
    expect(result.notices[0]?.title).toContain("before the age gate");
  });

  it.each([
    [
      "without provenance",
      {
        advisory: { severity: "critical" },
        releases: [release("8.0.0", 1)],
        ships: true,
      },
    ],
    [
      "when it doesn't ship",
      {
        advisory: { severity: "critical" },
        releases: [release("8.0.0", 1, true)],
        ships: false,
      },
    ],
    [
      "when it isn't critical",
      {
        advisory: { severity: "high" },
        releases: [release("8.0.0", 1, true)],
        ships: true,
      },
    ],
  ])("falls back to an exception %s", (_, overrides) => {
    const result = decide(overrides);
    expect(result.upgrades).toEqual([]);
    expect(result.exceptions).toHaveLength(1);
  });

  it("keeps a person's exception until its day, then forgets it", () => {
    const accepted = {
      id: 1,
      package: "tar",
      url: "",
      fixedVersion: "",
      until: "2026-12-10",
      ships: false,
      manual: true,
      reason: "No fix yet; tar never runs here.",
    };
    const input = {
      advisories: [advisory({ vulnerable: "*" })],
      releases: { tar: [release("8.0.0", 3)] },
      shipping: new Set<string>(),
      existing: [accepted],
    };
    const before = plan({ ...input, today });
    expect(before.exceptions).toEqual([accepted]);
    expect(before.unfixable).toEqual([]);
    const after = plan({ ...input, today: new Date("2026-12-10T08:00:00Z") });
    expect(after.exceptions).toEqual([]);
    expect(after.unfixable).toHaveLength(1);
  });

  it("leaves a flaw with no fix to a person", () => {
    const result = decide({ advisory: { vulnerable: "*" } });
    expect(result.unfixable).toHaveLength(1);
    expect(result.exceptions).toEqual([]);
    expect(result.upgrades).toEqual([]);
  });

  it("upgrades a package once, to the highest fix its advisories need", () => {
    const result = plan({
      advisories: [
        advisory({ id: 1 }),
        advisory({ id: 2, vulnerable: "<8.0.2" }),
      ],
      releases: { tar: [release("8.0.0", 9), release("8.0.2", 8)] },
      shipping: new Set(),
      existing: [],
      today,
    });
    expect(result.upgrades).toEqual([
      {
        package: "tar",
        version: "8.0.2",
        preapproved: false,
        advisories: [1, 2],
      },
    ]);
  });
});

describe(".yarnrc.yml block", () => {
  const exception = {
    id: 7,
    package: "tar",
    url: "",
    fixedVersion: "8.0.0",
    until: "2026-12-07",
    ships: false,
  };

  it("lists the exceptions and the preapproved versions between its markers", () => {
    expect(yarnrcBlock([exception], ["tar@8.0.5"])).toBe(
      [
        BLOCK_START,
        "npmAuditIgnoreAdvisories:",
        '  - "7" # tar, until 2026-12-07',
        "npmPreapprovedPackages:",
        '  - "tar@8.0.5"',
        BLOCK_END,
      ].join("\n"),
    );
  });

  it("is added at the end, then replaced in place", () => {
    const first = withBlock(
      "enableScripts: false\n",
      yarnrcBlock([exception], []),
    );
    expect(first).toBe(
      `enableScripts: false\n\n${yarnrcBlock([exception], [])}\n`,
    );
    expect(withBlock(first, yarnrcBlock([], []))).toBe(
      `enableScripts: false\n\n${BLOCK_START}\n${BLOCK_END}\n`,
    );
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
