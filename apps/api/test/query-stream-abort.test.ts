/**
 * R8 回归：/query/stream 断连取消。
 *
 * 此前：客户端断连（关浏览器/网络中断）后，服务端继续跑完
 * 检索→重排→生成→校验全链路（结果写进无人消费的连接），
 * 昂贵阶段空转 + query_run 落一条无主记录。
 *
 * 修复后：req.raw close → AbortController → 阶段边界
 * checkAborted 抛 QueryAbortedError → 不再进入后续阶段、
 * 不落库、不发事件（连接已死，写了也失败）。
 *
 * 断连模拟需要真实 TCP 连接（app.inject 模拟不出半途断开）——
 * 测试在随机端口启动 app（生成阶段人为延迟 1.5s，保证断连落在
 * generating 阶段进行中），用 node:http 发请求收到首个 progress
 * 帧后主动 destroy socket。
 */
import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import {
  DeterministicMockGenerator,
  type GenerationInput,
  type GenerationProvider,
} from "../src/services/generationService.js";
import { fetchToken, auth, migrateWithLock } from "./helpers.js";
import { getPool } from "../src/lib/db.js";

let app: FastifyInstance;
let baseUrl = "";
let aliceToken: string;

/** 慢生成器：包一层 mock，但人为延迟（断连落在 generating 阶段内） */
function slowGenerator(delayMs: number): GenerationProvider {
  const mock = new DeterministicMockGenerator();
  return {
    model: mock.model,
    async generate(input: GenerationInput) {
      await new Promise((r) => setTimeout(r, delayMs));
      return mock.generate(input);
    },
  };
}

beforeAll(async () => {
  await migrateWithLock();
  app = await buildApp({
    queryDeps: { generator: slowGenerator(1500) },
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  if (!addr || typeof addr === "string") throw new Error("listen 失败");
  baseUrl = `http://127.0.0.1:${addr.port}`;
  aliceToken = await fetchToken("alice");
}, 60_000);

afterAll(async () => {
  await app.close().catch(() => undefined);
});

/** 发流式请求，收到首个 progress 帧后断开连接 */
async function streamThenAbort(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const req = http.request(
      `${baseUrl}/query/stream`,
      {
        method: "POST",
        headers: {
          ...auth(aliceToken),
          "content-type": "application/json",
        },
      },
      (res) => {
        res.setEncoding("utf8");
        res.on("data", () => {
          // 收到任意字节（首个 progress 帧）即断连
          req.destroy();
          resolve();
        });
        res.on("error", () => undefined); // ECONNRESET 预期内
      },
    );
    req.on("error", (err) => {
      // destroy 触发的 ECONNRESET 不是失败
      if ((err as NodeJS.ErrnoException).code !== "ECONNRESET") reject(err);
    });
    req.end(JSON.stringify({ question: "差旅报销的流程是什么" }));
  });
}

describe("R8：/query/stream 断连取消", () => {
  it(
    "客户端断连 → 后续阶段不再执行、query_run 不落无主记录",
    { timeout: 60_000 },
    async () => {
      // 以本用例开始时刻为基线（不依赖「最近 N 秒」窗口——串行模式下
      // 前序文件的 query_run 行可能恰好落在滑动窗口内造成误判）
      const started = new Date();
      const countSince = async (): Promise<number> => {
        const r = await getPool().query<{ n: number }>(
          `SELECT COUNT(*)::int AS n FROM query_run
            WHERE principal_id = 'user:user-alice' AND created_at > $1`,
          [started.toISOString()],
        );
        return r.rows[0]!.n;
      };
      const beforeN = await countSince();

      await streamThenAbort();

      // 慢生成器 1.5s + abort 传播——给足时间（若未取消，请求会在 1.5s
      // 后完成并落库；若取消，QueryAbortedError 在生成后阶段边界抛出）
      await new Promise((r) => setTimeout(r, 3000));

      // 断连的查询不 persist（服务端日志同时给出「query stream aborted」）
      expect(await countSince()).toBe(beforeN);
    },
  );
});
