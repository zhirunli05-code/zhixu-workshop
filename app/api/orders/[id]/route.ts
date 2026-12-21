import { withPlanningLock, withWorkspace } from '@/lib/workspace';
import { ensureSchema } from '@/lib/db';
import {
  ApiError,
  assertSameOrigin,
  handleError,
  ok,
  requireAuth,
  requireText,
  validateIncomingOperations,
} from '@/lib/http';
import { normalizeDurationHours, parseIsoTimestamp, type OperationDTO, type OrderDTO } from '@/lib/scheduling';

export const runtime = 'nodejs';

export async function GET(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    await requireAuth(['admin', 'planner']);
    await ensureSchema();
    const { id } = await context.params;
    return await withWorkspace(async pool => {
      const oRes = await pool.query(
        `SELECT order_id, order_code, order_name, due_at, updated_at
         FROM course_orders WHERE order_id = $1`,
        [id]
      );
      if (!oRes.rows.length) {
        throw new ApiError(404, 'NOT_FOUND', '订单不存在');
      }
      const opRes = await pool.query(
        `SELECT operation_id, order_id, operation_name, sequence_no, equipment_type, duration_hours::text AS duration_hours, is_active
         FROM course_operations
         WHERE order_id = $1 AND is_active = true
         ORDER BY sequence_no ASC`,
        [id]
      );
      const r = oRes.rows[0];
      const order: OrderDTO = {
        id: r.order_id,
        code: r.order_code,
        name: r.order_name,
        due: new Date(r.due_at).toISOString(),
        updatedAt: new Date(r.updated_at).toISOString(),
        operations: opRes.rows.map((p) => ({
          id: p.operation_id,
          orderId: p.order_id,
          name: p.operation_name,
          sequence: Number(p.sequence_no),
          type: p.equipment_type,
          hours: normalizeDurationHours(p.duration_hours),
          isActive: true,
        })),
      };
      return ok(order);
    });
  } catch (err) {
    return handleError(err);
  }
}

export async function PUT(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    assertSameOrigin(req);
    await requireAuth(['admin', 'planner']);
    const { id } = await context.params;
    const body = await req.json();

    const name = requireText(body.name, 'name', '订单名称', 1, 100);
    const dueMs = parseIsoTimestamp(body.due, 'due');
    const dueIso = new Date(dueMs).toISOString();
    const ops = validateIncomingOperations(body.operations);

    const updated = await withPlanningLock(async (client) => {
      const existing = await client.query(
        `SELECT order_id, order_code, updated_at FROM course_orders WHERE order_id = $1 FOR UPDATE`,
        [id]
      );
      if (!existing.rows.length) {
        throw new ApiError(404, 'NOT_FOUND', '目标订单不存在');
      }

      if (!body.updatedAt || new Date(existing.rows[0].updated_at).toISOString() !== body.updatedAt) {
        throw new ApiError(409, 'ORDER_CHANGED', '订单已更新，请重新查询并打开最新订单后再修改');
      }
      const oRes = await client.query(
        `UPDATE course_orders
         SET order_name = $1, due_at = $2, updated_at = greatest(clock_timestamp(), updated_at + interval '1 millisecond')
         WHERE order_id = $3
         RETURNING order_id, order_code, order_name, due_at, updated_at`,
        [name, dueIso, id]
      );

      // Load existing operation IDs belonging to this order
      const existingOpsRes = await client.query(
        `SELECT operation_id FROM course_operations WHERE order_id = $1`,
        [id]
      );
      const validExistingIds = new Set(existingOpsRes.rows.map((r) => r.operation_id as string));

      // Soft-deactivate all current ops first so sequence re-ordering never trips the partial unique index
      await client.query(
        `UPDATE course_operations SET is_active = false WHERE order_id = $1 AND is_active = true`,
        [id]
      );

      const savedOps: OperationDTO[] = [];
      for (const op of ops) {
        if (op.id && validExistingIds.has(op.id)) {
          await client.query(
            `UPDATE course_operations
             SET operation_name = $1, sequence_no = $2, equipment_type = $3, duration_hours = $4, is_active = true
             WHERE operation_id = $5 AND order_id = $6`,
            [op.name, op.sequence, op.type, op.hours, op.id, id]
          );
          savedOps.push({
            id: op.id,
            orderId: id,
            name: op.name,
            sequence: op.sequence,
            type: op.type,
            hours: op.hours,
            isActive: true,
          });
        } else {
          const opId = crypto.randomUUID();
          await client.query(
            `INSERT INTO course_operations(operation_id, order_id, operation_name, sequence_no, equipment_type, duration_hours, is_active)
             VALUES($1, $2, $3, $4, $5, $6, true)`,
            [opId, id, op.name, op.sequence, op.type, op.hours]
          );
          savedOps.push({
            id: opId,
            orderId: id,
            name: op.name,
            sequence: op.sequence,
            type: op.type,
            hours: op.hours,
            isActive: true,
          });
        }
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

    return ok(updated);
  } catch (err) {
    return handleError(err);
  }
}
