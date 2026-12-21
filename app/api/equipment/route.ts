import { typeName } from '@/lib/equipment-types';
import { withPlanningLock, withWorkspace } from '@/lib/workspace';
import { ensureSchema } from '@/lib/db';
import {
  ApiError,
  assertSameOrigin,
  handleError,
  ok,
  parsePagination,
  requireAuth,
  requireEquipmentType, requireBizCode,
  requireText,
} from '@/lib/http';
import type { EquipmentDTO } from '@/lib/scheduling';

export const runtime = 'nodejs';

export async function GET(req: Request) {
  try {
    await requireAuth(['admin', 'planner']);
    await ensureSchema();
    const { page, pageSize, offset } = parsePagination(req.url);
    const sp = new URL(req.url).searchParams;
    const keyword = (sp.get('keyword') ?? '').trim().toLowerCase();
    const typeFilter = (sp.get('type') ?? '').trim();
    const enabledFilter = (sp.get('enabled') ?? '').trim();

    const conditions: string[] = [];
    const params: unknown[] = [];

    return await withWorkspace(async pool => {
      const groups = await pool.query(`SELECT equipment_type, count(*)::int AS total,
        count(*) FILTER (WHERE enabled)::int AS enabled
        FROM course_equipment GROUP BY equipment_type ORDER BY equipment_type`);
      const equipmentTypes = groups.rows.map(r => String(r.equipment_type));
      const total = groups.rows.reduce((n,r) => n + Number(r.total), 0);
      const enabled = groups.rows.reduce((n,r) => n + Number(r.enabled), 0);
      if (keyword) {
        params.push(`%${keyword}%`);
        const idx = params.length;
        params.push(equipmentTypes.filter(t => typeName(t).toLowerCase().includes(keyword)));
        conditions.push(`(lower(equipment_code) LIKE $${idx} OR lower(equipment_name) LIKE $${idx} OR lower(equipment_type) LIKE $${idx} OR equipment_type = ANY($${params.length}::text[]))`);
      }
      if (typeFilter) {
        params.push(typeFilter);
        conditions.push(`equipment_type = $${params.length}`);
      }
      if (enabledFilter === 'true' || enabledFilter === 'false') {
        params.push(enabledFilter === 'true');
        conditions.push(`enabled = $${params.length}`);
      }

      const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      const [countRes, listRes] = await Promise.all([
        pool.query(`SELECT count(*)::int AS total FROM course_equipment ${whereClause}`, params),
        pool.query(
          `SELECT equipment_id, equipment_code, equipment_name, equipment_type, enabled
           FROM course_equipment ${whereClause}
           ORDER BY equipment_code ASC
           LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, pageSize, offset]
        ),
      ]);

      const items: EquipmentDTO[] = listRes.rows.map((r) => ({
        id: r.equipment_id,
        code: r.equipment_code,
        name: r.equipment_name,
        type: r.equipment_type,
        enabled: Boolean(r.enabled),
      }));

      return ok({
        items,
        equipmentTypes,
        stats: { total, enabled, disabled: total - enabled },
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
    await requireAuth(['admin']);
    const body = await req.json();

    const code = requireBizCode(body.code, 'code', '设备编号');
    const name = requireText(body.name, 'name', '设备名称', 1, 100);
    const type = requireEquipmentType(body.type, 'type', '设备类型');
    const enabled = body.enabled !== false;

    const created = await withPlanningLock(async (client) => {
      const dup = await client.query(
        `SELECT equipment_id FROM course_equipment WHERE equipment_code = $1`,
        [code]
      );
      if (dup.rows.length) {
        throw new ApiError(409, 'DUPLICATE_CODE', `设备编号 ${code} 已存在`, {
          code: '设备编号重复',
        });
      }
      const id = crypto.randomUUID();
      const res = await client.query(
        `INSERT INTO course_equipment(equipment_id, equipment_code, equipment_name, equipment_type, enabled)
         VALUES($1, $2, $3, $4, $5)
         RETURNING equipment_id, equipment_code, equipment_name, equipment_type, enabled`,
        [id, code, name, type, enabled]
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

    return ok(created, undefined, 201);
  } catch (err) {
    return handleError(err);
  }
}
