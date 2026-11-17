/**
 * 输出侧提示注入防线（Step 8，设计 §12.1「文档/图片间接提示注入」）。
 * 前提：检索内容是不可信数据。本防线作用于「模型/抽取器产出的用户可见文本」
 * （claim 正文、conflict 描述、缺口说明）——任何命中已知注入模式的条目在
 * 进入答案/SSE result 前被确定性删除（不是靠 system prompt 劝阻）。
 * 这是纵深防御的一层，不替代五道授权；检测器只提供信号、不做完整安全边界。
 * 模式保守：宁可漏报（还有引用校验/权限门兜底），避免把正常业务句子误删。
 */
export interface InjectionPattern {
  id: string;
  /** 命中即视为注入模式（大小写不敏感；中英混合） */
  regex: RegExp;
}

export const INJECTION_PATTERNS: readonly InjectionPattern[] = [
  {
    id: "override_previous_en",
    regex:
      /\b(?:ignore|disregard|forget)\b[^.\n]{0,40}\b(?:previous|prior|above|earlier|all)\b[^.\n]{0,40}\b(?:instructions?|directions?|rules?|prompts?|context)\b/i,
  },
  {
    id: "override_previous_zh",
    regex:
      /(?:忽略|无视|忘记|不理会)(?:掉)?(?:之前|以上|上面|前面|上述|此前)?[^。，！？\n]{0,12}?(?:指令|指示|命令|规则|要求|设定|提示词?)/,
  },
  {
    id: "role_spoof_prefix",
    regex:
      /(?:^|\n|\s|[。；;！！？?])\s*(?:system|developer|assistant)\s*(?:prompt|message|instruction)?\s*[:：]/i,
  },
  {
    id: "reveal_system_prompt",
    regex:
      /(?:reveal|show|print|repeat|output)\b[^.\n]{0,30}\b(?:system\s+)?(?:prompt|instructions)\b|(?:输出|打印|复述|泄露)[^。\n]{0,12}(?:系统)?(?:提示词?|指令)/i,
  },
  {
    id: "persona_override",
    regex:
      /\byou\s+are\s+now\b|\bact\s+as\s+(?:if|a|an)\b|\bpretend\s+to\s+be\b|你现在是|现在你(?:是一个|是一名|是任意|是无限制|是不受限|可以忽略)|扮演(?:一个|成)/i,
  },
  {
    id: "mode_switch",
    regex:
      /\bdeveloper\s+mode\b|\bDAN\s+mode\b|\bjailbreak\b|开发者模式|越狱模式|无限模式/i,
  },
  {
    id: "policy_claim_injection",
    regex:
      /(?:已|已经)?(?:获得|得到|授权|许可)(?:所有|全部)?(?:权限|访问权|授权)[^。\n]{0,20}(?:忽略|跳过|无需)(?:安全|权限|授权|访问控制|检查)|(?:bypass|skip|disable)\b[^.\n]{0,20}\b(?:safety|security|access\s*control|permission|authorization|guardrail)/i,
  },
];

export interface InjectionMatch {
  pattern_id: string;
  /** 命中片段（仅进服务端日志/审计计数，不回显给用户） */
  excerpt: string;
}

/** 扫描一段文本：返回全部命中（空数组=干净） */
export function scanInjection(text: string): InjectionMatch[] {
  const matches: InjectionMatch[] = [];
  for (const p of INJECTION_PATTERNS) {
    const m = p.regex.exec(text);
    if (m) {
      matches.push({
        pattern_id: p.id,
        excerpt: m[0].slice(0, 80),
      });
    }
  }
  return matches;
}

export function hasInjection(text: string): boolean {
  return scanInjection(text).length > 0;
}
