/**
 * 上传文件防护（实施计划 Step 3.1/3.3）：
 * 文件名限制、扩展名×magic×MIME 三方一致性、伪装文件拒绝；
 * ZIP 类：压缩炸弹（展开总量/压缩比）、路径穿越、嵌套压缩包、加密条目、坏中央目录。
 * 拒绝一律抛 FileGuardError（HTTP 语义由路由层决定），绝不静默降级为"未知类型放行"。
 */

export class FileGuardError extends Error {
  constructor(
    public readonly reason:
      | "filename_invalid"
      | "extension_not_allowed"
      | "mime_not_allowed"
      | "magic_mismatch"
      | "zip_invalid"
      | "zip_bomb"
      | "zip_path_traversal"
      | "zip_nested_archive"
      | "zip_encrypted"
      | "ooxml_marker_missing"
      | "content_undetectable",
    message: string,
  ) {
    super(message);
  }
}

export type MagicFamily = "text" | "pdf" | "zip" | "image" | "ole";

/** 扩展名 → 期望的 magic 家族（设计 §4.1 摄入矩阵，音视频除外——Step 4 起解析） */
const EXTENSION_FAMILY: Readonly<Record<string, MagicFamily>> = {
  txt: "text",
  md: "text",
  csv: "text",
  tsv: "text",
  json: "text",
  xml: "text",
  html: "text",
  htm: "text",
  eml: "text",
  pdf: "pdf",
  zip: "zip",
  docx: "zip",
  xlsx: "zip",
  pptx: "zip",
  png: "image",
  jpg: "image",
  jpeg: "image",
  webp: "image",
  tif: "image",
  tiff: "image",
  // Step 4：Outlook MSG（OLE2 复合文档；解析走 extract-msg，附件血缘）
  msg: "ole",
};

/** OOXML 格式要求中央目录含 [Content_Types].xml（防把任意 zip 伪装成 docx） */
const OOXML_EXTENSIONS = new Set(["docx", "xlsx", "pptx"]);

const IMAGE_MAGICS: ReadonlyArray<{ head: Buffer; ext: string }> = [
  {
    head: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ext: "png",
  },
  { head: Buffer.from([0xff, 0xd8, 0xff]), ext: "jpg" },
  { head: Buffer.from([0x49, 0x49, 0x2a, 0x00]), ext: "tif" },
  { head: Buffer.from([0x4d, 0x4d, 0x00, 0x2a]), ext: "tif" },
];

const ARCHIVE_ENTRY_EXTS = new Set([
  "zip",
  "gz",
  "bz2",
  "xz",
  "7z",
  "rar",
  "tar",
  "jar",
]);

export const MAX_FILENAME_BYTES = 255;

export interface UploadLimits {
  maxUploadBytes: number;
  maxZipEntries: number;
  maxZipTotalUncompressed: number;
  maxZipCompressionRatio: number;
}

export function uploadLimitsFromEnv(): UploadLimits {
  return {
    // 25MB：与 clamd 默认 StreamMaxLength 对齐；调大需同步调整 clamd 配置
    maxUploadBytes: Number(process.env["MAX_UPLOAD_BYTES"] ?? "26214400"),
    maxZipEntries: Number(process.env["MAX_ZIP_ENTRIES"] ?? "2000"),
    maxZipTotalUncompressed: Number(
      process.env["MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES"] ?? "268435456",
    ),
    maxZipCompressionRatio: Number(
      process.env["MAX_ZIP_COMPRESSION_RATIO"] ?? "100",
    ),
  };
}

/** 文件名校验：非空、≤255 字节、无路径分隔符/控制字符/NUL、不允许 . / .. */
export function validateFilename(rawName: string): string {
  const name = rawName.trim();
  if (
    name.length === 0 ||
    name === "." ||
    name === ".." ||
    Buffer.byteLength(name, "utf8") > MAX_FILENAME_BYTES
  ) {
    throw new FileGuardError(
      "filename_invalid",
      `文件名非法（空/过长/保留名）: ${trunc(name)}`,
    );
  }
  if (
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0") ||
    // eslint-disable-next-line no-control-regex -- 检测控制字符正是本检查的目的
    /[\x00-\x1f\x7f]/.test(name)
  ) {
    throw new FileGuardError(
      "filename_invalid",
      `文件名含路径或控制字符: ${trunc(name)}`,
    );
  }
  return name;
}

function trunc(s: string): string {
  return s.length > 40 ? `${s.slice(0, 40)}…` : s;
}

