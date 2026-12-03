import { describe, expect, it } from "vitest";
import { downgrades } from "./lock-downgrades";

const lock = (entries: Record<string, string>) =>
  Object.entries(entries)
    .map(([key, version]) => `"${key}":\n  version: ${version}\n`)
    .join("\n");

describe("downgrades", () => {
  it("finds a package a merge took back to an older version", () => {
    const main = lock({
      "@babel/core@npm:^7.23.7": "7.29.13",
      "hono@npm:^4.0.0": "4.6.0",
    });
    const merged = lock({
      "@babel/core@npm:^7.23.7": "7.29.7",
      "hono@npm:^4.0.0": "4.7.0",
    });
    expect(downgrades(main, merged)).toEqual([
      { descriptor: "@babel/core@npm:^7.23.7", from: "7.29.13", to: "7.29.7" },
    ]);
  });

  it("finds none when versions only go up, appear or go away", () => {
    const main = lock({ "a@npm:^1.0.0": "1.0.0", "gone@npm:^1.0.0": "1.0.0" });
    const merged = lock({ "a@npm:^1.0.0": "1.2.0", "new@npm:^2.0.0": "2.0.0" });
    expect(downgrades(main, merged)).toEqual([]);
  });
});
