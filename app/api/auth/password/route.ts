import { NextResponse } from 'next/server';
import { compare, hash } from 'bcryptjs';
import { withTransaction } from '@/lib/db';
import {
  ApiError,
  assertSameOrigin,
  handleError,
  getSessionToken,
  requireAuth,
  requirePassword,
  SESSION_COOKIE,
} from '@/lib/http';

export const runtime = 'nodejs';

export async function PUT(req: Request) {
  try {
    assertSameOrigin(req);
    const user = await requireAuth();
    if ((await getSessionToken()).startsWith('demo.')) throw new ApiError(403,'DEMO','演示中不可修改登录密码');
    const body = await req.json();
    const oldPassword = String(body.oldPassword ?? '');
    if (!oldPassword) {
      throw new ApiError(400, 'VALIDATION_ERROR', '请输入原密码', {
        oldPassword: '请输入原密码',
      });
    }
    const newPassword = requirePassword(body.newPassword, 'newPassword', '新密码');
    if (body.confirmPassword !== undefined && String(body.confirmPassword) !== newPassword) {
      throw new ApiError(400, 'VALIDATION_ERROR', '两次输入的新密码不一致', {
        confirmPassword: '两次输入的新密码不一致',
      });
    }

    await withTransaction(async (client) => {
      const res = await client.query(
        `SELECT password_hash FROM course_users WHERE id = $1 FOR UPDATE`,
        [user.id]
      );
      if (!res.rows.length || !(await compare(oldPassword, res.rows[0].password_hash))) {
        throw new ApiError(400, 'INVALID_PASSWORD', '原密码不正确', {
          oldPassword: '原密码不正确',
        });
      }
      const nextHash = await hash(newPassword, 12);
      await client.query(
        `UPDATE course_users
         SET password_hash = $1, auth_version = auth_version + 1, failed_count = 0, locked_until = NULL
         WHERE id = $2`,
        [nextHash, user.id]
      );
      await client.query(
        `UPDATE course_sessions SET revoked_at = COALESCE(revoked_at, now()) WHERE user_id = $1`,
        [user.id]
      );
    });

    const res = new NextResponse(null, { status: 204 });
    res.cookies.delete(SESSION_COOKIE);
    return res;
  } catch (err) {
    return handleError(err);
  }
}
