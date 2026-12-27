import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const names = ["acceptance-resets", "acceptance-private-setup"];

for (const name of names) {
  test(`${name} has no push trigger and keeps its nightly run`, () => {
    const text = readFileSync(`.github/workflows/${name}.yml`, "utf8");
    assert.doesNotMatch(text, /^ {2}push:/m);
    assert.match(text, /schedule:/);
  });
}

test("the ci test glob still covers the two test files", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  assert.match(pkg.scripts.test, /test\/\*\*\/\*\.test\.mjs/);
  for (const f of ["test/acceptance/resets.test.mjs", "test/private-setup.test.mjs"]) {
    assert.ok(readFileSync(f, "utf8").length > 0);
  }
});
