/**
 * Step 12 k6 压测冒烟（make perf-smoke）。
 * 场景（顺序错峰执行，全部真实打 API）：
 *  1. query_cache   —— 同一问题重复（安全查询缓存命中路径，测吞吐）
 *  2. query_unique  —— 每次唯一问题（缓存必然 miss：真实检索+生成路径，测延迟）
 *  3. upload        —— 小文档上传（摄入 API 路径；worker 异步解析）
 *  4. mixed         —— 查询+上传混合并发
 * 环境变量：PERF_BASE_URL（默认 http://localhost:8080）、PERF_KC_URL、
 * PERF_KC_REALM、PERF_USER、PERF_PASSWORD、PERF_DURATION_S、PERF_REPORT_DIR
 * 指标：http_req_duration（P50/P95/P99）、http_req_failed、checks、吞吐。
 */
import http from "k6/http";
import { check, sleep } from "k6";
import { Counter } from "k6/metrics";

const BASE = __ENV.PERF_BASE_URL || "http://localhost:8080";
const KC_URL = __ENV.PERF_KC_URL || "http://localhost:8081";
const KC_REALM = __ENV.PERF_KC_REALM || "kb-local";
const USER = __ENV.PERF_USER || "alice";
const PASSWORD = __ENV.PERF_PASSWORD || "alice-local-dev";
const DUR = Number(__ENV.PERF_DURATION_S || 30);

const refused = new Counter("kb_refused_total");

export const options = {
  scenarios: {
    query_cache: {
      executor: "ramping-vus",
      exec: "queryCache",
      startVUs: 0,
      stages: [
        { duration: "5s", target: 5 },
        { duration: `${DUR}s`, target: 5 },
        { duration: "5s", target: 0 },
      ],
      gracefulRampDown: "5s",
      startTime: "0s",
    },
    query_unique: {
      executor: "constant-vus",
      exec: "queryUnique",
      vus: 2,
      duration: `${DUR}s`,
      startTime: `${DUR + 15}s`,
      gracefulStop: "30s",
    },
    upload: {
      executor: "constant-vus",
      exec: "uploadSmall",
      vus: 2,
      duration: `${DUR}s`,
      startTime: `${2 * DUR + 30}s`,
      gracefulStop: "10s",
    },
    mixed: {
      executor: "constant-vus",
      exec: "mixedOne",
      vus: 3,
      duration: `${DUR}s`,
      startTime: `${3 * DUR + 45}s`,
      gracefulStop: "30s",
    },
  },
  thresholds: {
    // 门禁：4xx/5xx 比例（认证失败/服务器错误都算失败；拒答 200 不算）
    http_req_failed: ["rate<0.05"],
  },
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max"],
};

let token = "";
let seq = 0;

export function setup() {
  const res = http.post(
    `${KC_URL}/realms/${KC_REALM}/protocol/openid-connect/token`,
    {
      grant_type: "password",
      client_id: "kb-test",
      username: USER,
      password: PASSWORD,
    },
    { timeout: "15s" },
  );
  if (res.status !== 200) {
    throw new Error(`token 获取失败: ${res.status} ${res.body.slice(0, 200)}`);
  }
  return { token: res.json("access_token") };
}

function ask(token, question) {
  const res = http.post(`${BASE}/query`, JSON.stringify({ question }), {
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    timeout: "120s",
  });
  const ok = check(res, {
    "query 200": (r) => r.status === 200,
  });
  if (ok && res.json("mode") === "refusal") refused.add(1);
  return res;
}

const SEED_MD = [
  "# 压测种子文档",
  "",
  "本文件由 perf-smoke 自动生成，用于测量上传与摄入路径吞吐。",
  ...Array.from(
    { length: 40 },
    (_, i) => `压测段落 ${i}：混合检索吞吐与上传并发采样行。`,
  ),
].join("\n");

export function queryCache(data) {
  ask(data.token, "差旅报销制度的报销流程是什么");
  sleep(0.2);
}

export function queryUnique(data) {
  seq += 1;
  ask(data.token, `差旅报销制度 报销流程 压测编号 ${seq}-${Date.now()}`);
  sleep(0.5);
}

export function uploadSmall(data) {
  seq += 1;
  const res = http.post(
    `${BASE}/documents`,
    http.file(
      new Uint8Array(Array.from(SEED_MD).map((c) => c.charCodeAt(0))),
      `perf-seed-${seq}-${Date.now()}.md`,
      "text/markdown",
    ),
    {
      headers: { authorization: `Bearer ${data.token}` },
      timeout: "60s",
    },
  );
  check(res, { "upload 2xx": (r) => r.status >= 200 && r.status < 300 });
  sleep(0.5);
}

export function mixedOne(data) {
  if (Math.random() < 0.7) {
    queryUnique(data);
  } else {
    uploadSmall(data);
  }
}

export function handleSummary(data) {
  return {
    stdout: textSummary(data),
    [`${__ENV.PERF_REPORT_DIR || "/tmp"}/k6-summary.json`]: JSON.stringify(
      data,
      null,
      2,
    ),
  };
}

// k6 内置 textSummary 已在新版本移除——轻量 JSON 摘要兜底
function textSummary(data) {
  const s = data.metrics;
  const line = (name, m) =>
    `${name}: ${m ? JSON.stringify(m.summary || m) : "-"}`;
  return [
    "k6 perf-smoke 摘要：",
    line("http_req_duration", s.http_req_duration),
    line("http_reqs", s.http_reqs),
    line("http_req_failed", s.http_req_failed),
    line("checks", s.checks),
  ].join("\n");
}
