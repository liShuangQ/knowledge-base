import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  detectMagicFamily,
  FileGuardError,
  inspectZipEntries,
  mimeFamily,
  parseZipCentralDirectory,
  runFileGuards,
  validateFilename,
  uploadLimitsFromEnv,
} from "../src/lib/fileGuards.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = (name: string): Buffer =>
  readFileSync(path.join(here, "fixtures", name));

const limits = {
  maxUploadBytes: 1024 * 1024,
  maxZipEntries: 2000,
  maxZipTotalUncompressed: 256 * 1024 * 1024,
  maxZipCompressionRatio: 100,
};

describe("文件名校验", () => {
  it("拒绝空名/路径/控制字符/超长", () => {
    expect(() => validateFilename("")).toThrow(FileGuardError);
    expect(() => validateFilename("..")).toThrow(FileGuardError);
    expect(() => validateFilename("a/b.txt")).toThrow(FileGuardError);
    expect(() => validateFilename("a\\b.txt")).toThrow(FileGuardError);
    expect(() => validateFilename("a\nb.txt")).toThrow(FileGuardError);
    expect(() => validateFilename("名".repeat(128) + ".txt")).toThrow(
      FileGuardError,
    );
    expect(validateFilename("合法-文件.v1.txt")).toBe("合法-文件.v1.txt");
  });
});

describe("magic 嗅探", () => {
  it("识别 pdf/zip/png/jpeg/webp/text", () => {
    expect(detectMagicFamily(Buffer.from("%PDF-1.7 ..."))).toBe("pdf");
    expect(detectMagicFamily(fx("sample.docx"))).toBe("zip");
    expect(
      detectMagicFamily(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ),
    ).toBe("image");
    expect(detectMagicFamily(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(
      "image",
    );
    expect(
      detectMagicFamily(
        Buffer.concat([
          Buffer.from("RIFF"),
          Buffer.from([0, 0, 0, 0]),
          Buffer.from("WEBP"),
        ]),
      ),
    ).toBe("image");
    expect(detectMagicFamily(Buffer.from("普通 UTF-8 文本\n"))).toBe("text");
  });
  it("未知二进制拒绝（不允许未知类型放行）", () => {
    expect(() =>
      detectMagicFamily(Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02])),
    ).toThrow(FileGuardError);
    expect(() =>
      detectMagicFamily(Buffer.from([0x00, 0x01, 0x02, 0x03])),
    ).toThrow(FileGuardError);
  });
});

describe("MIME 白名单", () => {
  it("允许清单内 MIME，拒绝未知", () => {
    expect(mimeFamily("text/plain")).toBe("text");
    expect(mimeFamily("application/json")).toBe("text");
    expect(mimeFamily("application/pdf")).toBe("pdf");
    expect(mimeFamily("application/zip")).toBe("zip");
    expect(mimeFamily("image/png")).toBe("image");
    expect(() => mimeFamily("application/x-msdownload")).toThrow(
      FileGuardError,
    );
    expect(() => mimeFamily("application/octet-stream")).toThrow(
      FileGuardError,
    );
  });
});

describe("runFileGuards 三方一致性", () => {
  const run = (filename: string, mime: string, bytes: Buffer) =>
    runFileGuards({ filename, declaredMime: mime, bytes, limits });

  it("合法 md/pdf/docx 通过", () => {
    expect(run("sample.md", "text/markdown", fx("sample.md")).family).toBe(
      "text",
    );
    expect(run("sample.pdf", "application/pdf", fx("sample.pdf")).family).toBe(
      "pdf",
    );
    expect(
      run(
        "sample.docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        fx("sample.docx"),
      ).family,
    ).toBe("zip");
  });
  it("伪装文件：扩展名 pdf 但内容是文本 → magic_mismatch", () => {
    expect(() =>
      run("fake.pdf", "application/pdf", fx("sample.txt")),
    ).toThrowError(/magic_mismatch|伪装/);
  });
  it("伪装文件：扩展名 txt 但声明 MIME 是 pdf → magic_mismatch", () => {
    expect(() => run("a.txt", "application/pdf", fx("sample.txt"))).toThrow(
      FileGuardError,
    );
  });
  it("扩展名不在白名单 → extension_not_allowed", () => {
    expect(() =>
      run("tool.exe", "application/x-msdownload", Buffer.from("MZ...")),
    ).toThrow(FileGuardError);
  });
});

describe("ZIP 深检", () => {
  it("normal.zip 通过且解析出条目", () => {
    const entries = parseZipCentralDirectory(fx("normal.zip"));
    expect(entries.map((e) => e.name).sort()).toEqual([
      "data/a.csv",
      "readme.txt",
    ]);
    expect(() => inspectZipEntries(entries, limits)).not.toThrow();
  });
  it.each([
    ["traversal.zip", "zip_path_traversal"],
    ["nested.zip", "zip_nested_archive"],
    ["bomb.zip", "zip_bomb"],
    ["encrypted.zip", "zip_encrypted"],
  ])("%s → %s", (file, reason) => {
    const entries = parseZipCentralDirectory(fx(file));
    try {
      inspectZipEntries(entries, limits);
      expect.unreachable(`应拒绝 ${file}`);
    } catch (err) {
      expect(err).toBeInstanceOf(FileGuardError);
      expect((err as FileGuardError).reason).toBe(reason);
    }
  });
  it("fake-docx.docx（zip 无 OOXML 标记）→ ooxml_marker_missing", () => {
    try {
      runFileGuards({
        filename: "fake.docx",
        declaredMime:
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        bytes: fx("fake-docx.docx"),
        limits,
      });
      expect.unreachable("应拒绝伪装 docx");
    } catch (err) {
      expect((err as FileGuardError).reason).toBe("ooxml_marker_missing");
    }
  });
  it("截断 zip → zip_invalid", () => {
    const truncated = fx("normal.zip").subarray(0, 40);
    expect(() => parseZipCentralDirectory(truncated)).toThrow(FileGuardError);
  });
  it("条目数/总量/压缩比阈值", () => {
    const many = Array.from({ length: limits.maxZipEntries + 1 }, (_, i) => ({
      name: `f${i}.txt`,
      compressedSize: 10,
      uncompressedSize: 10,
      encrypted: false,
    }));
    expect(() => inspectZipEntries(many, limits)).toThrow(/条目数超限/);
    const total = [
      {
        name: "a.bin",
        compressedSize: 10,
        uncompressedSize: limits.maxZipTotalUncompressed + 1,
        encrypted: false,
      },
    ];
    expect(() => inspectZipEntries(total, limits)).toThrow(/展开总量超限/);
  });
});

describe("上传限制来自环境", () => {
  it("默认值兜底", () => {
    const l = uploadLimitsFromEnv();
    expect(l.maxUploadBytes).toBeGreaterThan(0);
    expect(l.maxZipCompressionRatio).toBeGreaterThan(1);
  });
});
