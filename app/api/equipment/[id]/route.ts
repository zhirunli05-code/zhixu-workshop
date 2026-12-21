import { withPlanningLock } from '@/lib/workspace';
import { ApiError, assertSameOrigin, handleError, ok, requireAuth, requireEquipmentType, requireText } from '@/lib/http';
import type { EquipmentDTO } from '@/lib/scheduling';

export const runtime = 'nodejs';

export async function PUT(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    assertSameOrigin(req);
    await requireAuth(['admin']);
    const { id } = await context.params;
    const body = await req.json();

    const name = requireText(body.name, 'name', '设备名称', 1, 100);
    const type = requireEquipmentType(body.type, 'type', '设备类型');
    const enabled = body.enabled !== false;

    const updated = await withPlanningLock(async (client) => {
      const check = await client.query(
        `SELECT equipment_id FROM course_equipment WHERE equipment_id = $1 FOR UPDATE`,
        [id]
      );
      if (!check.rows.length) {
        throw new ApiError(404, 'NOT_FOUND', '目标设备不存在');
      }
      const res = await client.query(
        `UPDATE course_equipment
         SET equipment_name = $1, equipment_type = $2, enabled = $3
         WHERE equipment_id = $4
         RETURNING equipment_id, equipment_code, equipment_name, equipment_type, enabled`,
        [name, type, enabled, id]
      );
      const r = res.rows[0];
      return {
        id: r.equipment_id,
        code: r.equipment_code,
        name: r.equipment_name,
        type: r.equipment_type,
        enabled: Boolean(r.enabled),
      } satisfies EquipmentDTO;
    });

    return ok(updated);
  } catch (err) {
    return handleError(err);
  }
}
