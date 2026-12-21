import { isDeepStrictEqual } from "node:util";
import { DEFAULT_TEX_FMT_CONFIG } from "../shared/texFmt.js";
import type { HistoryTrackingPolicy } from "../shared/historyTracking.js";
import type { ProjectRow } from "./db.js";

export interface HistoryFile {
  digest: string;
  size: number;
  /** Derived from the bytes when stored; absent on older immutable snapshots. */
  textContent?: boolean;
}

export interface HistoryManifest {
  version: 1;
  /** Absent on legacy snapshots, which retain their full-tree restore semantics. */
  tracking?: HistoryTrackingPolicy;
  files: Record<string, HistoryFile>;
  settings: {
    mainFile: string;
    engine: ProjectRow["engine"];
    latexmkrc: string | null;
    chktexEnabled?: boolean;
    texFmtConfig?: string;
  };
}

export function parseManifest(value: string): HistoryManifest {
  const parsed = JSON.parse(value) as HistoryManifest;
  if (parsed.version !== 1 || !parsed.files || !parsed.settings) throw new Error("History manifest is invalid");
  return {
    ...parsed,
    files: Object.setPrototypeOf(parsed.files, null),
    settings: {
      ...parsed.settings,
      chktexEnabled: parsed.settings.chktexEnabled === true,
      texFmtConfig: typeof parsed.settings.texFmtConfig === "string" ? parsed.settings.texFmtConfig : DEFAULT_TEX_FMT_CONFIG
    }
  };
}

export function sameSettings(left: HistoryManifest["settings"], right: HistoryManifest["settings"]): boolean {
  return left.mainFile === right.mainFile && left.engine === right.engine && left.latexmkrc === right.latexmkrc
    && Boolean(left.chktexEnabled) === Boolean(right.chktexEnabled)
    && (left.texFmtConfig ?? DEFAULT_TEX_FMT_CONFIG) === (right.texFmtConfig ?? DEFAULT_TEX_FMT_CONFIG);
}

/** Compare what a restore would recover, ignoring serialization order and preview metadata. */
export function sameRecoveryState(before: HistoryManifest, after: HistoryManifest): boolean {
  if (!sameSettings(before.settings, after.settings) || !isDeepStrictEqual(before.tracking, after.tracking)) return false;
  const paths = Object.keys(before.files);
  return paths.length === Object.keys(after.files).length && paths.every((filePath) => {
    const digest = before.files[filePath]?.digest;
    return typeof digest === "string" && digest === after.files[filePath]?.digest;
  });
}
