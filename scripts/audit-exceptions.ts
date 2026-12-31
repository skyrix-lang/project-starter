// yarn audit:exceptions [--write] [--plan <file>] | --check
//
// keeps the audit green without a person when a flaw's fix is too new to
// install (docs/specs/automated-maintenance.md, step 2). it runs the audit
// without the exceptions it manages, then, for each advisory:
//
// - critical, in a package that ships (bundled into the bff or the web app),
//   and the fix is trusted (npm provenance, from the same source repository
//   as the last release already past the age gate, which had provenance
//   too): upgrade now, letting
//   that one version past npmMinimalAgeGate, and say so in an issue;
// - otherwise, a fix younger than the gate: an exception until the day after
//   the fix turns 7 days old, and an issue if the package ships;
// - a fix old enough: upgrade (yarn up -R, or a resolution when a parent
//   pins a range the fix is out of);
// - no fix: nothing, the nightly stays red for a person (who can accept it
//   in audit-exceptions.json with "manual": true, a reason and an end date).
//
// audit-exceptions.json is the record; the block between the markers in
// .yarnrc.yml is written from it. without --write it only prints the plan.
// --check fails when an entry is past its day or the block disagrees with
// the record: the nightly runs it, so an exception can't outlive its day
// even if this script stops working.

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
const MANAGED_KEYS = ["npmAuditIgnoreAdvisories", "npmPreapprovedPackages"];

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
  /** built and attested by a ci (npm provenance) */
  provenance: boolean;
  /** the source repository package.json names, normalized */
  repository?: string;
  deprecated?: boolean;
}

export interface Exception {
  id: number;
  package: string;
  url: string;
  /** the version that fixes it, once old enough to install ("" if none) */
  fixedVersion: string;
  /** yyyy-mm-dd: removed on that day */
  until: string;
  ships: boolean;
  /** added by a person (a flaw with no fix, accepted): kept until `until` */
  manual?: boolean;
  /** why a person accepted it */
  reason?: string;
}

/** a version allowed past the age gate, until it's old enough not to need it. */
export interface Preapproval {
  package: string;
  version: string;
  until: string;
}

export interface AuditRecord {
  exceptions: Exception[];
  preapproved: Preapproval[];
}

export interface Upgrade {
  package: string;
  version: string;
  /** allowed past the age gate: a critical, trusted fix in a package that ships */
  preapproved: boolean;
  advisories: number[];
  /** the advisories' ranges: the upgrade isn't done while a version is in one */
  vulnerable: string[];
}

export interface Plan extends AuditRecord {
  upgrades: Upgrade[];
  /** advisories with no fixed version: a person decides */
  unfixable: Advisory[];
  /** exceptions that ended since the record was written */
  ended: Exception[];
  /** what the owner is told: an exception on a shipped package, or the gate bypassed */
  notices: { title: string; body: string }[];
}

/** the advisories in `yarn npm audit --json` output (one json object per line). */
export function parseAudit(output: string): Advisory[] {
  return output
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      let parsed: { value?: unknown; children?: Record<string, unknown> };
      try {
        parsed = JSON.parse(line) as typeof parsed;
      } catch {
        throw new Error(`The audit printed a line that isn't JSON: ${line}`);
      }
      const children = parsed.children;
      if (
        typeof parsed.value !== "string" ||
        !children ||
        children.ID === undefined
      ) {
        throw new Error(
          `The audit printed something that isn't an advisory: ${line}`,
        );
      }
      return {
        id: Number(children.ID),
        package: parsed.value,
        title: String(children.Issue),
        url: String(children.URL),
        severity: String(children.Severity).toLowerCase(),
        vulnerable: String(children["Vulnerable Versions"]),
        treeVersions: (children["Tree Versions"] as string[] | undefined) ?? [],
      };
    });
}

type Version = [number, number, number];

