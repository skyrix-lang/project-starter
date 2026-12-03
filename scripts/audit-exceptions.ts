// yarn audit:exceptions [--write] [--plan <file>]
//
// keeps the audit green without a person when a flaw's fix is too new to
// install (docs/specs/automated-maintenance.md, step 2). it runs the audit
// without the exceptions it manages, then, for each advisory:
//
// - critical, in a package that ships (bundled into the bff or the web app),
//   and the fix has npm provenance: upgrade now, letting that one version past
//   npmMinimalAgeGate (npmPreapprovedPackages), and say so in an issue;
// - otherwise, a fix younger than the gate: an exception until the day after
//   the fix turns 7 days old, and an issue if the package ships;
// - a fix old enough: upgrade (yarn up -R, or a resolution when a parent
//   pins an older major);
// - no fix: nothing, the nightly stays red for a person.
//
// exceptions live in audit-exceptions.json; the block between the markers in
// .yarnrc.yml is written from it. without --write it only prints the plan.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const DAY = 24 * 60 * 60 * 1000;
export const MINIMUM_AGE_DAYS = 7;
export const EXCEPTIONS_FILE = "audit-exceptions.json";
export const BLOCK_START =
  "# audit exceptions: written from audit-exceptions.json by scripts/audit-exceptions.ts, don't edit";
export const BLOCK_END = "# end of audit exceptions";

export interface Advisory {
  id: number;
  package: string;
  title: string;
  url: string;
  severity: string;
  vulnerable: string;
  treeVersions: string[];
}

export interface Release {
  version: string;
  /** when it was published, as an iso date */
  time: string;
  /** built and attested by the package's own ci (npm provenance) */
  provenance: boolean;
}

export interface Exception {
  id: number;
  package: string;
  url: string;
  /** the version that fixes it, once old enough to install */
  fixedVersion: string;
  /** yyyy-mm-dd: removed on that day, and the package upgraded */
  until: string;
  ships: boolean;
  /** added by a person (a flaw with no fix, accepted): kept until `until` */
  manual?: boolean;
  /** why a person accepted it */
  reason?: string;
}

export interface Upgrade {
  package: string;
  version: string;
  /** allowed past the age gate: a critical fix with provenance */
  preapproved: boolean;
  advisories: number[];
}

export interface Plan {
  exceptions: Exception[];
  upgrades: Upgrade[];
  /** advisories with no fixed version: a person decides */
  unfixable: Advisory[];
  /** new reasons to tell the owner: an exception on a shipped package, or the gate bypassed */
  notices: { title: string; body: string }[];
}

/** the advisories in `yarn npm audit --json` output (one json object per line). */
export function parseAudit(output: string): Advisory[] {
  return output
    .split("\n")
    .filter((line) => line.trim().startsWith("{"))
    .map((line) => {
      const { value, children } = JSON.parse(line) as {
        value: string;
        children: Record<string, unknown>;
      };
      return {
        id: Number(children.ID),
        package: value,
        title: String(children.Issue),
        url: String(children.URL),
        severity: String(children.Severity).toLowerCase(),
        vulnerable: String(children["Vulnerable Versions"]),
        treeVersions: (children["Tree Versions"] as string[] | undefined) ?? [],
      };
    });
}

type Version = [number, number, number];

