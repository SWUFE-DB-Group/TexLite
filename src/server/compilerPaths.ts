import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
let hostEncodings: Promise<string[]> | undefined;

// Registry ACP values are Windows code-page numbers, not TextDecoder labels.
const windowsAnsiLabels = new Map([
  ["874", "windows-874"],
  ["932", "shift_jis"],
  ["936", "gbk"],
  ["949", "euc-kr"],
  ["950", "big5"],
  ["1250", "windows-1250"],
  ["1251", "windows-1251"],
  ["1252", "windows-1252"],
  ["1253", "windows-1253"],
  ["1254", "windows-1254"],
  ["1255", "windows-1255"],
  ["1256", "windows-1256"],
  ["1257", "windows-1257"],
  ["1258", "windows-1258"],
  ["65001", "utf-8"]
]);

export function windowsAnsiEncoding(registryOutput: string): string | undefined {
  const codePage = /^[ \t]*ACP[ \t]+REG_SZ[ \t]+(\d+)[ \t]*\r?$/im.exec(registryOutput)?.[1];
  return codePage ? windowsAnsiLabels.get(codePage) : undefined;
}

async function systemEncodings(): Promise<string[]> {
  if (process.platform !== "win32" || !process.env.SystemRoot) return [];
  try {
    const { stdout } = await run(path.join(process.env.SystemRoot, "System32", "reg.exe"),
      ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage", "/v", "ACP"],
      { windowsHide: true, timeout: 2000, maxBuffer: 256 * 1024 });
    const encoding = windowsAnsiEncoding(stdout);
    return encoding ? [encoding] : [];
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
