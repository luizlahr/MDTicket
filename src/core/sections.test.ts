import assert from "node:assert/strict";
import { test } from "node:test";
import { TEMPLATE } from "./init.ts";
import { joinSections, setSectionText, splitSections } from "./sections.ts";

const body = (template: string) => template.replace(/^---\n[\s\S]*?\n---\n/, "");

test("splits a ticket body into its level 2 sections, keeping level 3 inside", () => {
  const split = splitSections("\n## Description\n\nNeed a limit.\n\n### Goal\n\nStop abuse.\n\n## Tests\n\n- unit\n");
  assert.deepEqual(
    split.sections.map((s) => [s.title, s.text]),
    [
      ["Description", "Need a limit.\n\n### Goal\n\nStop abuse."],
      ["Tests", "- unit"],
    ],
  );
});

test("joining an untouched split gives back the exact bytes", () => {
  const samples = [
    body(TEMPLATE),
    "",
    "no headings at all\n",
    "intro\r\n## A\r\n\r\ntext\r\n## B\r\nmore",
    "## A\n```md\n## not a heading\n```\n## B\n\n\n",
    "## A ##\n\n\ttabbed\n\n\n## B\n",
  ];
  for (const sample of samples) assert.equal(joinSections(splitSections(sample)), sample);
});

test("a heading inside a code fence is not a section", () => {
  const split = splitSections("## A\n```\n## inside\n```\n");
  assert.deepEqual(split.sections.map((s) => s.title), ["A"]);
});

test("editing one section leaves the others byte for byte", () => {
  const source = "\n## Description\n\nold\n\n## Notes\n\nkeep  \n";
  const edited = joinSections(setSectionText(splitSections(source), 0, "new text"));
  assert.equal(edited, "\n## Description\n\nnew text\n\n## Notes\n\nkeep  \n");
});

test("filling an empty section keeps the next heading on its own line", () => {
  const edited = joinSections(setSectionText(splitSections("## Tests\n## Notes\n"), 0, "- unit"));
  assert.equal(edited, "## Tests\n\n- unit\n\n## Notes\n");
  assert.deepEqual(
    splitSections(edited).sections.map((s) => [s.title, s.text]),
    [
      ["Tests", "- unit"],
      ["Notes", ""],
    ],
  );
});
