import { withPlanningLock } from '@/lib/workspace';
import { loadDraftDetail, readSchedulingInput } from '@/lib/db';
import { ApiError, assertSameOrigin, handleError, ok, requireAuth, requireText } from '@/lib/http';
import { compareInputChanges, validateTasks, type ReviewDecision } from '@/lib/scheduling';

export const runtime = 'nodejs';

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    assertSameOrigin(req);
    const manager = await requireAuth(['admin', 'production_manager']);
    const { id } = await context.params;
    const body = await req.json();

    const decisionRaw = String(body.decision ?? '').trim().toUpperCase();
    if (decisionRaw !== 'APPROVED' && decisionRaw !== 'REJECTED') {
      throw new ApiError(400, 'VALIDATION_ERROR', '审核决定仅限 APPROVED（通过）或 REJECTED（驳回）', {
        decision: '请选择通过或驳回',
      });
    }
    const decision = decisionRaw as ReviewDecision;
    const opinion = requireText(body.opinion, 'opinion', '审核意见', 1, 1000);

    const outcome = await withPlanningLock(async (client) => {
      // Lock order: system_guard -> schedule_draft
      const lockRes = await client.query(
        `SELECT draft_id, status FROM course_drafts WHERE draft_id = $1 FOR UPDATE`,
        [id]
      );
      if (!lockRes.rows.length) {
        throw new ApiError(404, 'NOT_FOUND', '草案版本不存在');
      }
      if (lockRes.rows[0].status !== 'PENDING') {
        throw new ApiError(409, 'ALREADY_REVIEWED', '该草案版本已被处理或不在待审核状态，请刷新查看最终记录');
      }

      const detail = await loadDraftDetail(client, id);
      if (!detail || detail.review) {
        throw new ApiError(409, 'ALREADY_REVIEWED', '该版本已存在最终审核记录');
      }

      // Re-validate stored tasks against stored snapshot
      validateTasks(detail.input, detail.tasks);

      let warnings: string[] = [];
      if (decision === 'APPROVED') {
        const currentInput = await readSchedulingInput(
          client,
          detail.input.orders.map((o) => o.id),
          detail.input.start
        );
        if (!currentInput) {
          throw new ApiError(
            409,
            'STALE_INPUT',
            '当前订单或工序基础数据已变化，无法审核通过；请填写原因后选择驳回'
          );
        }
        const { stale, nameWarnings } = compareInputChanges(detail.input, currentInput);
        if (stale) {
          throw new ApiError(
            409,
            'STALE_INPUT',
            '订单交期、工序配置或启用候选设备已变化，无法审核通过；请填写原因后选择驳回'
          );
        }
        warnings = nameWarnings;
      }

      // Atomic insert review record + conditional status update (verified by deferred constraint trigger on COMMIT)
      const reviewId = crypto.randomUUID();
      await client.query(
        `INSERT INTO course_reviews(review_id, draft_id, reviewer_id, decision, opinion, reviewed_at)
         VALUES($1, $2, $3, $4, $5, now())`,
        [reviewId, id, manager.id, decision, opinion]
      );

      const upd = await client.query(
        `UPDATE course_drafts SET status = $1 WHERE draft_id = $2 AND status = 'PENDING'`,
        [decision, id]
      );
      if (upd.rowCount !== 1) {
        throw new ApiError(409, 'ALREADY_REVIEWED', '并发审核冲突，该版本已被处理');
      }

      const finalDetail = await loadDraftDetail(client, id);
      return { draft: finalDetail!, warnings };
    });

    return ok(outcome.draft, outcome.warnings);
  } catch (err) {
    return handleError(err);
  }
}
