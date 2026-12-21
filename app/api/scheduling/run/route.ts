import { withPlanningLock } from '@/lib/workspace';
import { readSchedulingInput } from '@/lib/db';
import { ApiError, assertSameOrigin, handleError, ok, requireAuth } from '@/lib/http';
import { computeSchedule, parseIsoTimestamp, type CandidateDTO } from '@/lib/scheduling';

export const runtime = 'nodejs';

export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const planner = await requireAuth(['admin', 'planner']);
    const body = await req.json();

    const rawIds = body.orderIds;
    if (!Array.isArray(rawIds) || rawIds.length === 0) {
      throw new ApiError(400, 'VALIDATION_ERROR', '请至少选择一个订单参与排程', {
        orderIds: '请至少选择一个订单',
      });
    }
    const orderIds = rawIds.map((x) => String(x ?? '').trim()).filter(Boolean);
    if (orderIds.length !== rawIds.length || new Set(orderIds).size !== orderIds.length) {
      throw new ApiError(400, 'VALIDATION_ERROR', '所选订单存在重复或无效标识', {
        orderIds: '请勿重复选择同一订单',
      });
    }

    const startMs = parseIsoTimestamp(body.startAt ?? body.start, 'startAt');
    const startAtIso = new Date(startMs).toISOString();

    const candidate = await withPlanningLock(async (client) => {
      const input = await readSchedulingInput(client, orderIds, startAtIso);
      if (!input) {
        throw new ApiError(400, 'VALIDATION_ERROR', '部分所选订单不存在，请刷新订单列表后重试', {
          orderIds: '包含已不存在的订单',
        });
      }

      const { tasks, lateness, warnings } = computeSchedule(input);
      const candidateId = crypto.randomUUID();
      const createdAt = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();

      const dto: CandidateDTO = {
        candidateId,
        ownerId: planner.id,
        createdAt,
        expiresAt,
        input,
        tasks,
        warnings,
        lateness,
      };

      // Clean expired candidates and keep at most 19 previous candidates per owner (total 20)
      await client.query(`DELETE FROM course_candidates WHERE expires_at <= now()`);
      await client.query(
        `DELETE FROM course_candidates
         WHERE owner_id = $1
           AND candidate_id NOT IN (
             SELECT candidate_id FROM course_candidates
             WHERE owner_id = $1
             ORDER BY created_at DESC
             LIMIT 19
           )`,
        [planner.id]
      );
      await client.query(
        `INSERT INTO course_candidates(candidate_id, owner_id, payload_json, created_at, expires_at)
         VALUES($1, $2, $3::jsonb, $4, $5)`,
        [candidateId, planner.id, JSON.stringify(dto), createdAt, expiresAt]
      );

      return dto;
    });

    return ok(candidate, candidate.warnings);
  } catch (err) {
    return handleError(err);
  }
}
