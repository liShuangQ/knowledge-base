/**
 * clamd 客户端：INSTREAM 扫描 + PING 探活（Step 3 隔离扫描）。
 * 任何网络/协议错误都归一为 ClamdUnavailableError —— 调用方必须 fail closed：
 * 扫描不可用即不得让版本进入 parsing（实施计划 Step 3 验收语义）。
 */
import net from "node:net";

export interface ClamdConfig {
  host: string;
  port: number;
  /** 单次扫描的整体超时（含流传输与引擎扫描） */
  timeoutMs: number;
}

export class ClamdUnavailableError extends Error {}

export type ClamdScanResult =
  | { verdict: "clean"; raw: string }
  | { verdict: "infected"; signature: string; raw: string };

const CHUNK_SIZE = 32 * 1024;

function readResponse(socket: net.Socket, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(
      () =>
        reject(new ClamdUnavailableError(`clamd 响应超时（${timeoutMs}ms）`)),
      timeoutMs,
    );
    socket.on("data", (c: Buffer) => chunks.push(c));
    socket.on("end", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(new ClamdUnavailableError(`clamd 连接错误: ${err.message}`));
    });
  });
}

function connect(config: ClamdConfig): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: config.host, port: config.port });
    socket.once("connect", () => resolve(socket));
    socket.once("error", (err) =>
      reject(new ClamdUnavailableError(`clamd 不可达: ${err.message}`)),
    );
  });
}

/** PING/PONG 探活（健康检查用） */
export async function clamdPing(config: ClamdConfig): Promise<void> {
  const socket = await connect(config);
  try {
    const responsePromise = readResponse(
      socket,
      Math.min(config.timeoutMs, 5000),
    );
    socket.write("zPING\0");
    const raw = await responsePromise;
    if (!raw.includes("PONG")) {
      throw new ClamdUnavailableError(`clamd PING 响应异常: ${raw.trim()}`);
    }
  } finally {
    socket.destroy();
  }
}

/** INSTREAM 扫描：clean / infected；不可用即抛 ClamdUnavailableError */
export async function clamdScan(
  config: ClamdConfig,
  bytes: Buffer,
): Promise<ClamdScanResult> {
  const socket = await connect(config);
  try {
    const responsePromise = readResponse(socket, config.timeoutMs);
    socket.write("zINSTREAM\0");
    for (let off = 0; off < bytes.length; off += CHUNK_SIZE) {
      const chunk = bytes.subarray(off, off + CHUNK_SIZE);
      const header = Buffer.alloc(4);
      header.writeUInt32BE(chunk.length, 0);
      if (!socket.write(Buffer.concat([header, chunk]))) {
        // 背压：等待 drain，避免大文件撑爆发送缓冲
        await new Promise<void>((resolve, reject) => {
          socket.once("drain", resolve);
          socket.once("error", (err) =>
            reject(new ClamdUnavailableError(`clamd 连接错误: ${err.message}`)),
          );
        });
      }
    }
    socket.write(Buffer.from([0, 0, 0, 0])); // 零长度块结束流
    // z 命令的响应以 NUL 结尾（"stream: OK\0"）；先剥 NUL 再判后缀
    const raw = (await responsePromise).replace(/\0/g, "").trim();
    if (raw.startsWith("ERROR")) {
      throw new ClamdUnavailableError(`clamd 拒绝流: ${raw}`);
    }
    if (raw.endsWith("FOUND")) {
      const signature = raw.replace(/^stream:\s*/, "").replace(/\s*FOUND$/, "");
      return { verdict: "infected", signature, raw };
    }
    if (raw.endsWith("OK")) {
      return { verdict: "clean", raw };
    }
    throw new ClamdUnavailableError(`clamd 响应无法解析: ${raw}`);
  } finally {
    socket.destroy();
  }
}

/** 从环境变量构造 clamd 配置（容器内注入 CLAMAV_HOST/PORT；本地直跑走 .env） */
export function clamdConfigFromEnv(): ClamdConfig {
  return {
    host: process.env["CLAMAV_HOST"] ?? "localhost",
    port: Number(process.env["CLAMAV_PORT"] ?? "3310"),
    timeoutMs: Number(process.env["CLAMAV_TIMEOUT_MS"] ?? "120000"),
  };
}
