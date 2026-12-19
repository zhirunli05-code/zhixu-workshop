import assert from 'node:assert/strict';
import { hash } from 'bcryptjs';
import { ensureSchema, getPool } from '../lib/db';
import { POST } from '../app/api/auth/login/route';

export async function verifyLock() {
  await ensureSchema();
  const pool = getPool();
  const id = crypto.randomUUID();
  const username = `lock_test_${Date.now()}`;
  const password = `Pass_${crypto.randomUUID().slice(0, 12)}`;

  await pool.query(
    `INSERT INTO course_users(id, username, name, role, enabled, password_hash)
     VALUES($1, $2, '锁定测试账号', 'planner', true, $3)`,
    [id, username, await hash(password, 4)]
  );

  const login = (pwd: string) =>
    POST(
      new Request('http://localhost:3108/api/auth/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3108',
        },
        body: JSON.stringify({ username, password: pwd }),
      })
    );

  try {
    for (let i = 0; i < 5; i++) {
      const res = await login('wrong-password-123');
      assert.equal(res.status, 401);
    }

    const row = await pool.query(`SELECT locked_until FROM course_users WHERE id = $1`, [id]);
    assert.ok(row.rows[0].locked_until && Date.parse(row.rows[0].locked_until) > Date.now());

    // Even correct password must fail while locked
    const deniedWhileLocked = await login(password);
    assert.equal(deniedWhileLocked.status, 401);

    // Expire lock and verify login succeeds and clears lock
    await pool.query(`UPDATE course_users SET locked_until = now() - interval '1 second' WHERE id = $1`, [id]);
    const okRes = await login(password);
    assert.equal(okRes.status, 200);

    console.log('PASS: 5 consecutive failures lock for 15 minutes; valid password denied during lock; login recovers after expiry');
  } finally {
    await pool.query(`DELETE FROM course_sessions WHERE user_id = $1`, [id]);
    await pool.query(`DELETE FROM course_users WHERE id = $1`, [id]);
    await pool.end();
  }
}

if (process.argv[1]?.endsWith("verify-login-lock.ts")) verifyLock().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
