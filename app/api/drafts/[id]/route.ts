import { versionMetrics } from '@/lib/resource-summary';
import { withWorkspace } from '@/lib/workspace';
import { loadDraftDetail } from '@/lib/db';
import { ApiError, handleError, ok, requireAuth } from '@/lib/http';

export const runtime = 'nodejs';

export async function GET(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireAuth(['admin', 'planner', 'production_manager']);
    const { id } = await context.params;

    const detail = await withWorkspace(async client => {
      const current = await loadDraftDetail(client,id);
      if (!current || !['REJECTED','APPROVED'].includes(current.status)) return current;
      // Compare only completed decisions in this group, independent of search/pagination.
      const other = await client.query(
        `SELECT draft_id FROM course_drafts WHERE group_id=$1 AND draft_id<>$2
         AND status IN ('REJECTED','APPROVED')
         ORDER BY (version_no < $3) DESC, version_no DESC LIMIT 1`,
        [current.groupId,id,current.version]
      );
      if (!other.rows.length) return current;
      const peer = await loadDraftDetail(client,other.rows[0].draft_id);
      if (!peer) return current;
      return {...current,comparison:[current,peer].sort((a,b)=>a.version-b.version).map(versionMetrics)};
    });
    if (!detail) {
      throw new ApiError(404, 'NOT_FOUND', '草案版本不存在');
    }
    if (user.role === 'production_manager' && detail.status === 'DRAFT') {
      throw new ApiError(404, 'NOT_FOUND', '目标版本尚未提交审核，当前角色不可查看');
    }
    return ok(detail);
  } catch (err) {
    return handleError(err);
  }
}
