import * as assert from "assert";
import {
  findActiveHeadingLine,
  matchRenderedHeadingPositions
} from "../src/utils/outline-scroll-spy";

function runTests() {
  assert.strictEqual(findActiveHeadingLine([], 32), null);

  const headings = [
    { line: 2, top: 80 },
    { line: 8, top: 240 },
    { line: 15, top: 460 }
  ];

  assert.strictEqual(findActiveHeadingLine(headings, 32), 2);
  assert.strictEqual(findActiveHeadingLine(headings, 80), 2);
  assert.strictEqual(findActiveHeadingLine(headings, 300), 8);
  assert.strictEqual(findActiveHeadingLine(headings, 900), 15);

  assert.deepStrictEqual(
    matchRenderedHeadingPositions(
      [
        { line: 2, level: 1, text: "Overview" },
        { line: 6, level: 2, text: "Skipped pseudo heading" },
        { line: 12, level: 2, text: "[Current](#current) *section*" }
      ],
      [
        { level: 1, text: "Overview", top: -120 },
        { level: 2, text: "Current section", top: 24 }
      ]
    ),
    [
      { line: 2, top: -120 },
      { line: 12, top: 24 }
    ]
  );

  console.log("✓ Outline scroll spy tests passed.");
}

runTests();
