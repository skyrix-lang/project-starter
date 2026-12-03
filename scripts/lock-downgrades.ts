// yarn lock-downgrades <base yarn.lock> [<new yarn.lock>]
//
// lists the packages a lock file takes back to an older version than
// another one had: what a yarn.lock conflict resolved the wrong way looks
// like (a merge of main into a renovate branch once kept 31 packages older
// than main's lock file maintenance had made them). exits 1 when it finds
// any. the bot fix workflow runs it after resolving a lock file
// (docs/specs/automated-maintenance.md, step 4).

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { compareVersions, parseLock } from "./audit-exceptions";

export interface Downgrade {
  descriptor: string;
  from: string;
  to: string;
}

/** each descriptor both lock files resolve, whose version went down. */
export function downgrades(before: string, after: string): Downgrade[] {
  const next = parseLock(after);
  const found: Downgrade[] = [];
  for (const [descriptor, entry] of parseLock(before)) {
    const now = next.get(descriptor);
    if (!now || !entry.version || !now.version) continue;
    if (compareVersions(now.version, entry.version) < 0) {
      found.push({ descriptor, from: entry.version, to: now.version });
    }
  }
  return found;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [base, current = "yarn.lock"] = process.argv.slice(2);
  if (!base)
    throw new Error(
      "Usage: yarn lock-downgrades <base yarn.lock> [<new yarn.lock>]",
    );
  const found = downgrades(
    readFileSync(base, "utf8"),
    readFileSync(current, "utf8"),
  );
  for (const d of found)
    console.error(
      `::error::${d.descriptor} goes back from ${d.from} to ${d.to}.`,
    );
  if (found.length > 0) process.exit(1);
  console.log("No package goes back a version.");
}
