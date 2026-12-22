/**
 * /query 与 /agent/query 共用的文档级元数据筛选参数（请求体 → MetadataFilters）。
 * 只做形状归一化；权限、存在性与业务语义全部由检索/PDP 层裁决。
 */
import type { MetadataFilters } from "@kb/retrieval";

export const QUERY_FILTER_BODY_PROPS = {
  space_id: { type: "string", minLength: 1, maxLength: 64 },
  tags: {
    type: "array",
    maxItems: 20,
    items: { type: "string", minLength: 1, maxLength: 64 },
  },
  source_type: { type: "string", minLength: 1, maxLength: 64 },
  authority_level: {
    type: "string",
    enum: ["normal", "official", "authoritative"],
  },
} as const;

export interface QueryFilterBody {
  space_id?: unknown;
  tags?: unknown;
  source_type?: unknown;
  authority_level?: unknown;
}

export function parseQueryFilterBody(
  body: QueryFilterBody,
): MetadataFilters | undefined {
  const spaceId =
    typeof body.space_id === "string" && body.space_id.trim()
      ? body.space_id.trim()
      : undefined;
  const sourceType =
    typeof body.source_type === "string" && body.source_type.trim()
      ? body.source_type.trim()
      : undefined;
  const authorityLevel =
    typeof body.authority_level === "string" && body.authority_level.trim()
      ? body.authority_level.trim()
      : undefined;
  const tags = Array.isArray(body.tags)
    ? [
        ...new Set(
          body.tags
            .filter((t): t is string => typeof t === "string")
            .map((t) => t.trim())
            .filter(Boolean),
        ),
      ].sort()
    : undefined;
  if (
    !spaceId &&
    !sourceType &&
    !authorityLevel &&
    (!tags || tags.length === 0)
  ) {
    return undefined;
  }
  return {
    ...(spaceId ? { spaceId } : {}),
    ...(sourceType ? { sourceType } : {}),
    ...(authorityLevel ? { authorityLevel } : {}),
    ...(tags && tags.length > 0 ? { tags } : {}),
  };
}
