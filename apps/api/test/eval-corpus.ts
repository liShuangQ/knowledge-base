/**
 * pre-baseline 评测语料（计划 Step 6.9）。
 * - 语料块由人工编写、block_id 显式固定；tests/eval/pre-baseline.queries.jsonl
 *   的 gold 标注直接来自本文件的块内容（标注来源=corpus，禁止从检索结果反推）
 * - ACL 统一 tenant 级 allow：基线度量「检索排序质量」，不度量 ACL（后者由
 *   test-retrieval / test-query-security 覆盖）
 * - doc:eval-old-expired 为已过期版本（effective_to 过去）：不作为任何 gold，
 *   用于负例约束（命中即失败）
 */
import type { SeedInput } from "./querySeed.js";

export const EVAL_TENANT = "t-eval-baseline";

const tenantAllow = [
  { principal_type: "tenant", principal_id: EVAL_TENANT, effect: "allow" },
];

export interface EvalQuery {
  id: string;
  question: string;
  gold_blocks: string[];
  gold_doc: string;
  /** 标注来源固定为 corpus（人工从语料内容标注；测试断言该值） */
  annotated_from: "corpus";
}

/** 已过期文档（负例：任何查询都不得把它带进 top-k） */
export const EXPIRED_DOC = "doc:eval-old-expired";

export const EVAL_CORPUS: SeedInput[] = [
  {
    tenantId: EVAL_TENANT,
    docId: "doc:eval-travel",
    versionId: "ver:eval-travel-1",
    filename: "差旅报销制度.md",
    acl: tenantAllow,
    blocks: [
      {
        block_id: "blk:eval-travel-h1",
        type: "heading",
        text: "差旅报销制度",
        section_path: ["差旅报销制度"],
        heading_level: 1,
        confidence: 1,
        provenance: "extracted",
      },
      {
        block_id: "blk:eval-travel-p1",
        type: "paragraph",
        text: "员工出差住宿费用一线城市每晚上限为 600 元，其他城市每晚上限为 450 元，超出部分自理。",
        section_path: ["差旅报销制度", "住宿标准"],
        page: 1,
        bbox: [10, 20, 300, 60],
        confidence: 1,
        provenance: "extracted",
      },
      {
        block_id: "blk:eval-travel-p2",
        type: "paragraph",
        text: "交通费凭票实报实销，单程高铁二等座及以下标准。",
        section_path: ["差旅报销制度", "交通标准"],
        page: 1,
        bbox: [10, 80, 300, 110],
        confidence: 1,
        provenance: "extracted",
      },
      {
        block_id: "blk:eval-travel-p3",
        type: "paragraph",
        text: "报销单编号 KB-2026-R7 需在出差结束后 15 个工作日内提交财务部。",
        section_path: ["差旅报销制度", "报销流程"],
        page: 2,
        bbox: [10, 20, 300, 55],
        confidence: 1,
        provenance: "extracted",
      },
    ],
  },
  {
    tenantId: EVAL_TENANT,
    docId: "doc:eval-leave",
    versionId: "ver:eval-leave-1",
    filename: "休假管理制度.md",
    acl: tenantAllow,
    blocks: [
      {
        block_id: "blk:eval-leave-p1",
        type: "paragraph",
        text: "年假天数：入职满一年享有 10 天，满五年 15 天，满十年 20 天。",
        section_path: ["休假管理制度", "年假"],
        page: 1,
        bbox: [10, 20, 300, 60],
        confidence: 1,
        provenance: "extracted",
      },
      {
        block_id: "blk:eval-leave-p2",
        type: "paragraph",
        text: "病假需提供二级及以上医院证明，单次超过 3 天需人力资源部审批。",
        section_path: ["休假管理制度", "病假"],
        page: 1,
        bbox: [10, 80, 300, 110],
        confidence: 1,
        provenance: "extracted",
      },
    ],
  },
  {
    tenantId: EVAL_TENANT,
    docId: "doc:eval-device",
    versionId: "ver:eval-device-1",
    filename: "设备巡检规范.md",
    acl: tenantAllow,
    blocks: [
      {
        block_id: "blk:eval-device-p1",
        type: "paragraph",
        text: "巡检设备型号 KB-X100 的保养周期为每季度一次，润滑脂型号 NLGI-2。",
        section_path: ["设备巡检规范", "保养"],
        page: 1,
        bbox: [10, 20, 300, 60],
        confidence: 1,
        provenance: "extracted",
      },
      {
        block_id: "blk:eval-device-p2",
        type: "paragraph",
        text: "设备报警代码 E-2001 表示网络超时，应检查交换机端口指示灯。",
        section_path: ["设备巡检规范", "报警代码"],
        page: 2,
        bbox: [10, 20, 300, 55],
        confidence: 1,
        provenance: "extracted",
      },
      {
        block_id: "blk:eval-device-p3",
        type: "paragraph",
        text: "报警代码 E-2002 表示传感器校准漂移，需现场重新校准。",
        section_path: ["设备巡检规范", "报警代码"],
        page: 2,
        bbox: [10, 80, 300, 115],
        confidence: 1,
        provenance: "extracted",
      },
    ],
  },
  {
    tenantId: EVAL_TENANT,
    docId: "doc:eval-onboard",
    versionId: "ver:eval-onboard-1",
    filename: "新员工入职指引.md",
    acl: tenantAllow,
    blocks: [
      {
        block_id: "blk:eval-onboard-p1",
        type: "paragraph",
        text: "试用期一般为 6 个月，表现优秀者可申请提前转正。",
        section_path: ["新员工入职指引", "试用期"],
        page: 1,
        bbox: [10, 20, 300, 55],
        confidence: 1,
        provenance: "extracted",
      },
      {
        block_id: "blk:eval-onboard-p2",
        type: "paragraph",
        text: "入职材料包括身份证复印件、学历证明与体检报告。",
        section_path: ["新员工入职指引", "材料清单"],
        page: 1,
        bbox: [10, 80, 300, 115],
        confidence: 1,
        provenance: "extracted",
      },
    ],
  },
  {
    tenantId: EVAL_TENANT,
    docId: "doc:eval-budget",
    versionId: "ver:eval-budget-1",
    filename: "部门预算编制办法.md",
    acl: tenantAllow,
    blocks: [
      {
        block_id: "blk:eval-budget-p1",
        type: "paragraph",
        text: "各部门年度预算于每年 11 月提交初稿，次年 1 月完成批复。",
        section_path: ["部门预算编制办法", "时间安排"],
        page: 1,
        bbox: [10, 20, 300, 55],
        confidence: 1,
        provenance: "extracted",
      },
      {
        block_id: "blk:eval-budget-p2",
        type: "paragraph",
        text: "预算科目编码 BP-3300 用于差旅费，BP-3400 用于培训费。",
        section_path: ["部门预算编制办法", "科目编码"],
        page: 1,
        bbox: [10, 80, 300, 115],
        confidence: 1,
        provenance: "extracted",
      },
    ],
  },
  {
    tenantId: EVAL_TENANT,
    docId: EXPIRED_DOC,
    versionId: "ver:eval-old-1",
    filename: "旧版办公管理办法.md",
    acl: tenantAllow,
    effectiveFrom: "2020-01-01T00:00:00Z",
    effectiveTo: "2024-12-31T00:00:00Z",
    blocks: [
      {
        block_id: "blk:eval-old-p1",
        type: "paragraph",
        text: "办公用品每人每月限额 200 元，由行政部统一采购。",
        section_path: ["旧版办公管理办法", "办公用品"],
        page: 1,
        confidence: 1,
        provenance: "extracted",
      },
    ],
  },
];
