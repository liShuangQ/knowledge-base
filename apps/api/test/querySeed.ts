/**
 * 兼容 shim：种子/清理助手已迁至 src/eval/seed.ts（评测中心产品化：
 * runner 进 src 后不再允许 src 反向依赖 test 目录）。
 * 本文件仅为既有测试导入路径保持不变，禁止新增直接依赖。
 */
export * from "../src/eval/seed.js";