function parseVersion(text: string): Version | undefined {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(text.trim());
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

export function compareVersions(a: string, b: string): number {
  const [x, y] = [parseVersion(a), parseVersion(b)];
  if (!x || !y) return a.localeCompare(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
}

/**
 * whether a version is in an advisory's range: comparators (`>=1.2.0 <2`)
 * joined by spaces mean all of them, `||` means either. enough for the
 * ranges advisories use; an unreadable range counts as matching, so it never
 * hides a flaw.
 */
export function inRange(version: string, range: string): boolean {
  if (!parseVersion(version)) return true;
  return range.split("||").some((alternative) =>
    alternative
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .every((comparator) => {
        if (comparator === "*") return true;
        const match = /^(>=|<=|>|<|=)?(.+)$/.exec(comparator);
        if (!match || !parseVersion(match[2]!)) return true;
        const order = compareVersions(version, match[2]!);
        switch (match[1]) {
          case ">=":
            return order >= 0;
          case "<=":
            return order <= 0;
          case ">":
            return order > 0;
          case "<":
            return order < 0;
          default:
            return order === 0;
        }
      }),
  );
}

/** the lowest stable release above what's installed that isn't affected. */
export function fixFor(
  advisory: Advisory,
  releases: Release[],
): Release | undefined {
  const installed = [...advisory.treeVersions].sort(compareVersions).at(-1);
  return releases
    .filter((release) => parseVersion(release.version))
    .filter(
      (release) =>
        !installed || compareVersions(release.version, installed) > 0,
    )
    .filter((release) => !inRange(release.version, advisory.vulnerable))
    .sort((a, b) => compareVersions(a.version, b.version))[0];
}

/** yyyy-mm-dd, utc. */
function day(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** the day after a release becomes old enough for the age gate. */
export function exceptionEnd(
  release: Release,
  minimumAgeDays = MINIMUM_AGE_DAYS,
): string {
  return day(new Date(Date.parse(release.time) + (minimumAgeDays + 1) * DAY));
}

/** what to do about each advisory today; pure, so it's tested without the network. */
export function plan(input: {
  advisories: Advisory[];
  releases: Record<string, Release[]>;
  shipping: Set<string>;
  existing: Exception[];
  today: Date;
  minimumAgeDays?: number;
}): Plan {
  const minimumAge = (input.minimumAgeDays ?? MINIMUM_AGE_DAYS) * DAY;
  const result: Plan = {
    exceptions: [],
    upgrades: [],
    unfixable: [],
    notices: [],
  };
  const known = new Set(input.existing.map((exception) => exception.id));
  // a person's exceptions stay as they are until their day
  const manual = input.existing.filter(
    (exception) => exception.manual && exception.until > day(input.today),
  );
  result.exceptions.push(...manual);
  const accepted = new Set(manual.map((exception) => exception.id));

  const upgrade = (advisory: Advisory, fix: Release, preapproved: boolean) => {
    const found = result.upgrades.find((u) => u.package === advisory.package);
    if (!found) {
      result.upgrades.push({
        package: advisory.package,
        version: fix.version,
        preapproved,
        advisories: [advisory.id],
      });
      return;
    }
    // one upgrade per package: the highest fix any advisory needs
    if (compareVersions(fix.version, found.version) > 0)
      found.version = fix.version;
    found.preapproved ||= preapproved;
    found.advisories.push(advisory.id);
  };

  for (const advisory of input.advisories) {
    if (accepted.has(advisory.id)) continue;
    const fix = fixFor(advisory, input.releases[advisory.package] ?? []);
    if (!fix) {
      result.unfixable.push(advisory);
      continue;
    }
    const ships = input.shipping.has(advisory.package);
    const young = input.today.getTime() - Date.parse(fix.time) < minimumAge;

    if (young && advisory.severity === "critical" && ships && fix.provenance) {
      upgrade(advisory, fix, true);
      result.notices.push({
        title: `Audit: ${advisory.package} ${fix.version} installed before the age gate`,
        body: notice(
          advisory,
          fix,
          "upgraded at once: a critical flaw in a package that ships, and the fix has npm provenance. Only that version is allowed past npmMinimalAgeGate.",
        ),
      });
    } else if (young) {
      result.exceptions.push({
        id: advisory.id,
        package: advisory.package,
        url: advisory.url,
        fixedVersion: fix.version,
        until: exceptionEnd(fix, input.minimumAgeDays),
        ships,
      });
      if (ships && !known.has(advisory.id)) {
        result.notices.push({
          title: `Audit: exception for ${advisory.package} until ${exceptionEnd(fix, input.minimumAgeDays)}`,
          body: notice(
            advisory,
            fix,
            `kept as it is until the fix is ${input.minimumAgeDays ?? MINIMUM_AGE_DAYS} days old, then upgraded. The package ships in the image.`,
          ),
        });
      }
    } else {
      upgrade(advisory, fix, false);
    }
  }
  return result;
}

function notice(advisory: Advisory, fix: Release, what: string): string {
  return [
    `[${advisory.title}](${advisory.url}), ${advisory.severity}, in \`${advisory.package}\` ${advisory.treeVersions.join(", ")}.`,
    "",
    `Fixed in ${fix.version}, published ${fix.time.slice(0, 10)}${fix.provenance ? " with npm provenance" : ""}: ${what}`,
    "",
    "Opened by scripts/audit-exceptions.ts (docs/specs/automated-maintenance.md). Nothing to do unless you disagree.",
  ].join("\n");
}

/** the .yarnrc.yml block for the exceptions and preapproved versions. */
export function yarnrcBlock(
  exceptions: Exception[],
  preapproved: string[],
): string {
  const lines = [BLOCK_START];
  if (exceptions.length > 0) {
    lines.push("npmAuditIgnoreAdvisories:");
    for (const e of [...exceptions].sort((a, b) => a.id - b.id)) {
      lines.push(`  - "${e.id}" # ${e.package}, until ${e.until}`);
    }
  }
  if (preapproved.length > 0) {
    lines.push("npmPreapprovedPackages:");
    for (const p of [...preapproved].sort()) lines.push(`  - "${p}"`);
  }
  lines.push(BLOCK_END);
  return lines.join("\n");
}

/** .yarnrc.yml with its block replaced, or added at the end. */
export function withBlock(yarnrc: string, block: string): string {
  const start = yarnrc.indexOf(BLOCK_START);
  const end = yarnrc.indexOf(BLOCK_END);
  if (start >= 0 && end > start) {
    return (
      yarnrc.slice(0, start) + block + yarnrc.slice(end + BLOCK_END.length)
    );
  }
  return `${yarnrc.trimEnd()}\n\n${block}\n`;
}

interface LockEntry {
  name: string;
  version: string;
  dependencies: string[];
}

/** yarn.lock's entries by descriptor (`name@npm:^1.0.0`), with their dependencies' descriptors. */
export function parseLock(text: string): Map<string, LockEntry> {
  const entries = new Map<string, LockEntry>();
  let current: LockEntry | undefined;
  let inDependencies = false;
  for (const line of text.split("\n")) {
    if (
      /^\S/.test(line) &&
      line.endsWith(":") &&
      !line.startsWith("__metadata")
    ) {
      const keys = line.slice(0, -1).replace(/^"|"$/g, "").split(", ");
      const name = keys[0]!.slice(0, keys[0]!.indexOf("@", 1));
      current = { name, version: "", dependencies: [] };
      for (const key of keys) entries.set(key, current);
      inDependencies = false;
    } else if (/^ {2}\S/.test(line)) {
      inDependencies = /^ {2}(dependencies|optionalDependencies):$/.test(line);
      const version = /^ {2}version: "?([^"\s]+)"?$/.exec(line);
      if (version && current) current.version = version[1]!;
    } else if (inDependencies && current && /^ {4}\S/.test(line)) {
      const match = /^ {4}"?([^":]+(?::[^":]+)?)"?: "?([^"]+)"?$/.exec(line);
      if (match) current.dependencies.push(`${match[1]}@${match[2]}`);
    }
  }
  return entries;
}

