import { withPlanningLock } from '@/lib/workspace';
import type { SchedulingInput } from '@/lib/scheduling';
import { ApiError, getSessionToken, assertSameOrigin, handleError, ok, requireAuth, requireEquipmentType, requireText } from '@/lib/http';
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

    const demoBackup = (await getSessionToken()).startsWith('demo.');
    const shortcut = demoBackup && typeof body.rejectedId === 'string';
    const name = shortcut ? '' : requireText(body.name, 'name', '设备名称', 1, 100);
    const type = shortcut ? '' : requireEquipmentType(body.type, 'type', '设备类型');
    const enabled = body.enabled !== false;

    const updated = await withPlanningLock(async (client) => {
      const check = await client.query(
        `SELECT equipment_id, equipment_code, equipment_name, equipment_type, enabled FROM course_equipment WHERE equipment_id = $1 FOR UPDATE`,
        [id]
      );
      if (!check.rows.length) {
        throw new ApiError(404, 'NOT_FOUND', '目标设备不存在');
      }
      const current = check.rows[0];
      // Reserve the demo's standby inspection station until a matching rejection.
      if (demoBackup && enabled && (shortcut || (!current.enabled && current.equipment_code === 'Q02'))) {
        const rejected = await client.query(
          "SELECT input_snapshot FROM course_drafts d WHERE status='REJECTED' AND NOT EXISTS (SELECT 1 FROM course_drafts n WHERE n.group_id=d.group_id AND n.version_no>d.version_no) AND ($1::text IS NULL OR draft_id=$1)",
          [shortcut ? body.rejectedId : null]);
        if (!rejected.rows.some(row => {
          const input: SchedulingInput = row.input_snapshot;
          return !input.equipment.some(e=>e.id===id) &&
            input.orders.some(o=>o.operations.some(op=>op.type===current.equipment_type));
        })) throw new ApiError(409,'REJECTION_REQUIRED','请先驳回包含该设备类型的草案，再调整设备资源');
      }
      const res = await client.query(
        `UPDATE course_equipment
         SET equipment_name = $1, equipment_type = $2, enabled = $3
         WHERE equipment_id = $4
         RETURNING equipment_id, equipment_code, equipment_name, equipment_type, enabled`,
        [shortcut ? check.rows[0].equipment_name : name, shortcut ? current.equipment_type : type, enabled, id]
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
