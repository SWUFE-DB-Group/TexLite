import { expect, it } from "vitest";
import { diskText, editorText } from "../src/server/sourceLines.js";

it("keeps the actual surviving separator when deleting one of two identical lines", () => {
  const previous = "same\r\nsame\nlast\r\n";
  const next = "same\nlast\n";
  expect(diskText(next, previous, [[{ from: 0, to: 5, insert: "" }]])).toBe("same\nlast\r\n");
});

it("does not collapse adjacent standalone CR and LF into one logical line break", () => {
  const previous = "first\rold\nlast\r";
  const next = "first\n\nlast\n";
  const written = diskText(next, previous, [[{ from: 6, to: 9, insert: "" }]]);
  expect(editorText(written)).toBe(next);
  expect(written.endsWith("last\r")).toBe(true);
});