/** a full, stable x.y.z version; anything else (1.2, 2.0.0-rc.1) isn't one. */
function parseVersion(text: string): Version | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text.trim());
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareVersions(a: string, b: string): number {
  const [x, y] = [parseVersion(a), parseVersion(b)];
  if (!x || !y) return a.localeCompare(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
}

/**
 * whether a version is in an advisory's range: comparators (`>=1.2.0 <2.0.0`)
 * joined by spaces mean all of them, `||` means either. any other shape
 * (`1.0.0 - 2.0.0`, `~1.2`, `1.2`) makes the whole range unreadable, and an
 * unreadable range counts as matching every version: it never hides a flaw
 * or takes a vulnerable version for its fix.
 */
export function inRange(version: string, range: string): boolean {
  if (!parseVersion(version)) return true;
  const alternatives = range
    .replace(/(>=|<=|>|<|=)\s+/g, "$1")
    .split("||")
    .map((alternative) =>
      alternative
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map((comparator) =>
          comparator === "*"
            ? { operator: "*", bound: "" }
            : (() => {
                const match = /^(>=|<=|>|<|=)?(\d+\.\d+\.\d+)$/.exec(
                  comparator,
                );
                return match
                  ? { operator: match[1] ?? "=", bound: match[2]! }
                  : undefined;
              })(),
        ),
    );
  if (
    alternatives.some(
      (comparators) => comparators.length === 0 || comparators.some((c) => !c),
    )
  ) {
    return true;
  }
  return alternatives.some((comparators) =>
    comparators.every((comparator) => {
      const { operator, bound } = comparator!;
      if (operator === "*") return true;
      const order = compareVersions(version, bound);
      if (operator === ">=") return order >= 0;
      if (operator === "<=") return order <= 0;
      if (operator === ">") return order > 0;
      if (operator === "<") return order < 0;
      return order === 0;
    }),
  );
}

/** the lowest stable, not deprecated release above what's installed that isn't affected. */
export function fixFor(
  advisory: Advisory,
  releases: Release[],
): Release | undefined {
  const installed = [...advisory.treeVersions].sort(compareVersions).at(-1);
  return releases
    .filter((release) => parseVersion(release.version) && !release.deprecated)
    .filter(
      (release) =>
        !installed || compareVersions(release.version, installed) > 0,
    )
    .filter((release) => !inRange(release.version, advisory.vulnerable))
    .sort((a, b) => compareVersions(a.version, b.version))[0];
}

/**
 * whether a fix can skip the age gate. npm provenance alone isn't enough:
 * whoever holds a stolen npm token can point `repository` at their own
 * repository and publish from its ci with valid provenance, and can publish
 * two releases in a row. so trust is anchored on a release that has already
 * passed the gate: the highest release below the fix that is at least
 * `minimumAgeDays` old must have had provenance too, from the same repository.
 */
export function trustedEarly(
  fix: Release,
  releases: Release[],
  today: Date,
  minimumAgeDays = MINIMUM_AGE_DAYS,
): boolean {
  if (!fix.provenance || !fix.repository) return false;
  const anchor = releases
    .filter((release) => parseVersion(release.version))
    .filter((release) => compareVersions(release.version, fix.version) < 0)
    .filter(
      (release) =>
        today.getTime() - Date.parse(release.time) >= minimumAgeDays * DAY,
    )
    .sort((a, b) => compareVersions(a.version, b.version))
    .at(-1);
  return Boolean(anchor?.provenance && anchor.repository === fix.repository);
}

/** github.com/owner/name, from the shapes package.json's `repository` takes. */
export function normalizeRepository(value: unknown): string | undefined {
  const url =
    typeof value === "string"
      ? value
      : (value as { url?: unknown } | undefined)?.url;
  if (typeof url !== "string") return undefined;
  const match =
    /github(?:\.com)?[:/]+([^/]+)\/([^/#]+?)(?:\.git)?(?:[#/].*)?$/i.exec(url);
  return match
    ? `github.com/${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}`
    : undefined;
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
  existing: AuditRecord;
  today: Date;
  minimumAgeDays?: number;
}): Plan {
  const minimumAgeDays = input.minimumAgeDays ?? MINIMUM_AGE_DAYS;
  const today = day(input.today);
  const result: Plan = {
    exceptions: [],
    preapproved: input.existing.preapproved.filter((p) => p.until > today),
    upgrades: [],
    unfixable: [],
    ended: [],
    notices: [],
  };
  const known = new Set(
    input.existing.exceptions.map((exception) => exception.id),
  );
  // a person's exceptions stay until their day, or until a fix is old enough
  const manual = new Map(
    input.existing.exceptions
      .filter((exception) => exception.manual && exception.until > today)
      .map((exception) => [exception.id, exception]),
  );

  const upgrade = (advisory: Advisory, fix: Release, preapproved: boolean) => {
    const found = result.upgrades.find((u) => u.package === advisory.package);
    if (!found) {
      result.upgrades.push({
        package: advisory.package,
        version: fix.version,
        preapproved,
        advisories: [advisory.id],
        vulnerable: [advisory.vulnerable],
      });
      return;
    }
    // one upgrade per package: the highest fix any advisory needs
    if (compareVersions(fix.version, found.version) > 0)
      found.version = fix.version;
    found.preapproved ||= preapproved;
    found.advisories.push(advisory.id);
    found.vulnerable.push(advisory.vulnerable);
  };

  for (const advisory of input.advisories) {
    const releases = input.releases[advisory.package] ?? [];
    const fix = fixFor(advisory, releases);
    const young = fix
      ? input.today.getTime() - Date.parse(fix.time) < minimumAgeDays * DAY
      : false;
    const accepted = manual.get(advisory.id);
    if (accepted) {
      if (fix && !young) {
        upgrade(advisory, fix, false);
        manual.delete(advisory.id);
        result.ended.push(accepted);
      }
      continue;
    }
    if (!fix) {
      result.unfixable.push(advisory);
      continue;
    }
    const ships = input.shipping.has(advisory.package);
    if (
      young &&
      advisory.severity === "critical" &&
      ships &&
      trustedEarly(fix, releases, input.today, minimumAgeDays)
    ) {
      upgrade(advisory, fix, true);
    } else if (young) {
      const until = exceptionEnd(fix, minimumAgeDays);
      result.exceptions.push({
        id: advisory.id,
        package: advisory.package,
        url: advisory.url,
        fixedVersion: fix.version,
        until,
        ships,
      });
      if (ships && !known.has(advisory.id)) {
        result.notices.push({
          title: `Audit: exception for ${advisory.package} until ${until}`,
          body: notice(
            advisory,
            fix,
            `kept as it is until the fix is ${minimumAgeDays} days old, then upgraded. The package ships in the image.`,
          ),
        });
      }
    } else {
      upgrade(advisory, fix, false);
    }
  }
  result.exceptions.push(...manual.values());
  result.exceptions.sort((a, b) => a.id - b.id);
  const kept = new Set(result.exceptions.map((exception) => exception.id));
  result.ended.push(
    ...input.existing.exceptions.filter(
      (exception) =>
        !kept.has(exception.id) && !result.ended.includes(exception),
    ),
  );

  // one notice per early upgrade, for the version it ends on
  for (const early of result.upgrades.filter((u) => u.preapproved)) {
    const fix = (input.releases[early.package] ?? []).find(
      (r) => r.version === early.version,
    );
    const until = fix ? exceptionEnd(fix, minimumAgeDays) : today;
    result.preapproved = [
      ...result.preapproved.filter((p) => p.package !== early.package),
      { package: early.package, version: early.version, until },
    ];
    result.notices.push({
      title: `Audit: ${early.package} ${early.version} installed before the age gate`,
      body: [
        `Critical advisories ${early.advisories.join(", ")} in \`${early.package}\`, which ships in the image.`,
        "",
        `Upgraded at once to ${early.version}${fix ? `, published ${fix.time.slice(0, 10)} with npm provenance from ${fix.repository}, like the last release past the age gate` : ""}. Only that version is allowed past npmMinimalAgeGate, until ${until}.`,
        "",
        "Opened by scripts/audit-exceptions.ts (docs/specs/automated-maintenance.md). Nothing to do unless you disagree.",
      ].join("\n"),
    });
  }
  result.preapproved.sort((a, b) => a.package.localeCompare(b.package));
  return result;
}

function notice(advisory: Advisory, fix: Release, what: string): string {
  return [
    `[${advisory.title}](${advisory.url}), ${advisory.severity}, in \`${advisory.package}\` ${advisory.treeVersions.join(", ")}.`,
    "",
    `Fixed in ${fix.version}, published ${fix.time.slice(0, 10)}: ${what}`,
    "",
    "Opened by scripts/audit-exceptions.ts (docs/specs/automated-maintenance.md). Nothing to do unless you disagree.",
  ].join("\n");
}

/** the .yarnrc.yml block for a record. */
export function yarnrcBlock(record: AuditRecord): string {
  const lines = [BLOCK_START];
  if (record.exceptions.length > 0) {
    lines.push("npmAuditIgnoreAdvisories:");
    for (const e of [...record.exceptions].sort((a, b) => a.id - b.id)) {
      lines.push(`  - "${e.id}" # ${e.package}, until ${e.until}`);
    }
  }
  if (record.preapproved.length > 0) {
    lines.push("npmPreapprovedPackages:");
    for (const p of [...record.preapproved].sort((a, b) =>
      a.package.localeCompare(b.package),
    )) {
      lines.push(`  - "${p.package}@${p.version}" # until ${p.until}`);
    }
  }
  lines.push(BLOCK_END);
  return lines.join("\n");
}

function blockBounds(
  yarnrc: string,
): { start: number; end: number } | undefined {
  const start = yarnrc.indexOf(BLOCK_START);
  const end = yarnrc.indexOf(BLOCK_END);
  if (start < 0 && end < 0) return undefined;
  if (start < 0 || end < start || yarnrc.indexOf(BLOCK_START, start + 1) >= 0) {
    throw new Error(
      `.yarnrc.yml's audit exceptions block is damaged: one "${BLOCK_START}" line, then one "${BLOCK_END}" line.`,
    );
  }
  return { start, end: end + BLOCK_END.length };
}

/** .yarnrc.yml with its block replaced, or added at the end. */
export function withBlock(yarnrc: string, block: string): string {
  const bounds = blockBounds(yarnrc);
  if (bounds)
    return yarnrc.slice(0, bounds.start) + block + yarnrc.slice(bounds.end);
  return `${yarnrc.trimEnd()}\n\n${block}\n`;
}

/**
 * why .yarnrc.yml and the record can't be trusted today, if they can't. an
 * entry fails the day after its `until`: on that day itself the workflow
 * (21:17 utc) has the whole day to upgrade, and the nightly, which runs
 * before it, mustn't go red first.
 */
export function problems(
  yarnrc: string,
  record: AuditRecord,
  today: Date,
): string[] {
  const found: string[] = [];
  let outside = yarnrc;
  try {
    const bounds = blockBounds(yarnrc);
    const block = bounds
      ? yarnrc.slice(bounds.start, bounds.end)
      : yarnrcBlock({ exceptions: [], preapproved: [] });
    if (bounds)
      outside = yarnrc.slice(0, bounds.start) + yarnrc.slice(bounds.end);
    if (block !== yarnrcBlock(record)) {
      found.push(
        `.yarnrc.yml's block doesn't match ${EXCEPTIONS_FILE}: run yarn audit:exceptions --write.`,
      );
    }
  } catch (error) {
    found.push((error as Error).message);
  }
  for (const key of MANAGED_KEYS) {
    if (new RegExp(`^${key}:`, "m").test(outside)) {
      found.push(
        `${key} is set outside the block in .yarnrc.yml: put the entry in ${EXCEPTIONS_FILE} instead.`,
      );
    }
  }
  for (const e of record.exceptions) {
    if (e.until < day(today))
      found.push(
        `The exception for ${e.id} in ${e.package} ended on ${e.until}.`,
      );
  }
  for (const p of record.preapproved) {
    if (p.until < day(today))
      found.push(
        `${p.package}@${p.version} is allowed past the age gate since ${p.until}, its last day.`,
      );
  }
  return found;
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
 * runtime image holds nothing else (docker/Dockerfile). by name, not version:
 * a flaw in any version of a package that ships counts as shipping.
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

export function readRecord(text: string | undefined): AuditRecord {
  if (!text) return { exceptions: [], preapproved: [] };
  const parsed = JSON.parse(text) as Partial<AuditRecord>;
  return {
    exceptions: parsed.exceptions ?? [],
    preapproved: parsed.preapproved ?? [],
  };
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
      {
        deprecated?: unknown;
        repository?: unknown;
        dist?: { attestations?: { provenance?: unknown } };
      }
    >;
  };
  return Object.entries(document.versions).map(([version, data]) => ({
    version,
    time: document.time[version] ?? new Date(0).toISOString(),
    provenance: Boolean(data.dist?.attestations?.provenance),
    repository: normalizeRepository(data.repository),
    deprecated: Boolean(data.deprecated),
  }));
}

/** the audit with none of this script's exceptions, so it sees what they hide. */
function auditWithoutExceptions(): string {
  const yarnrc = readFileSync(".yarnrc.yml", "utf8");
  writeFileSync(
    ".yarnrc.yml",
    withBlock(yarnrc, yarnrcBlock({ exceptions: [], preapproved: [] })),
  );
  try {
    const audit = spawnSync(
      "yarn",
      ["npm", "audit", "--all", "--recursive", "--severity", "high", "--json"],
      {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    // 0: nothing found, 1: advisories found; anything else is the audit failing
    if (audit.error || (audit.status !== 0 && audit.status !== 1)) {
      throw new Error(
        `yarn npm audit failed (${audit.error?.message ?? `exit ${audit.status}`}): ${audit.stderr}`,
      );
    }
    if (audit.status === 1 && audit.stdout.trim() === "") {
      throw new Error(
        `yarn npm audit exited 1 with no advisories: ${audit.stderr}`,
      );
    }
    return audit.stdout;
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
  const record: AuditRecord = {
    exceptions: result.exceptions,
    preapproved: result.preapproved,
  };
  writeFileSync(EXCEPTIONS_FILE, `${JSON.stringify(record, null, 2)}\n`);
  writeFileSync(
    ".yarnrc.yml",
    withBlock(readFileSync(".yarnrc.yml", "utf8"), yarnrcBlock(record)),
  );
  for (const upgrade of result.upgrades) {
    run("yarn", ["up", "-R", upgrade.package]);
    const stillVulnerable = () =>
      resolvedVersions(upgrade.package).some((version) =>
        upgrade.vulnerable.some((range) => inRange(version, range)),
      );
    if (stillVulnerable()) {
      // a parent pins a range the fix is out of (node-gyp and tar 7): force it
      const manifest = JSON.parse(readFileSync("package.json", "utf8")) as {
        resolutions?: Record<string, string>;
      };
      manifest.resolutions = {
        ...manifest.resolutions,
        [upgrade.package]: `^${upgrade.version}`,
      };
      writeFileSync("package.json", `${JSON.stringify(manifest, null, 2)}\n`);
      // ci makes a plain install immutable, and this one must update the lock
      run("yarn", ["install", "--no-immutable"]);
      if (stillVulnerable())
        throw new Error(
          `${upgrade.package} is still in a vulnerable range after upgrading to ${upgrade.version}.`,
        );
    }
  }
}

async function main(argv: string[]): Promise<void> {
  const record = readRecord(
    existsSync(EXCEPTIONS_FILE)
      ? readFileSync(EXCEPTIONS_FILE, "utf8")
      : undefined,
  );
  if (argv.includes("--check")) {
    const found = problems(
      readFileSync(".yarnrc.yml", "utf8"),
      record,
      new Date(),
    );
    for (const problem of found) console.error(`::error::${problem}`);
    if (found.length > 0) process.exit(1);
    console.log(
      "Audit exceptions: the record and .yarnrc.yml agree, and none has ended.",
    );
    return;
  }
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
    existing: record,
    today: new Date(),
  });
  for (const e of result.exceptions) {
    console.log(
      `Exception: ${e.id} in ${e.package} until ${e.until} (${e.manual ? `accepted: ${e.reason}` : `fix ${e.fixedVersion}`}${e.ships ? ", ships" : ""}).`,
    );
  }
  for (const e of result.ended)
    console.log(`Ended: the exception for ${e.id} in ${e.package}.`);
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
