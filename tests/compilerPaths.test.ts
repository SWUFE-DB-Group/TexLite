import { expect, it } from "vitest";
import { compilerPathDecoder, windowsAnsiEncoding } from "../src/server/compilerPaths.js";

it.each([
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
])("maps Windows ACP %s to a supported decoder label", (codePage, label) => {
  const output = `\r\nHKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage\r\n    ACP    REG_SZ    ${codePage}\r\n`;
  expect(windowsAnsiEncoding(output)).toBe(label);
  expect(new TextDecoder(label).encoding).toBe(label);
});

it("ignores unsupported or malformed ACP values and does not use OEMCP", () => {
  expect(windowsAnsiEncoding("    ACP    REG_SZ    866\r\n    OEMCP    REG_SZ    936\r\n")).toBeUndefined();
  expect(windowsAnsiEncoding("    OEMCP    REG_SZ    936\r\n")).toBeUndefined();
  expect(windowsAnsiEncoding("    ACP    REG_SZ    936x\r\n")).toBeUndefined();
});

it("uses the mapped host ACP without dropping UTF-8 or CJK fallbacks", () => {
  const encoding = windowsAnsiEncoding("    ACP    REG_SZ    1251\r\n")!;
  const decode = compilerPathDecoder([encoding]);
  expect(decode(Buffer.from("e3ebe0e2e02e746578", "hex"))).toContain("глава.tex");
  expect(decode(Buffer.from("章节.tex"))).toContain("章节.tex");
  expect(decode(Buffer.from("cab52e746578", "hex"))).toContain("实.tex");
});
