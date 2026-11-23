import { afterEach, describe, expect, it } from "vitest";
import {
  assertEgressAllowed,
  EgressDeniedError,
  resetEgressAllowlist,
} from "../src/egress.js";

/** H2 出网白名单：私有段/容器服务名默认放行，公网需显式授权（fail closed）。 */
describe("assertEgressAllowed（出网主机白名单）", () => {
  afterEach(() => {
    delete process.env["EGRESS_ALLOWED_HOSTS"];
    resetEgressAllowlist();
  });

  it("私有网段与回环默认放行（企业内网是自管边界）", () => {
    expect(() =>
      assertEgressAllowed("http://10.1.7.241:3001/v1"),
    ).not.toThrow();
    expect(() => assertEgressAllowed("http://172.20.0.5:9200")).not.toThrow();
    expect(() => assertEgressAllowed("http://192.168.1.10:8080")).not.toThrow();
    expect(() => assertEgressAllowed("http://127.0.0.1:8081")).not.toThrow();
    expect(() => assertEgressAllowed("http://[::1]:9000")).not.toThrow();
  });

  it("无点主机名（容器内网服务名）默认放行", () => {
    expect(() => assertEgressAllowed("http://opensearch:9200")).not.toThrow();
    expect(() => assertEgressAllowed("http://keycloak:8080")).not.toThrow();
    expect(() =>
      assertEgressAllowed("http://llm-gateway:8000/v1"),
    ).not.toThrow();
  });

  it("公网域名未列入白名单即拒绝（fail closed）", () => {
    expect(() => assertEgressAllowed("https://api.openai.com/v1")).toThrow(
      EgressDeniedError,
    );
    expect(() => assertEgressAllowed("http://8.8.8.8:443")).toThrow(
      EgressDeniedError,
    );
    // 公网 IP 字面量同样必须授权（不能靠"无点"绕过）
    expect(() => assertEgressAllowed("http://1.2.3.4")).toThrow(
      EgressDeniedError,
    );
  });

  it("列入 EGRESS_ALLOWED_HOSTS 的公网主机放行（含端口粒度）", () => {
    process.env["EGRESS_ALLOWED_HOSTS"] =
      "api.openai.com,vendor.example.com:8443";
    resetEgressAllowlist();
    expect(() =>
      assertEgressAllowed("https://api.openai.com/v1"),
    ).not.toThrow();
    expect(() =>
      assertEgressAllowed("https://vendor.example.com:8443/path"),
    ).not.toThrow();
    // 端口不匹配：白名单限 8443，请求 443 → 拒绝
    expect(() => assertEgressAllowed("https://vendor.example.com")).toThrow(
      EgressDeniedError,
    );
  });

  it("无法解析的 URL 一律拒绝", () => {
    expect(() => assertEgressAllowed("not a url")).toThrow(EgressDeniedError);
  });
});