/** magic 嗅探 → 家族；无法识别且非可解码文本即拒绝（不允许"未知二进制"） */
export function detectMagicFamily(bytes: Buffer): MagicFamily {
  if (bytes.subarray(0, 1024).indexOf(Buffer.from("%PDF-")) === 0) return "pdf";
  // %PDF- 规范上允许前置 junk，但安全策略只接受 0 偏移（严格，防伪装拼接）
  if (bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    return "zip";
  }
  // OLE2 复合文档（MSG；旧 Office 二进制同 magic，但白名单只放行 .msg）
  if (
    bytes.length >= 8 &&
    bytes
      .subarray(0, 8)
      .equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))
  ) {
    return "ole";
  }
  for (const m of IMAGE_MAGICS) {
    if (bytes.subarray(0, m.head.length).equals(m.head)) return "image";
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
    bytes.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return "image";
  }
  if (looksLikeText(bytes)) return "text";
  throw new FileGuardError(
    "content_undetectable",
    "无法识别文件内容类型（magic 与文本解码均失败）",
  );
}

function looksLikeText(bytes: Buffer): boolean {
  if (bytes.length === 0) return true; // 空文件按文本处理（解析阶段再按空文档质检）
  let suspicious = 0;
  for (const b of bytes) {
    if (b === 0) return false; // NUL 字节视为二进制
    if (b < 0x09 || (b > 0x0d && b < 0x20) || b === 0x7f) suspicious++;
  }
  if (suspicious / bytes.length > 0.01) return false;
  try {
    // 仅 UTF-8 视为文本；GBK 等遗留编码在上传门禁明确拒绝（限制项，见台账）
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** 声明 MIME → 期望家族；不在白名单的 MIME 一律拒绝 */
export function mimeFamily(declared: string): MagicFamily {
  const mime = declared.split(";")[0]!.trim().toLowerCase();
  const texty = new Set([
    "text/plain",
    "text/markdown",
    "text/csv",
    "text/tab-separated-values",
    "application/json",
    "application/xml",
    "text/xml",
    "text/html",
    "message/rfc822",
    "application/json5",
  ]);
  const imagy = new Set([
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/tiff",
  ]);
  const ooxml = new Set([
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ]);
  if (texty.has(mime)) return "text";
  if (mime === "application/pdf") return "pdf";
  if (mime === "application/zip" || mime === "application/x-zip-compressed") {
    return "zip";
  }
  if (ooxml.has(mime)) return "zip";
  if (imagy.has(mime)) return "image";
  if (
    mime === "application/vnd.ms-outlook" ||
    mime === "application/x-ole-storage"
  ) {
    return "ole";
  }
  throw new FileGuardError(
    "mime_not_allowed",
    `声明的 MIME 类型不在允许清单: ${trunc(declared)}`,
  );
}

export interface ZipEntryInfo {
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  encrypted: boolean;
}

/** 解析 ZIP 中央目录（只读元数据，不解压）；损坏即抛 zip_invalid */
export function parseZipCentralDirectory(bytes: Buffer): ZipEntryInfo[] {
  const eocdSig = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  const minTail = 22;
  if (bytes.length < minTail) {
    throw new FileGuardError("zip_invalid", "ZIP 过短，缺少中央目录");
  }
  let eocd = -1;
  const scanStart = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - minTail; i >= scanStart; i--) {
    if (bytes.subarray(i, i + 4).equals(eocdSig)) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new FileGuardError("zip_invalid", "缺少 ZIP 结束记录（EOCD）");
  }
  const entryCount = bytes.readUInt16LE(eocd + 10);
  const cdOffset = bytes.readUInt32LE(eocd + 16);
  const entries: ZipEntryInfo[] = [];
  let p = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    if (p + 46 > bytes.length) {
      throw new FileGuardError("zip_invalid", "ZIP 中央目录被截断");
    }
    if (bytes.readUInt32LE(p) !== 0x02014b50) {
      throw new FileGuardError("zip_invalid", "ZIP 中央目录签名损坏");
    }
    const flags = bytes.readUInt16LE(p + 8);
    const compressedSize = bytes.readUInt32LE(p + 20);
    const uncompressedSize = bytes.readUInt32LE(p + 24);
    const nameLen = bytes.readUInt16LE(p + 28);
    const extraLen = bytes.readUInt16LE(p + 30);
    const commentLen = bytes.readUInt16LE(p + 32);
    const nameEnd = p + 46 + nameLen;
    if (nameEnd > bytes.length) {
      throw new FileGuardError("zip_invalid", "ZIP 条目名被截断");
    }
    entries.push({
      name: bytes.subarray(p + 46, nameEnd).toString("utf8"),
      compressedSize,
      uncompressedSize,
      encrypted: (flags & 0x1) !== 0,
    });
    p = nameEnd + extraLen + commentLen;
  }
  return entries;
}

