/**
 * Wiki 治理总览（路由薄包装；实现在 _components/WikiOverview，见其头注释）
 */
import WikiOverview from "./_components/WikiOverview";

export const dynamic = "force-dynamic";

export default async function AdminWikiPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; q?: string }>;
}) {
  return <WikiOverview searchParams={searchParams} />;
}
