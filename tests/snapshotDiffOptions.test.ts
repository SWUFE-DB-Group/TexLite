import { expect, it } from "vitest";
import { parseSnapshotDiffOptions } from "../src/shared/snapshotDiff";
import { snapshotDiffMarkupArgs } from "../src/server/snapshotDiff";

it("leaves automatic figure markup to latexdiff and preserves the default formula detail", () => {
  expect(snapshotDiffMarkupArgs(parseSnapshotDiffOptions({ style: "UNDERLINE" })!))
    .toEqual(["--type=UNDERLINE", "--math-markup=coarse"]);
});

it("passes explicitly selected markup modes independently", () => {
  expect(snapshotDiffMarkupArgs(parseSnapshotDiffOptions({ style: "CFONT", graphicsMarkup: "both", mathMarkup: "whole" })!))
    .toEqual(["--type=CFONT", "--math-markup=whole", "--graphics-markup=both"]);
  expect(parseSnapshotDiffOptions({ mathMarkup: false })).toBeNull();
  expect(parseSnapshotDiffOptions({ graphicsMarkup: null })).toBeNull();
});

it.each(["FONTSTRIKE", "BOLD"])("passes the supported %s style name directly to latexdiff", (style) => {
  expect(snapshotDiffMarkupArgs(parseSnapshotDiffOptions({ style })!)).toContain(`--type=${style}`);
});

it.each(["LUAUNDERLINE", "PDFCOMMENT", "CHANGEBAR", "INVISIBLE"])("rejects %s outside the supported styles", (style) => {
  expect(parseSnapshotDiffOptions({ style })).toBeNull();
});
