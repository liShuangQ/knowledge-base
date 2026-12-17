/**
 * Step 12 可观测出口：
 * - GET /metrics：Prometheus 文本（必须 Bearer TELEMETRY_METRICS_TOKEN，
 *   H2 加固：未配置 token 时 fail closed 401——此前未配置即完全开放，
 *   实测匿名可读路由拓扑/token 消耗画像；比较用 timingSafeEqual 防时序探测；
 *   指标只含计数/耗时/存量，无内容字段）
 * - GET /admin/telemetry/snapshot：kb-platform（ADR-0009：全局数据）——指标文本 + 最近 trace 树
 * - GET /admin/telemetry/dashboard：kb-platform——内置本地看板（零外部依赖，
 *   轮询 snapshot 渲染；区分简单查询与 Agent 查询、任务积压、撤权、token）
 * 管理端出口走 authenticate+requirePlatform（ADR-0009）；trace 数据构造层即脱敏。
 */
import { timingSafeEqual } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { registry, tracer } from "../lib/telemetry.js";

export interface TelemetryRoutesOptions {
  metricsToken: string | null;
}

/** 常数时间比较（timingSafeEqual 要求等长；token 值不因比较耗时泄露） */
function tokenEquals(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const telemetryRoutes: FastifyPluginAsync<
  TelemetryRoutesOptions
> = async (app, opts) => {
  // ADR-0009：指标与 trace 是全进程全局数据（跨租户），租户级 kb-admin 不得读取；
  // 平台观测面收紧到 kb-platform（蕴含 kb-admin）
  const guard = { preHandler: [app.authenticate, app.requirePlatform] };

  app.get("/metrics", { schema: { hide: true } }, async (req, reply) => {
    // /metrics 保持静态 token（Prometheus 抓取口径，与用户角色体系正交；ADR-0009 §2）
    // fail closed：token 未配置 → 拒绝（此前是"未配置即开放"，方向反了）
    const expected = opts.metricsToken;
    const provided = req.headers.authorization?.startsWith("Bearer ")
      ? req.headers.authorization.slice("Bearer ".length)
      : "";
    if (!expected || !tokenEquals(provided, expected)) {
      return reply.status(401).send({
        error: {
          code: "unauthorized",
          message: expected
            ? "metrics 需要 Bearer TELEMETRY_METRICS_TOKEN"
            : "metrics 未配置 TELEMETRY_METRICS_TOKEN（fail closed）",
          request_id: req.id,
        },
      });
    }
    reply.header("content-type", "text/plain; version=0.0.4; charset=utf-8");
    return registry.render();
  });

  app.get(
    "/admin/telemetry/snapshot",
    { ...guard, schema: { hide: true } },
    async () => ({
      generated_at: new Date().toISOString(),
      metrics: registry.render(),
      traces: tracer.recentTraces(30),
    }),
  );

  app.get(
    "/admin/telemetry/dashboard",
    { ...guard, schema: { hide: true } },
    async (_req, reply) => {
      reply.header("content-type", "text/html; charset=utf-8");
      return DASHBOARD_HTML;
    },
  );

  app.get(
    "/admin/telemetry/traces",
    { ...guard, schema: { hide: true } },
    async () => ({
      traces: tracer.recentTraces(50),
    }),
  );
};

/** 内置看板：单文件 HTML，无外部资源（file:// 与内网均可用） */
const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>KB 可观测看板（本地等价）</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
         margin: 0; background: #f6f7f9; color: #1c1e21; }
  header { background: #14213d; color: #fff; padding: 14px 22px; }
  header h1 { font-size: 17px; margin: 0; }
  header small { opacity: .75; }
  main { display: grid; gap: 14px; padding: 18px 22px; grid-template-columns: repeat(auto-fit,minmax(300px,1fr)); }
  .card { background: #fff; border: 1px solid #e3e6ea; border-radius: 10px; padding: 12px 14px;
          box-shadow: 0 1px 2px rgba(16,24,40,.04); }
  .card h2 { font-size: 13px; margin: 0 0 8px; color: #5b6472; letter-spacing: .04em; }
  .kv { display: flex; justify-content: space-between; font-size: 13px; padding: 3px 0;
        border-bottom: 1px dashed #eef0f3; font-variant-numeric: tabular-nums; }
  .kv b { font-weight: 600; }
  .bar { height: 8px; background: #e9edf2; border-radius: 4px; overflow: hidden; margin-top: 4px; }
  .bar > i { display: block; height: 100%; background: #2f6fed; }
  .warn { color: #b54708; } .ok { color: #067647; }
  pre { font-size: 11px; overflow: auto; max-height: 320px; background: #0d1117; color: #9fe0af;
        padding: 10px; border-radius: 8px; }
  .trace { border-left: 3px solid #2f6fed; margin: 6px 0; padding-left: 8px; font-size: 12px; }
  .trace .span { margin: 2px 0; }
  .trace .ms { color: #5b6472; }
  @media (prefers-color-scheme: dark) {
    body { background: #0d1117; color: #e6edf3; }
    .card { background: #161b22; border-color: #30363d; }
    .card h2 { color: #8b949e; }
    .kv { border-color: #21262d; }
    .bar { background: #21262d; }
  }
</style>
</head>
<body>
<header>
  <h1>KB 可观测看板 <small>（/admin/telemetry/dashboard · 每 5s 轮询 snapshot）</small></h1>
</header>
<main id="grid"></main>
<div id="authbar" style="display:none;padding:10px 22px;font-size:13px">
  <label>访问令牌（kb-platform 用户 Bearer）：
    <input id="token" type="password" size="48" placeholder="粘贴 access_token"
           style="font-family:monospace;font-size:12px">
  </label>
  <button id="save" style="margin-left:8px">保存并拉取</button>
  <span id="authhint" style="margin-left:10px;color:#b54708"></span>
</div>
<script>
const q = (s) => document.querySelector(s);
const grid = () => document.getElementById('grid');
const TOKEN_KEY = 'kb.telemetry.token';

function authHeader() {
  const t = sessionStorage.getItem(TOKEN_KEY) || '';
  return t ? { authorization: 'Bearer ' + t } : {};
}

// R6 修复：snapshot 强制 Bearer（kb-platform）；页面脚本此前不带凭据，
// 浏览器直接打开固定 401。现在：无令牌时展示令牌输入条（令牌仅存
// sessionStorage，不落 localStorage/URL）；保存后每次轮询带 Bearer。
async function tick() {
  const token = sessionStorage.getItem(TOKEN_KEY);
  document.getElementById('authbar').style.display = token ? 'none' : 'block';
  try {
    const res = await fetch('/admin/telemetry/snapshot', { headers: authHeader() });
    if (res.status === 401) {
      document.getElementById('authhint').textContent = '令牌无效或过期（401）——重新登录后粘贴新令牌';
      document.getElementById('authbar').style.display = 'block';
      if (!token) grid().innerHTML = card('看板', '<div class="kv"><span>等待令牌</span><b class="warn">在上方粘贴 kb-platform 用户的 access_token</b></div>');
      return;
    }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    document.getElementById('authhint').textContent = '';
    render(await res.json());
  } catch (e) {
    grid().innerHTML = card('看板', '<div class="kv"><span>拉取失败</span><b class="warn">' + e.message + '</b></div>');
  }
}
document.getElementById('save').addEventListener('click', () => {
  const v = document.getElementById('token').value.trim();
  if (v) sessionStorage.setItem(TOKEN_KEY, v);
  tick();
});

function parsePrometheus(text) {
  const samples = [];
  for (const line of text.split('\\n')) {
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([a-z_0-9]+)(\\{[^}]*\\})?\\s+(.+)$/);
    if (!m) continue;
    const labels = {};
    if (m[2]) {
      for (const part of m[2].slice(1, -1).split(',')) {
        const i = part.indexOf('=');
        labels[part.slice(0, i)] = part.slice(i + 2, -1);
      }
    }
    samples.push({ name: m[1], labels, value: parseFloat(m[3]) });
  }
  return samples;
}

function sum(name, filter) {
  return parse.last.filter(s => s.name === name && (!filter || filter(s)))
    .reduce((a, s) => a + s.value, 0);
}

function pctFromHist(name, p) {
  const sfx = '_bucket';
  const buckets = parse.last.filter(s => s.name === name + sfx && s.labels.le !== '+Inf')
    .sort((a, b) => parseFloat(a.labels.le) - parseFloat(b.labels.le));
  const count = sum(name + '_count');
  if (!count || !buckets.length) return null;
  const target = count * p;
  let acc = 0;
  for (const b of buckets) { acc += b.value; if (acc >= target) return parseFloat(b.labels.le); }
  return null;
}

function kv(label, value, cls) {
  return '<div class="kv"><span>' + label + '</span><b class="' + (cls || '') + '">' + value + '</b></div>';
}

function card(title, inner) {
  return '<section class="card"><h2>' + title + '</h2>' + inner + '</section>';
}

function renderTraces(traces) {
  if (!traces.length) return '<i style="font-size:12px;color:#888">暂无 trace（触发一次查询后刷新）</i>';
  return traces.slice(0, 8).map(t => {
    const spans = t.spans.map(s =>
      '<div class="span">' + s.name + ' <span class="ms">' + (s.durationMs ?? 0) + 'ms · ' + s.status + '</span></div>'
    ).join('');
    return '<div class="trace"><b style="font-family:monospace;font-size:11px">' + t.traceId.slice(0, 16) + '…</b>' + spans + '</div>';
  }).join('');
}

function render(data) {
  parse.last = parsePrometheus(data.metrics);
  const simple = sum('kb_query_requests_total', s => s.labels.route !== 'agent');
  const agentQ = sum('kb_query_requests_total', s => s.labels.route === 'agent');
  const errors = sum('kb_http_requests_total', s => s.labels.status_class === '5xx');
  const denied = sum('kb_acl_denied_total');
  const revoked = sum('kb_revocation_propagation_total');
  const tokensIn = sum('kb_generation_tokens_total', s => s.labels.direction === 'input');
  const tokensOut = sum('kb_generation_tokens_total', s => s.labels.direction === 'output');
  const degraded = sum('kb_degraded_total');
  const backlog = parse.last.filter(s => s.name === 'kb_job_backlog').reduce((a, s) => a + s.value, 0);
  const p50 = pctFromHist('kb_query_duration_seconds', 0.5);
  const p95 = pctFromHist('kb_query_duration_seconds', 0.95);
  const maxBar = Math.max(simple, agentQ, 1);
  grid().innerHTML =
    card('查询流量（简单 vs Agent）',
      kv('简单查询', simple) + kv('Agent 查询', agentQ) + kv('降级次数', degraded, degraded ? 'warn' : 'ok') +
      '<div class="bar"><i style="width:' + (simple / maxBar * 100) + '%"></i></div>' +
      '<div class="bar"><i style="width:' + (agentQ / maxBar * 100) + '%;background:#f59e0b"></i></div>') +
    card('延迟（kb_query_duration_seconds）',
      kv('P50', p50 === null ? '-' : p50 + 's') + kv('P95', p95 === null ? '-' : p95 + 's') +
      kv('HTTP 5xx', errors, errors ? 'warn' : 'ok')) +
    card('权限与治理',
      kv('PDP 拒绝', denied) + kv('撤权/删除传播', revoked) + kv('任务积压', backlog, backlog > 20 ? 'warn' : 'ok')) +
    card('Token 计量',
      kv('输入 tokens', tokensIn) + kv('输出 tokens', tokensOut)) +
    card('最近 trace（脱敏：仅名称/耗时/状态）', renderTraces(data.traces));
}

parse.last = [];
tick();
setInterval(tick, 5000);
</script>
</body>
</html>`;
