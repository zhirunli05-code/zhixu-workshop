import { withPlanningLock } from '@/lib/workspace';
import { loadDraftDetail, readSchedulingInput } from '@/lib/db';
import { ApiError, assertSameOrigin, handleError, ok, requireAuth } from '@/lib/http';
import { compareInputChanges, validateTasks } from '@/lib/scheduling';

export const runtime = 'nodejs';

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    assertSameOrigin(req);
    const planner = await requireAuth(['admin', 'planner']);
    const { id } = await context.params;

    const outcome = await withPlanningLock(async (client) => {
      // Lock order: system_guard -> schedule_draft
      const lockRes = await client.query(
        `SELECT draft_id, author_id, status FROM course_drafts WHERE draft_id = $1 FOR UPDATE`,
        [id]
      );
      if (!lockRes.rows.length) {
        throw new ApiError(404, 'NOT_FOUND', '草案版本不存在');
      }
      const row = lockRes.rows[0];
      if (planner.role !== 'admin' && row.author_id !== planner.id) {
        throw new ApiError(403, 'FORBIDDEN', '仅编制该版本的计划员本人可提交审核');
      }
      if (row.status !== 'DRAFT') {
        throw new ApiError(409, 'INVALID_STATUS', '仅草稿状态的版本允许提交审核');
      }

      const detail = await loadDraftDetail(client, id);
      if (!detail || detail.review) {
        throw new ApiError(409, 'INVALID_STATUS', '草案状态异常或已存在审核记录');
      }

      validateTasks(detail.input, detail.tasks);
      const currentInput = await readSchedulingInput(
        client,
        detail.input.orders.map((o) => o.id),
        detail.input.start
      );
      if (!currentInput) {
        throw new ApiError(409, 'STALE_INPUT', '关联订单或工序已发生变化，请另建版本重新排程');
      }
      const { stale, nameWarnings } = compareInputChanges(detail.input, currentInput);
      if (stale) {
        throw new ApiError(
          409,
          'STALE_INPUT',
          '订单交期、工序配置或候选设备集合已发生变化，请另建版本重新排程后再提交'
        );
      }

      await client.query(
        `UPDATE course_drafts SET status = 'PENDING', submitted_at = now()
         WHERE draft_id = $1 AND status = 'DRAFT'`,
        [id]
      );

      const updated = await loadDraftDetail(client, id);
      return { draft: updated!, warnings: nameWarnings };
    });

    return ok(outcome.draft, outcome.warnings);
  } catch (err) {
    return handleError(err);
  }
}
