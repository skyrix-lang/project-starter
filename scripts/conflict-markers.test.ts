import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// a conflict marker left in a file would merge with the rest: syncs and the
// bots' pull requests merge by themselves (docs/specs/automated-maintenance.md),
// and formatting and types don't catch every file (yaml, shell, the
// dockerfile). remove the marker lines once both sides are resolved.

const MARKER = /^(<<<<<<<|>>>>>>>) /;

it("leaves no git conflict marker in any tracked file", () => {
  const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
  const found = files.flatMap((file) => {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return []; // listed but gone from the working tree
    }
    if (text.includes("\0")) return []; // binary
    return text
      .split("\n")
      .flatMap((line, index) =>
        MARKER.test(line) ? [`${file}:${index + 1}`] : [],
      );
  });
  expect(found).toEqual([]);
});
