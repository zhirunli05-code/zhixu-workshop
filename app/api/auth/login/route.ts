import { startDemo } from '@/lib/workspace';
import { NextResponse } from 'next/server';
import { compare } from 'bcryptjs';
import { withTransaction, sha256 } from '@/lib/db';
import { ApiError, assertSameOrigin, handleError, SESSION_COOKIE } from '@/lib/http';
import type { Role } from '@/lib/scheduling';

export const runtime = 'nodejs';

export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const body = await req.json();
    const username = String(body.username ?? '').trim().toLowerCase();
    const password = String(body.password ?? '');

    if (!username || !password || password.length > 64) {
      throw new ApiError(400, 'VALIDATION_ERROR', '请输入有效的账号和密码', {
        username: !username ? '请输入账号' : '',
        password: !password || password.length > 64 ? '请输入有效密码' : '',
      });
    }

    const session = await withTransaction(async (pool) => {
      const res = await pool.query(
        `SELECT id, username, name, role, enabled, password_hash, auth_version, failed_count, locked_until
         FROM course_users WHERE username = $1 FOR UPDATE`,
        [username]
      );
      const user = res.rows[0];

      if (user?.locked_until && Date.parse(user.locked_until) > Date.now()) {
        throw new ApiError(401, 'AUTH_FAILED', '账号或密码错误，或账号已停用/锁定');
      }

      const passwordOk = user && user.enabled && (await compare(password, user.password_hash));
      if (!passwordOk) {
        if (user?.enabled) {
          await pool.query(
            `UPDATE course_users
             SET failed_count = CASE WHEN failed_count + 1 >= 5 THEN 0 ELSE failed_count + 1 END,
                 locked_until = CASE WHEN failed_count + 1 >= 5 THEN now() + interval '15 minutes' ELSE locked_until END
             WHERE id = $1`,
            [user.id]
          );
        }
        return null;
      }

      await pool.query(
        `UPDATE course_users SET failed_count = 0, locked_until = NULL WHERE id = $1`,
        [user.id]
      );

      const token = (body.demo === true ? "demo." : "") + crypto.randomUUID() + crypto.randomUUID();
      await pool.query(
        `INSERT INTO course_sessions(token_hash, user_id, auth_version, created_at, expires_at)
         VALUES($1, $2, $3, now(), now() + interval '8 hours')`,
        [sha256(token), user.id, Number(user.auth_version)]
      );

      if (body.demo === true) await startDemo(pool, token);
      return { user, token };
    });
    if (!session) throw new ApiError(401, 'AUTH_FAILED', '账号或密码错误，或账号已停用/锁定');
    const { user, token } = session;
    const response = NextResponse.json({
      data: {
        user: {
          id: user.id,
          username: user.username,
          name: user.name,
          role: user.role as Role,
          enabled: Boolean(user.enabled),
        },
      },
    });
    response.cookies.set(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: new URL(req.url).protocol === 'https:',
      maxAge: 28800,
      path: '/',
    });
    return response;
  } catch (err) {
    return handleError(err);
  }
}
