import { isFlange } from '@/lib/resource-summary';
import { criticalInputEqual } from '@/lib/scheduling';
import { withPlanningLock, withWorkspace } from '@/lib/workspace';
import {
  buildCriticalInput,
  computeSaveDigest,
  ensureSchema,
  loadDraftDetail,
  readSchedulingInput,
  } from '@/lib/db';
import {
  ApiError,
  assertSameOrigin,
  getSessionToken,
  handleError,
  ok,
  parsePagination,
  requireAuth,
  requireText,
  requireUuid,
} from '@/lib/http';
import {
  compareInputChanges,
  validateTasks,
  type CandidateDTO,
  type DraftStatus,
} from '@/lib/scheduling';

export const runtime = 'nodejs';

export async function GET(req: Request) {
  try {
    const user = await requireAuth(['admin', 'planner', 'production_manager']);
    await ensureSchema();
    const { page, pageSize, offset } = parsePagination(req.url);
    const sp = new URL(req.url).searchParams;
    const statusFilter = (sp.get('status') ?? '').trim().toUpperCase();
    const nameFilter = (sp.get('name') ?? '').trim().toLowerCase();

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (user.role === 'production_manager') {
      conditions.push(`d.status <> 'DRAFT'`);
    }
    if (statusFilter === 'HISTORY') conditions.push("d.status IN ('APPROVED','REJECTED')");
    if (statusFilter && ['DRAFT', 'PENDING', 'APPROVED', 'REJECTED'].includes(statusFilter)) {
      if (user.role === 'production_manager' && statusFilter === 'DRAFT') {
        return ok({ items: [], page, pageSize, total: 0 });
      }
      params.push(statusFilter);
      conditions.push(`d.status = $${params.length}`);
    }
    if (nameFilter) {
      params.push(`%${nameFilter}%`);
      const idx = params.length;
      conditions.push(`(lower(d.draft_name) LIKE $${idx} OR lower(u.name) LIKE $${idx})`);
    }

    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return await withWorkspace(async pool => {

      const [countRes, listRes] = await Promise.all([
        pool.query(
          `SELECT count(*)::int AS total
           FROM course_drafts d
           JOIN course_users u ON u.id = d.author_id
           ${whereClause}`,
          params
        ),
        pool.query(
          `SELECT d.draft_id, d.group_id, d.version_no, d.draft_name, d.author_id, u.name AS author_name,
                  d.status, d.start_at, d.created_at, d.submitted_at,
                  (SELECT count(*)::int FROM course_tasks t WHERE t.draft_id = d.draft_id) AS task_count,
                  rv.decision AS review_decision, rv.reviewed_at, ru.name AS reviewer_name
           FROM course_drafts d
           JOIN course_users u ON u.id = d.author_id
           LEFT JOIN course_reviews rv ON rv.draft_id = d.draft_id
           LEFT JOIN course_users ru ON ru.id = rv.reviewer_id
           ${whereClause}
           ORDER BY d.created_at DESC, d.version_no DESC, d.draft_id ASC
           LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, pageSize, offset]
        ),
      ]);

      const items = listRes.rows.map((r) => ({
        id: r.draft_id,
        groupId: r.group_id,
        version: Number(r.version_no),
        name: r.draft_name,
        authorId: r.author_id,
        authorName: r.author_name,
        status: r.status as DraftStatus,
        startAt: new Date(r.start_at).toISOString(),
        createdAt: new Date(r.created_at).toISOString(),
        submittedAt: r.submitted_at ? new Date(r.submitted_at).toISOString() : null,
        taskCount: Number(r.task_count),
        reviewSummary: r.review_decision
          ? {
              decision: r.review_decision,
              reviewerName: r.reviewer_name,
              reviewedAt: new Date(r.reviewed_at).toISOString(),
            }
          : null,
      }));

      return ok({
        items,
        page,
        pageSize,
        total: Number(countRes.rows[0].total),
      });
    });
  } catch (err) {
    return handleError(err);
  }
}

export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const planner = await requireAuth(['admin', 'planner']);
    const body = await req.json();

    const candidateId = requireUuid(body.candidateId, 'candidateId', '候选编号');
    const name = requireText(body.name, 'name', '草案名称', 1, 100);
    const requestKey = requireUuid(body.requestKey, 'requestKey', '幂等请求键');
    const demo = (await getSessionToken()).startsWith('demo.');
    const requestedGroupId = body.groupId ? requireUuid(body.groupId, 'groupId', '草案组编号') : undefined;
    const digest = computeSaveDigest(candidateId, name, requestedGroupId);

    const outcome = await withPlanningLock(async (client) => {
      // 1. Idempotency check (works even if candidate already expired)
      const existingRes = await client.query(
        `SELECT draft_id, save_request_digest FROM course_drafts
         WHERE author_id = $1 AND save_request_key = $2`,
        [planner.id, requestKey]
      );
      if (existingRes.rows.length) {
        const row = existingRes.rows[0];
        if (row.save_request_digest !== digest) {
          throw new ApiError(409, 'REQUEST_KEY_CONFLICT', '保存请求键已被用于其他草案内容');
        }
        const detail = await loadDraftDetail(client, row.draft_id);
        return { draft: detail!, warnings: [] as string[], idempotent: true };
      }

      // 2. Load owned valid candidate
      const candRes = await client.query(
        `SELECT payload_json, expires_at FROM course_candidates
         WHERE candidate_id = $1 AND owner_id = $2`,
        [candidateId, planner.id]
      );
      if (!candRes.rows.length || Date.parse(candRes.rows[0].expires_at) <= Date.now()) {
        throw new ApiError(410, 'CANDIDATE_EXPIRED', '候选排程已过期或不存在，请重新运行排程');
      }
      const candidate = candRes.rows[0].payload_json as CandidateDTO;

      // 3. Re-validate tasks & compare current critical input under planning lock
      validateTasks(candidate.input, candidate.tasks);
      const currentInput = await readSchedulingInput(
        client,
        candidate.input.orders.map((o) => o.id),
        candidate.input.start
      );
      if (!currentInput) {
        throw new ApiError(409, 'STALE_INPUT', '所选订单或工序已发生变化，请重新运行排程');
      }
      const { stale, nameWarnings } = compareInputChanges(candidate.input, currentInput);
      if (stale) {
        throw new ApiError(
          409,
          'STALE_INPUT',
          '订单交期、工序配置或启用候选设备集合已发生变化，须重新运行排程后再保存'
        );
      }

      if (demo && isFlange(candidate.input)) {
        const backup = candidate.input.equipment.some(e=>e.code==='Q02');
        if (backup && !requestedGroupId) {
          throw new ApiError(409,'COPY_REQUIRED','请从已驳回的第一版复制输入并同组重排');
        }
        if (requestedGroupId) {
          const first = await client.query(
            'SELECT status,input_snapshot FROM course_drafts WHERE group_id=$1 AND version_no=1',[requestedGroupId]);
          const original = first.rows[0];
          if (!backup || original?.status !== 'REJECTED' ||
              !criticalInputEqual(original.input_snapshot,{...candidate.input,equipment:candidate.input.equipment.filter(e=>e.code!=='Q02')})) {
            throw new ApiError(409,'INVALID_COMPARISON','请先驳回第一版并启用 Q02，保持原订单、工序、交期和开工时间不变');
          }
        }
      }
      // 4. Resolve groupId & version_no
      let groupId = requestedGroupId;
      let versionNo = 1;
      if (groupId) {
        const chainRes = await client.query(
          `SELECT author_id, version_no FROM course_drafts WHERE group_id = $1 ORDER BY version_no ASC`,
          [groupId]
        );
        if (!chainRes.rows.length) {
          throw new ApiError(404, 'NOT_FOUND', '指定的草案组不存在');
        }
        if (planner.role !== 'admin' && chainRes.rows[0].author_id !== planner.id) {
          throw new ApiError(403, 'FORBIDDEN', '仅该草案组的最初编制者可创建同组新版本，请另建新草案组');
        }
        versionNo = Number(chainRes.rows[chainRes.rows.length - 1].version_no) + 1;
      } else {
        groupId = crypto.randomUUID();
      }

      // 5. Persist draft, snapshot and all tasks atomically
      const draftId = crypto.randomUUID();
      const criticalJson = buildCriticalInput(candidate.input);
      await client.query(
        `INSERT INTO course_drafts(
           draft_id, group_id, version_no, draft_name, author_id, status,
           start_at, input_snapshot, critical_input, save_request_key, save_request_digest, created_at
         ) VALUES($1, $2, $3, $4, $5, 'DRAFT', $6, $7::jsonb, $8::jsonb, $9, $10, now())`,
        [
          draftId,
          groupId,
          versionNo,
          name,
          planner.id,
          candidate.input.start,
          JSON.stringify(candidate.input),
          JSON.stringify(criticalJson),
          requestKey,
          digest,
        ]
      );

      for (const task of candidate.tasks) {
        await client.query(
          `INSERT INTO course_tasks(
             task_id, draft_id, operation_id, equipment_id, start_at, end_at,
             order_id_snapshot, order_code_snapshot, order_name_snapshot,
             operation_name_snapshot, equipment_name_snapshot
           ) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            crypto.randomUUID(),
            draftId,
            task.operationId,
            task.equipmentId,
            new Date(task.start).toISOString(),
            new Date(task.end).toISOString(),
            task.orderId,
            task.orderCode,
            task.orderName,
            task.operationName,
            task.equipmentName,
          ]
        );
      }

      const detail = await loadDraftDetail(client, draftId);
      return { draft: detail!, warnings: nameWarnings, idempotent: false };
    });

    return ok(outcome.draft, outcome.warnings, outcome.idempotent ? 200 : 201);
  } catch (err) {
    return handleError(err);
  }
}
