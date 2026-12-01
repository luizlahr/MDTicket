import assert from "node:assert/strict";
import { test } from "node:test";
import { joinBody, splitBody } from "./body.ts";

test("the editor shows the body without its leading blank lines", () => {
  assert.equal(splitBody("\n## Description\n\nText\n").text, "## Description\n\nText\n");
  assert.equal(splitBody("\r\n  \n## Notes\n").text, "## Notes\n");
  assert.equal(splitBody("## Already flush\n").text, "## Already flush\n");
  assert.equal(splitBody("  indented first line\n").text, "  indented first line\n");
});

test("saving the shown text puts the original leading lines back byte for byte", () => {
  for (const body of ["\n## Description\n\nText\n", "\r\n\r\n# Title\r\n", "## Flush\n", "\n\n", ""]) {
    const split = splitBody(body);
    assert.equal(joinBody(split, split.text), body);
  }
  assert.equal(joinBody(splitBody("\n## Old\n"), "## New\n"), "\n## New\n");
});