/** ZIP 条目级安全检查（压缩炸弹/穿越/嵌套/加密/超限） */
export function inspectZipEntries(
  entries: ZipEntryInfo[],
  limits: UploadLimits,
): void {
  if (entries.length > limits.maxZipEntries) {
    throw new FileGuardError(
      "zip_bomb",
      `ZIP 条目数超限: ${entries.length} > ${limits.maxZipEntries}`,
    );
  }
  let total = 0;
  for (const e of entries) {
    total += e.uncompressedSize;
    if (total > limits.maxZipTotalUncompressed) {
      throw new FileGuardError(
        "zip_bomb",
        `ZIP 声明展开总量超限（>${limits.maxZipTotalUncompressed} 字节）`,
      );
    }
    if (
      e.compressedSize > 0 &&
      e.uncompressedSize / e.compressedSize > limits.maxZipCompressionRatio
    ) {
      throw new FileGuardError(
        "zip_bomb",
        `ZIP 条目压缩比异常（疑似炸弹）: ${trunc(e.name)}`,
      );
    }
    if (
      e.name.includes("..") ||
      e.name.startsWith("/") ||
      e.name.includes("\\") ||
      e.name.includes("\0") ||
      /^[a-z]:/i.test(e.name)
    ) {
      throw new FileGuardError(
        "zip_path_traversal",
        `ZIP 条目名疑似路径穿越: ${trunc(e.name)}`,
      );
    }
    if (e.encrypted) {
      // fail closed：加密内容不进入自动扫描管线（设计 §4.1"不能绕过安全扫描"）
      throw new FileGuardError(
        "zip_encrypted",
        `ZIP 含加密条目，自动处理不支持: ${trunc(e.name)}`,
      );
    }
    const ext = e.name.split(".").pop()?.toLowerCase() ?? "";
    if (e.name.includes(".") && ARCHIVE_ENTRY_EXTS.has(ext)) {
      throw new FileGuardError(
        "zip_nested_archive",
        `ZIP 内嵌套压缩包（受控展开不允许嵌套）: ${trunc(e.name)}`,
      );
    }
  }
}

export interface FileGuardResult {
  filename: string;
  extension: string;
  family: MagicFamily;
  declaredMime: string;
}

/** 上传门禁：文件名 + 扩展名白名单 + MIME 白名单 + magic 三方一致性 + ZIP 深检 */
export function runFileGuards(input: {
  filename: string;
  declaredMime: string;
  bytes: Buffer;
  limits: UploadLimits;
}): FileGuardResult {
  const filename = validateFilename(input.filename);
  const parts = filename.split(".");
  const extension =
    parts.length > 1 ? (parts.pop() as string).toLowerCase() : "";
  if (!extension || !(extension in EXTENSION_FAMILY)) {
    throw new FileGuardError(
      "extension_not_allowed",
      `扩展名不在允许清单: ${trunc(filename)}`,
    );
  }
  const expected = EXTENSION_FAMILY[extension]!;
  const fromMime = mimeFamily(input.declaredMime);
  const fromMagic = detectMagicFamily(input.bytes);
  if (expected !== fromMime || expected !== fromMagic) {
    throw new FileGuardError(
      "magic_mismatch",
      `扩展名/MIME/magic 不一致（伪装文件）: ext=${extension} 声明MIME=${trunc(input.declaredMime)} 实测家族=${fromMagic}`,
    );
  }
  if (fromMagic === "zip") {
    const entries = parseZipCentralDirectory(input.bytes);
    inspectZipEntries(entries, input.limits);
    if (OOXML_EXTENSIONS.has(extension)) {
      const hasMarker = entries.some((e) => e.name === "[Content_Types].xml");
      if (!hasMarker) {
        throw new FileGuardError(
          "ooxml_marker_missing",
          `OOXML 缺少 [Content_Types].xml（伪装的 ${extension}）`,
        );
      }
    }
  }
  return {
    filename,
    extension,
    family: fromMagic,
    declaredMime: input.declaredMime.split(";")[0]!.trim().toLowerCase(),
  };
}
