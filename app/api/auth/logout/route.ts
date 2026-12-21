import { NextResponse } from 'next/server';
import { removeDemo } from '@/lib/workspace';
import { withTransaction, sha256 } from '@/lib/db';
import { assertSameOrigin, getSessionToken, handleError, SESSION_COOKIE } from '@/lib/http';

export const runtime = 'nodejs';

export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const token = await getSessionToken();
    if (token) {
      await withTransaction(async client => {
        const updated = await client.query(
        `UPDATE course_sessions SET revoked_at = COALESCE(revoked_at, now()) WHERE token_hash = $1 RETURNING token_hash`,
        [sha256(token)]
        );
        if (updated.rows.length && token.startsWith('demo.')) await removeDemo(client, sha256(token));
      });
    }
    const res = new NextResponse(null, { status: 204 });
    res.cookies.delete(SESSION_COOKIE);
    return res;
  } catch (err) {
    return handleError(err);
  }
}
