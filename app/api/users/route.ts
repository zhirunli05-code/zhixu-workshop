import { withWorkspace } from '@/lib/workspace';
import { hash } from 'bcryptjs';
import { ensureSchema } from '@/lib/db';
import {
  ApiError,
  assertSameOrigin,
  handleError,
  ok,
  parsePagination,
  requireAuth,
  requirePassword,
  requireText,
  requireUsername,
} from '@/lib/http';
import type { Role, UserDTO } from '@/lib/scheduling';

export const runtime = 'nodejs';

export async function GET(req: Request) {
  try {
    await requireAuth(['admin']);
    await ensureSchema();
    const { page, pageSize, offset } = parsePagination(req.url);
    const keyword = (new URL(req.url).searchParams.get('keyword') ?? '').trim().toLowerCase();
    const like = `%${keyword}%`;

    return await withWorkspace(async pool => {
      const whereClause = keyword
        ? `WHERE lower(username) LIKE $1 OR lower(name) LIKE $1`
        : '';
      const countParams = keyword ? [like] : [];
      const listParams = keyword ? [like, pageSize, offset] : [pageSize, offset];

      const [countRes, listRes] = await Promise.all([
        pool.query(`SELECT count(*)::int AS total FROM course_users ${whereClause}`, countParams),
        pool.query(
          `SELECT id, username, name, role, enabled, locked_until, created_at
           FROM course_users ${whereClause}
           ORDER BY CASE role WHEN 'admin' THEN 0 WHEN 'planner' THEN 1 ELSE 2 END, username ASC
           LIMIT $${keyword ? 2 : 1} OFFSET $${keyword ? 3 : 2}`,
          listParams
        ),
      ]);

      const items: UserDTO[] = listRes.rows.map((r) => ({
        id: r.id,
        username: r.username,
        name: r.name,
        role: r.role as Role,
        enabled: Boolean(r.enabled),
        lockedUntil: r.locked_until ? new Date(r.locked_until).toISOString() : null,
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : undefined,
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
    await requireAuth(['admin']);
    const body = await req.json();

    const username = requireUsername(body.username);
    const name = requireText(body.name ?? body.displayName, 'name', '用户姓名', 1, 100);
    const password = requirePassword(body.password, 'password', '初始密码');
    const roleRaw = String(body.role ?? '').trim().toLowerCase();
    if (roleRaw !== 'planner' && roleRaw !== 'production_manager') {
      throw new ApiError(400, 'VALIDATION_ERROR', '业务账号角色仅限计划员或生产负责人', {
        role: '仅可选择计划员或生产负责人',
      });
    }

    await ensureSchema();
    const id = crypto.randomUUID();
    const passwordHash = await hash(password, 12);
    const res = await withWorkspace(client => client.query(
      `INSERT INTO course_users(id, username, name, role, enabled, password_hash, auth_version, created_at)
       VALUES($1, $2, $3, $4, true, $5, 1, now())
       RETURNING id, username, name, role, enabled, created_at`,
      [id, username, name, roleRaw, passwordHash]
    ));
    const r = res.rows[0];
    return ok(
      {
        id: r.id,
        username: r.username,
        name: r.name,
        role: r.role as Role,
        enabled: Boolean(r.enabled),
        createdAt: new Date(r.created_at).toISOString(),
      },
      undefined,
      201
    );
  } catch (err) {
    return handleError(err);
  }
}
