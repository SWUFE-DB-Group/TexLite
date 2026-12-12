import { describe, expect, it } from "vitest";
import { relocateSyncTeXInputs } from "../src/server/synctex.js";
import { windowsQueryData, prepareWindowsQuery, readWindowsQuery } from "../src/server/windowsSyncTeX.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

describe("Windows SyncTeX query bundle", () => {
  const root = "C:/cache/source";
  const report = Buffer.from("cab5d1e9b6feb1a8b8e6", "hex");
  const raw = Buffer.concat([
    Buffer.from("SyncTeX Version:1\r\nInput:1:c:/CACHE/source/"), report,
    Buffer.from(".tex\r\nInput:2:./章节/报告.tex\r\nInput:3:D:/external/报告.tex\r\nContent:\r\n!1000\r\n{1\r\n!8\r\n}1\r\n"),
    Buffer.from("Input:4:章节\\报告.tex\r\n!555\r\nPostamble:\r\n")
  ]);
  const files = ["实验二报告.tex", "章节/报告.tex", "其他/报告.tex"];

  it("resolves CP936 and UTF-8, including later records, and fixes byte offsets", () => {
    const { inputs, data } = windowsQueryData(raw, root, files);
    expect([...inputs]).toEqual([["tl-1.tex", files[0]], ["tl-2.tex", files[1]], ["tl-4.tex", files[1]]]);
    const text = data.toString("latin1");
    expect(text).toContain("Input:1:tl-1.tex\r\n");
    expect(text).not.toMatch(/[^\x00-\x7f]/);
    let previous = 0;
    const anchors = [...text.matchAll(/^!(\d+)/gm)];
    expect(anchors).toHaveLength(3);
    for (const anchor of anchors) {
      expect(anchor.index - previous).toBe(Number(anchor[1]));
      previous = anchor.index;
    }
  });

  it("rejects ambiguous, lossy and out-of-tree matches without guessing by basename", () => {
    const bytes = Buffer.from("Input:1:ʵ.tex\nInput:2:�.tex\nInput:3:../报告.tex\nInput:4:报告.tex\n");
    expect(windowsQueryData(bytes, root, ["ʵ.tex", "实.tex", "�.tex", ...files]).inputs.size).toBe(0);
  });

  it("keeps the original output and reads the private mapping after publication", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-测试-"));
    try {
      const pdf = path.join(dir, "实验二报告.pdf");
      const gz = path.join(dir, "实验二报告.synctex.gz");
      const source = path.join(dir, "source");
      fs.writeFileSync(pdf, "fixture");
      fs.writeFileSync(gz, gzipSync(raw));
      expect(readWindowsQuery(source)).toBeNull();
      await prepareWindowsQuery(dir, pdf, gz, root, files);
      const query = readWindowsQuery(source)!;
      expect(query.inputs.get("tl-1.tex")).toBe(files[0]);
      expect(fs.readFileSync(path.join(query.directory, "document.pdf"), "utf8")).toBe("fixture");
      expect(gunzipSync(fs.readFileSync(gz))).toEqual(raw);
      expect(gunzipSync(fs.readFileSync(path.join(query.directory, "document.synctex.gz"))).toString()).toContain("Input:1:tl-1.tex");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SyncTeX input relocation", () => {
  it("matches Windows drive, directory case and slash variants without touching external inputs", () => {
    const inputs = [
      String.raw`Input:1:c:/TEXLITE DATA/Cache\Source/chapters\论文 one.tex`,
      String.raw`Input:2:C:\TexLite Data\Cache\source\main.tex`,
      "Input:3:./chapters/part.tex",
      "Input:4:c:/TEXLITE DATA/Cache/Source-copy/main.tex",
      "Input:5:D:/TexLite Data/Cache/Source/main.tex",
      String.raw`Input:6:C:\texlive\texmf-dist\tex\latex\base\article.cls`,
      String.raw`Output:C:\TexLite Data\Cache\source\main.pdf`
    ];
    const relocated = relocateSyncTeXInputs(
      `${inputs.join("\r\n")}\r\n`,
      String.raw`C:\TexLite Data\Cache\source`,
      String.raw`C:\TexLite Data\runs\123\source`,
      "win32"
    );
    expect(relocated).toBe([
      String.raw`Input:1:C:\TexLite Data\runs\123\source\chapters\论文 one.tex`,
      String.raw`Input:2:C:\TexLite Data\runs\123\source\main.tex`,
      ...inputs.slice(2), ""
    ].join("\r\n"));
  });

  it("uses case-sensitive POSIX paths and matches only descendants of the cache root", () => {
    const external = ["Input:2:/Cache/source/main.tex", "Input:3:/cache/source/../other.tex", "Input:4:/cache/source-old/main.tex"];
    const content = ["SyncTeX Version:1", "Input:1:/cache/source/main.tex", ...external].join("\n");
    expect(relocateSyncTeXInputs(content, "/cache/source", "/run/source", "linux"))
      .toBe(["SyncTeX Version:1", "Input:1:/run/source/main.tex", ...external].join("\n"));
  });
});
