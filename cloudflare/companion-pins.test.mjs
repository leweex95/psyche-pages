import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const workflow = (name) =>
  readFileSync(new URL("../.github/workflows/" + name, import.meta.url), "utf8");

function companionPins(text, count) {
  const repository = /^\s*repository:\s*leweex95\/psyche\s*$/gm;
  const pins = [...text.matchAll(/^\s*repository: leweex95\/psyche\r?\n\s*ref: ([a-f0-9]{40})\s*$/gm)].map((m) => m[1]);
  assert.equal([...text.matchAll(repository)].length, count);
  assert.equal(pins.length, count, "all companion checkouts must use immutable commits");
  return pins;
}

test("all four companion checkouts use the same immutable backend revision", () => {
  const pins = [
    ...companionPins(workflow("browser-compat.yml"), 1),
    ...companionPins(workflow("private-worker.yml"), 3),
  ];
  assert.equal(new Set(pins).size, 1, "companion checkout pins diverged");
});

test("exact candidate workflows run for every master push and PR", () => {
  for (const name of ["browser-compat.yml", "private-worker.yml"]) {
    const header = workflow(name).split("permissions:")[0];
    assert.match(header, /  pull_request:\r?\n    branches: \[master\]/);
    assert.match(header, /  push:\r?\n    branches: \[master\]/);
    assert.doesNotMatch(header, /\bpaths(?:-ignore)?:/);
  }
});
