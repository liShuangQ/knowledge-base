/**
 * ToolRegistry（设计 §10.4）：工具注册与允许集解析。
 * - 注册即校验：名称合法（标识符、无 shell/http/sql 暗示）、不重复、readOnly
 *   类型约束、schema 必须是严格 ZodObject（未知字段拒绝）；
 * - getAllowed(name, principal)：未注册 → undefined（unknown_tool 拒绝）；
 *   已注册但主体无权（per-tool allow hook，如 query_business_api 白名单）
 *   → undefined（对模型等价于「工具不存在」，不泄露工具面）；
 * - declarations()：暴露给模型的 function 声明（JSON Schema 由 zodToJsonSchema 生成）。
 */
import type { z } from "zod";
import type { ToolDeclaration } from "../model/types.js";
import { zodToJsonSchema, type ToolDefinition } from "./tool.js";

export class ToolRegistrationError extends Error {}

/** 危险名称模式：注册即拒绝（纵深防御——类型层已禁写操作，这里挡命名伪装） */
const DANGEROUS_NAME =
  /shell|exec|spawn|bash|sh_|curl|http_request|fetch_url|sql|query_db|write_file|read_file|eval|code_/i;

export interface PrincipalLike {
  tenant_id: string;
  principal_id: string;
  group_ids: string[];
  roles: string[];
}

/** 每工具可见性钩子：返回 false 即对该主体不可见（等价不存在） */
export type ToolVisibilityHook = (
  principal: PrincipalLike,
) => boolean | Promise<boolean>;

export interface RegisterToolOptions {
  visibility?: ToolVisibilityHook;
}

interface RegisteredTool {
  def: ToolDefinition;
  visibility?: ToolVisibilityHook;
}

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();

  /** 泛型入口：execute 的 args 按 inputSchema 精确推断（z.infer<S>） */
  register<S extends z.ZodTypeAny>(
    def: ToolDefinition<S>,
    opts: RegisterToolOptions = {},
  ): void {
    if (
      !def ||
      typeof def.name !== "string" ||
      !/^[a-z][a-z0-9_]{1,40}$/.test(def.name)
    ) {
      throw new ToolRegistrationError(`工具名非法: ${String(def?.name)}`);
    }
    if (DANGEROUS_NAME.test(def.name)) {
      throw new ToolRegistrationError(`工具名命中禁用模式: ${def.name}`);
    }
    if (def.readOnly !== true) {
      throw new ToolRegistrationError(
        "本 registry 只接受只读工具（readOnly: true）",
      );
    }
    // H2 加固：授权语义声明强制——缺声明即拒绝注册（防新增工具静默裸奔）
    if (def.authz !== "internal-pdp" && def.authz !== "loop-policy") {
      throw new ToolRegistrationError(
        `工具 ${def.name} 缺少 authz 声明（"internal-pdp" | "loop-policy"）`,
      );
    }
    if (this.tools.has(def.name)) {
      throw new ToolRegistrationError(`工具重复注册: ${def.name}`);
    }
    const ctor = def.inputSchema.constructor.name;
    if (ctor !== "ZodObject") {
      throw new ToolRegistrationError(
        `工具 ${def.name} 的 inputSchema 必须是 ZodObject（严格对象）`,
      );
    }
    this.tools.set(def.name, { def, visibility: opts.visibility });
  }

  /** 已注册工具名（审计/响应 meta 用） */
  names(): string[] {
    return [...this.tools.keys()];
  }

  /**
   * 解析「该主体可用的工具」。未注册或不可见都返回 undefined——
   * 模型越权提议未知工具时，执行器按 unknown_tool 拒绝并回写结构化结果。
   */
  async getAllowed(
    name: string,
    principal: PrincipalLike,
  ): Promise<ToolDefinition | undefined> {
    const entry = this.tools.get(name);
    if (!entry) return undefined;
    if (entry.visibility) {
      const visible = await entry.visibility(principal);
      if (!visible) return undefined;
    }
    return entry.def;
  }

  /** 暴露给模型的声明（只暴露对该主体可见的工具） */
  async declarations(principal: PrincipalLike): Promise<ToolDeclaration[]> {
    const decls: ToolDeclaration[] = [];
    for (const [name, entry] of this.tools) {
      if (entry.visibility && !(await entry.visibility(principal))) continue;
      decls.push({
        type: "function",
        function: {
          name,
          description: entry.def.description,
          parameters: zodToJsonSchema(entry.def.inputSchema as z.ZodTypeAny),
        },
      });
    }
    return decls;
  }
}