/**
 * the packages that end up in the image: everything reachable from the
 * production dependencies of the given workspaces, through workspace
 * packages and yarn.lock. the bff is bundled and the web app built, so the
 * image holds nothing else (docker/Dockerfile).
 */
export function shippingPackages(input: {
  roots: string[];
  workspaces: Map<string, { dependencies: Record<string, string> }>;
  workspaceByName: Map<string, string>;
  lock: Map<string, LockEntry>;
}): Set<string> {
  const names = new Set<string>();
  const seen = new Set<string>();
  const queue: string[] = [];
  const fromWorkspace = (path: string) => {
    if (seen.has(path)) return;
    seen.add(path);
    for (const [name, range] of Object.entries(
      input.workspaces.get(path)?.dependencies ?? {},
    )) {
      if (range.startsWith("workspace:")) {
        const target = input.workspaceByName.get(name);
        if (target) fromWorkspace(target);
      } else {
        queue.push(`${name}@${range.includes(":") ? range : `npm:${range}`}`);
      }
    }
  };
  for (const root of input.roots) fromWorkspace(root);
  while (queue.length > 0) {
    const descriptor = queue.pop()!;
    if (seen.has(descriptor)) continue;
    seen.add(descriptor);
    const entry = input.lock.get(descriptor);
    if (!entry) continue;
    names.add(entry.name);
    queue.push(...entry.dependencies);
  }
  return names;
}

// what follows talks to yarn, the registry and the files; the rules above
// are what the tests cover.

