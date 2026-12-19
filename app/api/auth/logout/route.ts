import { NextResponse } from 'next/server';
import { ensureSchema, getPool, sha256 } from '@/lib/db';
import { assertSameOrigin, getSessionToken, handleError, SESSION_COOKIE } from '@/lib/http';

export const runtime = 'nodejs';

export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const token = await getSessionToken();
    if (token) {
      await ensureSchema();
      await getPool().query(
        `UPDATE course_sessions SET revoked_at = COALESCE(revoked_at, now()) WHERE token_hash = $1`,
        [sha256(token)]
      );
    }
    const res = new NextResponse(null, { status: 204 });
    res.cookies.delete(SESSION_COOKIE);
    return res;
  } catch (err) {
    return handleError(err);
  }
}
