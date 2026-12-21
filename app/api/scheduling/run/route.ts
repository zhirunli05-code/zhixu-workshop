import { withPlanningLock } from '@/lib/workspace';
import { loadDraftDetail, readSchedulingInput } from '@/lib/db';
import { ApiError, assertSameOrigin, handleError, ok, requireAuth } from '@/lib/http';
import { criticalInputEqual, computeSchedule, parseIsoTimestamp, type CandidateDTO } from '@/lib/scheduling';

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
      let revisionOf: CandidateDTO['revisionOf'];
      if (body.rejectedId !== undefined || body.equipmentIds !== undefined) {
        const ids: unknown = body.equipmentIds;
        if (typeof body.rejectedId !== 'string' || !Array.isArray(ids) || !ids.length ||
            ids.some(id=>typeof id !== 'string' || !id) || new Set(ids).size !== ids.length) {
          throw new ApiError(400,'INVALID_SELECTION','请选择有效且不重复的设备');
        }
        const source = await loadDraftDetail(client,body.rejectedId);
        if (!source || source.status !== 'REJECTED') throw new ApiError(409,'REJECTION_REQUIRED','只能调整已驳回的草案');
        if (planner.role !== 'admin' && source.authorId !== planner.id) throw new ApiError(403,'FORBIDDEN','仅可调整本人草案');
        const chain = await client.query('SELECT author_id,version_no FROM course_drafts WHERE group_id=$1 ORDER BY version_no',[source.groupId]);
        if (planner.role !== 'admin' && chain.rows[0].author_id !== planner.id) throw new ApiError(403,'FORBIDDEN','仅可调整本人草案组');
        if (Number(chain.rows.at(-1).version_no) !== source.version) throw new ApiError(409,'NEW_VERSION','已有新版本，请查看最新草案');
        const types = [...new Set(source.input.orders.flatMap(o=>o.operations.filter(op=>op.isActive!==false).map(op=>op.type)))];
        const original = source.input.equipment.map(e=>e.id);
        const matches = await client.query(
          'SELECT equipment_id FROM course_equipment WHERE equipment_id=ANY($1::text[]) AND equipment_type=ANY($2::text[])',
          [ids,types]);
        if (matches.rows.length !== ids.length || ids.some(id=>original.includes(id))) {
          throw new ApiError(409,'INVALID_EQUIPMENT','请选择原版本以外且与工序匹配的设备');
        }
        await client.query('UPDATE course_equipment SET enabled=true WHERE equipment_id=ANY($1::text[])',[ids]);
        revisionOf = {groupId:source.groupId,version:source.version};
        const adjusted = await readSchedulingInput(client,orderIds,startAtIso);
        if (!adjusted || !criticalInputEqual(source.input,{...adjusted,equipment:adjusted.equipment.filter(e=>!ids.includes(e.id))})) {
          throw new ApiError(409,'STALE_INPUT','订单、工序、开工时间或其他设备已变化，请刷新并核对。此次调整已撤销。');
        }
      }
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
        revisionOf,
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
