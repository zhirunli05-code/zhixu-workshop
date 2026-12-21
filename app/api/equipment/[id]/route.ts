import { withPlanningLock } from '@/lib/workspace';
import { isFlange } from '@/lib/resource-summary';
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

    const demoBackup = id === 'Q02' && (await getSessionToken()).startsWith('demo.');
    const shortcut = demoBackup && typeof body.rejectedId === 'string';
    const name = shortcut ? '' : requireText(body.name, 'name', '设备名称', 1, 100);
    const type = shortcut ? 'quality' : requireEquipmentType(body.type, 'type', '设备类型');
    const enabled = body.enabled !== false;

    const updated = await withPlanningLock(async (client) => {
      const check = await client.query(
        `SELECT equipment_id, equipment_name, equipment_type, enabled FROM course_equipment WHERE equipment_id = $1 FOR UPDATE`,
        [id]
      );
      if (!check.rows.length) {
        throw new ApiError(404, 'NOT_FOUND', '目标设备不存在');
      }
      if (demoBackup && enabled && (!check.rows[0].enabled || shortcut)) {
        const rejected = await client.query(
          "SELECT input_snapshot FROM course_drafts WHERE version_no=1 AND status='REJECTED' AND ($1::text IS NULL OR draft_id=$1)",
          [shortcut ? body.rejectedId : null]
        );
        if (!rejected.rows.some(row => isFlange(row.input_snapshot) &&
          !row.input_snapshot.equipment.some((e:EquipmentDTO)=>e.code==='Q02'))) {
          throw new ApiError(409,'REJECTION_REQUIRED','请先提交并驳回法兰质检排程第一版，再启用备用工位 Q02');
        }
        if (shortcut && check.rows[0].equipment_type !== 'quality') {
          throw new ApiError(409,'TYPE_CHANGED','请先将 Q02 的类型恢复为质检工位');
        }
      }
      const res = await client.query(
        `UPDATE course_equipment
         SET equipment_name = $1, equipment_type = $2, enabled = $3
         WHERE equipment_id = $4
         RETURNING equipment_id, equipment_code, equipment_name, equipment_type, enabled`,
        [shortcut ? check.rows[0].equipment_name : name, type, enabled, id]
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
