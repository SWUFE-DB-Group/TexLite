// Styles that provide visible text markup without adding engine, driver, viewer,
// or package requirements beyond those of the default style.
export const snapshotDiffStyles = ["UNDERLINE", "CFONT", "FONTSTRIKE", "BOLD"] as const;
export const snapshotDiffGraphicsModes = ["auto", "new-only", "both", "none"] as const;
export const snapshotDiffMathModes = ["coarse", "whole", "fine", "off"] as const;

export interface SnapshotDiffOptions {
  style: typeof snapshotDiffStyles[number];
  graphicsMarkup: typeof snapshotDiffGraphicsModes[number];
  mathMarkup: typeof snapshotDiffMathModes[number];
}

export const defaultSnapshotDiffOptions: Readonly<SnapshotDiffOptions> = {
  style: "UNDERLINE", graphicsMarkup: "auto", mathMarkup: "coarse"
};

export type SnapshotDiffOptionInput = Partial<Record<keyof SnapshotDiffOptions, unknown>>;

function isChoice<T extends string>(choices: readonly T[], value: unknown): value is T {
  return choices.some((choice) => choice === value);
}

/** Missing fields preserve the defaults for clients that only sent a style. */
export function parseSnapshotDiffOptions(input?: SnapshotDiffOptionInput): SnapshotDiffOptions | null {
  const { style = defaultSnapshotDiffOptions.style, graphicsMarkup = defaultSnapshotDiffOptions.graphicsMarkup,
    mathMarkup = defaultSnapshotDiffOptions.mathMarkup } = input ?? {};
  if (!isChoice(snapshotDiffStyles, style) || !isChoice(snapshotDiffGraphicsModes, graphicsMarkup) || !isChoice(snapshotDiffMathModes, mathMarkup)) return null;
  return { style, graphicsMarkup, mathMarkup };
}
