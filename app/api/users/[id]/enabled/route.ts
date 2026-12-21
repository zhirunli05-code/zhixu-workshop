import { withWorkspace } from '@/lib/workspace';
import { ApiError, assertSameOrigin, handleError, ok, requireAuth } from '@/lib/http';
import type { Role } from '@/lib/scheduling';

export const runtime = 'nodejs';

export async function PATCH(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    assertSameOrigin(req);
    const admin = await requireAuth(['admin']);
    const { id } = await context.params;
    const body = await req.json();

    if (typeof body.enabled !== 'boolean') {
      throw new ApiError(400, 'VALIDATION_ERROR', 'enabled 参数必须为布尔值', {
        enabled: '请明确启用或停用状态',
      });
    }
    if (id === admin.id) {
      throw new ApiError(400, 'FORBIDDEN_OPERATION', '不能停用当前登录的管理员账号');
    }

    const updated = await withWorkspace(async (client) => {
      const check = await client.query(
        `SELECT id, username, name, role, enabled FROM course_users WHERE id = $1 FOR UPDATE`,
        [id]
      );
      if (!check.rows.length) {
        throw new ApiError(404, 'NOT_FOUND', '目标业务账号不存在');
      }
      if (check.rows[0].role === 'admin') {
        throw new ApiError(403, 'FORBIDDEN_OPERATION', '仅可停用或启用计划员与生产负责人账号');
      }

      const res = await client.query(
        `UPDATE course_users
         SET enabled = $1,
             auth_version = auth_version + 1,
             failed_count = 0,
             locked_until = NULL
         WHERE id = $2
         RETURNING id, username, name, role, enabled`,
        [body.enabled, id]
      );
      await client.query(
        `UPDATE course_sessions SET revoked_at = COALESCE(revoked_at, now()) WHERE user_id = $1`,
        [id]
      );
      return res.rows[0];
    });

    return ok({
      id: updated.id,
      username: updated.username,
      name: updated.name,
      role: updated.role as Role,
      enabled: Boolean(updated.enabled),
    });
  } catch (err) {
    return handleError(err);
  }
}
