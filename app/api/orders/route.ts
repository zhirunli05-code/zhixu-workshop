import { withPlanningLock, withWorkspace } from '@/lib/workspace';
import { ensureSchema } from '@/lib/db';
import {
  ApiError,
  assertSameOrigin,
  handleError,
  ok,
  parsePagination,
  requireAuth,
  requireBizCode,
  requireText,
  validateIncomingOperations,
} from '@/lib/http';
import {
  normalizeDurationHours,
  parseIsoTimestamp,
  type OperationDTO,
  type OrderDTO,
} from '@/lib/scheduling';

export const runtime = 'nodejs';

export async function GET(req: Request) {
  try {
    await requireAuth(['admin', 'planner']);
    await ensureSchema();
    const { page, pageSize, offset } = parsePagination(req.url);
    const keyword = (new URL(req.url).searchParams.get('keyword') ?? '').trim().toLowerCase();
    const like = `%${keyword}%`;

    return await withWorkspace(async pool => {
      const whereClause = keyword
        ? `WHERE lower(order_code) LIKE $1 OR lower(order_name) LIKE $1`
        : '';
      const countParams = keyword ? [like] : [];
      const listParams = keyword ? [like, pageSize, offset] : [pageSize, offset];

      const [countRes, orderRes] = await Promise.all([
        pool.query(`SELECT count(*)::int AS total FROM course_orders ${whereClause}`, countParams),
        pool.query(
          `SELECT order_id, order_code, order_name, due_at, updated_at
           FROM course_orders ${whereClause}
           ORDER BY due_at ASC, order_code ASC
           LIMIT $${keyword ? 2 : 1} OFFSET $${keyword ? 3 : 2}`,
          listParams
        ),
      ]);

      const orderIds = orderRes.rows.map((r) => r.order_id);
      const opsByOrder = new Map<string, OperationDTO[]>();
      if (orderIds.length > 0) {
        const opRes = await pool.query(
          `SELECT operation_id, order_id, operation_name, sequence_no, equipment_type, duration_hours::text AS duration_hours, is_active
           FROM course_operations
           WHERE order_id = ANY($1::text[]) AND is_active = true
           ORDER BY order_id ASC, sequence_no ASC`,
          [orderIds]
        );
        for (const r of opRes.rows) {
          const list = opsByOrder.get(r.order_id) ?? [];
          list.push({
            id: r.operation_id,
            orderId: r.order_id,
            name: r.operation_name,
            sequence: Number(r.sequence_no),
            type: r.equipment_type,
            hours: normalizeDurationHours(r.duration_hours),
            isActive: true,
          });
          opsByOrder.set(r.order_id, list);
        }
      }

      const items: OrderDTO[] = orderRes.rows.map((r) => ({
        id: r.order_id,
        code: r.order_code,
        name: r.order_name,
        due: new Date(r.due_at).toISOString(),
        updatedAt: new Date(r.updated_at).toISOString(),
        operations: opsByOrder.get(r.order_id) ?? [],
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
    await requireAuth(['admin', 'planner']);
    const body = await req.json();

    const code = requireBizCode(body.code, 'code', '订单编号');
    const name = requireText(body.name, 'name', '订单名称', 1, 100);
    const dueMs = parseIsoTimestamp(body.due, 'due');
    const dueIso = new Date(dueMs).toISOString();
    const ops = validateIncomingOperations(body.operations ?? []);

    const created = await withPlanningLock(async (client) => {
      const dup = await client.query(
        `SELECT order_id FROM course_orders WHERE order_code = $1`,
        [code]
      );
      if (dup.rows.length) {
        throw new ApiError(409, 'DUPLICATE_CODE', `订单编号 ${code} 已存在`, {
          code: '订单编号重复',
        });
      }

      const orderId = crypto.randomUUID();
      const oRes = await client.query(
        `INSERT INTO course_orders(order_id, order_code, order_name, due_at, updated_at)
         VALUES($1, $2, $3, $4, now())
         RETURNING order_id, order_code, order_name, due_at, updated_at`,
        [orderId, code, name, dueIso]
      );

      const savedOps: OperationDTO[] = [];
      for (const op of ops) {
        const opId = crypto.randomUUID();
        await client.query(
          `INSERT INTO course_operations(operation_id, order_id, operation_name, sequence_no, equipment_type, duration_hours, is_active)
           VALUES($1, $2, $3, $4, $5, $6, true)`,
          [opId, orderId, op.name, op.sequence, op.type, op.hours]
        );
        savedOps.push({
          id: opId,
          orderId,
          name: op.name,
          sequence: op.sequence,
          type: op.type,
          hours: op.hours,
          isActive: true,
        });
      }
      savedOps.sort((a, b) => a.sequence - b.sequence);

      const r = oRes.rows[0];
      return {
        id: r.order_id,
        code: r.order_code,
        name: r.order_name,
        due: new Date(r.due_at).toISOString(),
        updatedAt: new Date(r.updated_at).toISOString(),
        operations: savedOps,
      } satisfies OrderDTO;
    });

    return ok(created, undefined, 201);
  } catch (err) {
    return handleError(err);
  }
}