function run(command: string, args: string[]): string {
  return execFileSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function readExceptions(): Exception[] {
  if (!existsSync(EXCEPTIONS_FILE)) return [];
  return (
    JSON.parse(readFileSync(EXCEPTIONS_FILE, "utf8")) as {
      exceptions: Exception[];
    }
  ).exceptions;
}

function workspaceDirectories(): string[] {
  const patterns = (
    JSON.parse(readFileSync("package.json", "utf8")) as { workspaces: string[] }
  ).workspaces;
  return patterns.flatMap((pattern) => {
    if (!pattern.endsWith("/*")) return [pattern];
    const parent = pattern.slice(0, -2);
    return readdirSync(parent)
      .map((name) => join(parent, name))
      .filter((path) => existsSync(join(path, "package.json")));
  });
}

function shippingFromRepository(): Set<string> {
  const workspaces = new Map<
    string,
    { dependencies: Record<string, string> }
  >();
  const workspaceByName = new Map<string, string>();
  for (const path of workspaceDirectories()) {
    const manifest = JSON.parse(
      readFileSync(join(path, "package.json"), "utf8"),
    ) as {
      name: string;
      dependencies?: Record<string, string>;
    };
    workspaces.set(path, { dependencies: manifest.dependencies ?? {} });
    workspaceByName.set(manifest.name, path);
  }
  return shippingPackages({
    roots: ["apps/bff", "apps/web"].filter((path) => workspaces.has(path)),
    workspaces,
    workspaceByName,
    lock: parseLock(readFileSync("yarn.lock", "utf8")),
  });
}

async function releasesOf(name: string): Promise<Release[]> {
  const response = await fetch(
    `https://registry.npmjs.org/${name.replace("/", "%2f")}`,
  );
  if (!response.ok)
    throw new Error(`The registry answered ${response.status} for ${name}.`);
  const document = (await response.json()) as {
    time: Record<string, string>;
    versions: Record<
      string,
      { dist?: { attestations?: { provenance?: unknown } } }
    >;
  };
  return Object.entries(document.versions).map(([version, data]) => ({
    version,
    time: document.time[version] ?? new Date(0).toISOString(),
    provenance: Boolean(data.dist?.attestations?.provenance),
  }));
}

/** the audit with none of this script's exceptions, so it sees what they hide. */
function auditWithoutExceptions(): string {
  const yarnrc = readFileSync(".yarnrc.yml", "utf8");
  writeFileSync(".yarnrc.yml", withBlock(yarnrc, yarnrcBlock([], [])));
  try {
    // exits 1 when it finds advisories: the output is what matters
    return spawnSync(
      "yarn",
      ["npm", "audit", "--all", "--recursive", "--severity", "high", "--json"],
      {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      },
    ).stdout;
  } finally {
    writeFileSync(".yarnrc.yml", yarnrc);
  }
}

function resolvedVersions(name: string): string[] {
  const entries = new Set(
    parseLock(readFileSync("yarn.lock", "utf8")).values(),
  );
  return [...entries]
    .filter((entry) => entry.name === name)
    .map((entry) => entry.version);
}

function apply(result: Plan): void {
  const preapproved = result.upgrades
    .filter((u) => u.preapproved)
    .map((u) => `${u.package}@${u.version}`);
  writeFileSync(
    EXCEPTIONS_FILE,
    `${JSON.stringify({ exceptions: [...result.exceptions].sort((a, b) => a.id - b.id) }, null, 2)}\n`,
  );
  writeFileSync(
    ".yarnrc.yml",
    withBlock(
      readFileSync(".yarnrc.yml", "utf8"),
      yarnrcBlock(result.exceptions, preapproved),
    ),
  );
  for (const upgrade of result.upgrades) {
    run("yarn", ["up", "-R", upgrade.package]);
    if (
      resolvedVersions(upgrade.package).some(
        (v) => compareVersions(v, upgrade.version) < 0,
      )
    ) {
      // a parent pins an older range (node-gyp and tar 7): force the fix
      const manifest = JSON.parse(readFileSync("package.json", "utf8")) as {
        resolutions?: Record<string, string>;
      };
      manifest.resolutions = {
        ...manifest.resolutions,
        [upgrade.package]: `^${upgrade.version}`,
      };
      writeFileSync("package.json", `${JSON.stringify(manifest, null, 2)}\n`);
      run("yarn", ["install"]);
    }
  }
}

async function main(argv: string[]): Promise<void> {
  const write = argv.includes("--write");
  const planFile = argv.includes("--plan")
    ? argv[argv.indexOf("--plan") + 1]
    : undefined;
  const advisories = parseAudit(auditWithoutExceptions());
  const releases: Record<string, Release[]> = {};
  for (const name of new Set(advisories.map((a) => a.package)))
    releases[name] = await releasesOf(name);
  const result = plan({
    advisories,
    releases,
    shipping: shippingFromRepository(),
    existing: readExceptions(),
    today: new Date(),
  });
  for (const e of result.exceptions)
    console.log(
      `Exception: ${e.id} in ${e.package} until ${e.until} (fix ${e.fixedVersion}${e.ships ? ", ships" : ""}).`,
    );
  for (const u of result.upgrades)
    console.log(
      `Upgrade: ${u.package} to ${u.version}${u.preapproved ? " (before the age gate)" : ""}.`,
    );
  for (const a of result.unfixable)
    console.log(`No fix: ${a.id} in ${a.package} (${a.url}).`);
  if (planFile) writeFileSync(planFile, `${JSON.stringify(result, null, 2)}\n`);
  if (write) apply(result);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main(process.argv.slice(2));
}
