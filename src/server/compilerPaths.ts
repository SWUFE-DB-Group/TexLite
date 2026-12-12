import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
let hostEncodings: Promise<string[]> | undefined;

async function systemEncodings(): Promise<string[]> {
  if (process.platform !== "win32" || !process.env.SystemRoot) return [];
  try {
    const { stdout } = await run(path.join(process.env.SystemRoot, "System32", "reg.exe"),
      ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage"],
      { windowsHide: true, timeout: 2000, maxBuffer: 256 * 1024 });
    return Array.from(stdout.matchAll(/^\s*(?:ACP|OEMCP)\s+REG_SZ\s+(\d+)/gmi), m => "windows-" + m[1]);
  } catch { return []; }
}

export function windowsHostEncodings() {
  return hostEncodings ??= systemEncodings();
}

// A path may be valid in more than one encoding. Callers must check candidates
// against the immutable build inputs rather than trusting the first decode.
export function compilerPathDecoder(extraEncodings: string[] = [], windows = true) {
  const decoders = new Map<string, TextDecoder>();
  for (const label of windows ? ["utf-8", ...extraEncodings, "gbk", "shift_jis", "euc-kr", "big5"] : ["utf-8"]) {
    try {
      const decoder = new TextDecoder(label, { fatal: true, ignoreBOM: true });
      decoders.set(decoder.encoding, decoder);
    } catch { /* Not all Windows code pages are supported by ICU. */ }
  }
  return (bytes: Buffer) => {
    const names = new Set<string>();
    for (const decoder of decoders.values()) {
      let name: string;
      try { name = decoder.decode(bytes); } catch { continue; }
      if (!/[\0\uFFFD]/.test(name)) names.add(name);
    }
    return names;
  };
}
