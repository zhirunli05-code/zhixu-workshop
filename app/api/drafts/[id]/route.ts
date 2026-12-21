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

    const detail = await withWorkspace(async (client) => loadDraftDetail(client, id));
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
