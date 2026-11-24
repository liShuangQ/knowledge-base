import { describe, expect, it } from "vitest";
import { isTokenBeforeFence } from "../src/principal.js";

/**
 * 身份变更栅栏判定（ADR-0006 §4）。issuedAt 与 tokenNotBefore 都是 Keycloak 签发时钟的
 * epoch 秒——栅栏值 = 变更完成后现签 token 的 iat + 1，所以「iat ≤ 读数」的旧 token 全部被拒，
 * 且不需要任何时钟容差。
 */
describe("isTokenBeforeFence（身份变更栅栏）", () => {
  it("无栅栏（NULL）时一律放行——与引入栅栏前行为一致", () => {
    expect(isTokenBeforeFence(1, null)).toBe(false);
    expect(isTokenBeforeFence(undefined, null)).toBe(false);
  });

  it("签发早于栅栏：拒绝", () => {
    expect(isTokenBeforeFence(999, 1000)).toBe(true);
    expect(isTokenBeforeFence(1, 1000)).toBe(true);
  });

  it("签发等于或晚于栅栏：放行", () => {
    expect(isTokenBeforeFence(1000, 1000)).toBe(false);
    expect(isTokenBeforeFence(1001, 1000)).toBe(false);
  });

  it("恰好覆盖「持续刷新」场景：变更前最后一秒签发的 token 也被拒", () => {
    // 变更在第 500 秒内完成，随后现签 token 的 iat=500 → 栅栏 501。
    // 被撤权者哪怕在第 500 秒（变更前）刚刷新过，那张 token 的 iat=500 < 501
    expect(isTokenBeforeFence(500, 501)).toBe(true);
    // 变更后重新登录（iat≥501）才通过
    expect(isTokenBeforeFence(501, 501)).toBe(false);
  });

  it("栅栏已设而 token 没有 iat 或 iat 非法：fail closed", () => {
    expect(isTokenBeforeFence(undefined, 1000)).toBe(true);
    expect(isTokenBeforeFence(Number.NaN, 1000)).toBe(true);
    expect(isTokenBeforeFence(Number.POSITIVE_INFINITY, 1000)).toBe(true);
  });
});
