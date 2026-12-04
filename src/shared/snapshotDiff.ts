export const snapshotDiffStyles = ["UNDERLINE", "CFONT"] as const;
export type SnapshotDiffStyle = typeof snapshotDiffStyles[number];
export const defaultSnapshotDiffStyle: SnapshotDiffStyle = "UNDERLINE";

export function isSnapshotDiffStyle(value: unknown): value is SnapshotDiffStyle {
  return value === "UNDERLINE" || value === "CFONT";
}
