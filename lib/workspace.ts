import { seedDefense } from './defense';
import type { PoolClient } from '@neondatabase/serverless';
import { cookies } from 'next/headers';
import { sha256, withTransaction } from './db';
import { SESSION_COOKIE } from './http';

const tables = ['users','sessions','guard','orders','operations','equipment','drafts','tasks','reviews','candidates'];
// Identifiers come only from hashes, never from request strings.
function schema(hash: string) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid session digest');
  return 'demo_' + hash.slice(0, 48);
}

export async function removeDemo(client: PoolClient, hash: string) {
  const name = schema(hash);
  const exists = await client.query('SELECT 1 FROM pg_namespace WHERE nspname=$1',[name]);
  if (!exists.rows.length) return;
  await client.query('DROP TABLE '+tables.map(t=>name+'.course_'+t).join(','));
  await client.query('DROP SCHEMA '+name);
}

export async function startDemo(client: PoolClient, token: string) {
  const name = schema(sha256(token));
  // Reclaim abandoned sessions on later logins. Lock the session before cleanup.
  const expired = await client.query(`
    SELECT token_hash FROM public.course_sessions s
    JOIN pg_namespace n ON n.nspname = 'demo_' || left(s.token_hash,48)
    WHERE s.expires_at <= now() OR s.revoked_at IS NOT NULL
    LIMIT 3 FOR UPDATE OF s SKIP LOCKED`);
  for (const row of expired.rows) await removeDemo(client,row.token_hash);
  await client.query(`DO $copy$
    BEGIN
      CREATE SCHEMA ${name};
      ${tables.map(t=>'CREATE TABLE '+name+'.course_'+t+' (LIKE public.course_'+t+' INCLUDING ALL);').join('\n')}
      INSERT INTO ${name}.course_users(id,username,name,role,enabled,password_hash,created_at)
        SELECT id,username,name,role,enabled,'',created_at FROM public.course_users WHERE username NOT IN ('sample_planner','sample_manager');
      INSERT INTO ${name}.course_guard(guard_key) VALUES ('PLANNING_DATA');
      INSERT INTO ${name}.course_users(id,username,name,role,enabled,password_hash) VALUES
        ('sample-planner','sample_planner','李工（示例）','planner',true,''),
        ('sample-manager','sample_manager','王主任（示例）','production_manager',true,'');
    END $copy$`);
  await seedDefense(client, name);
}

// SET LOCAL expires at transaction end, even on pooled connections. No public fallback.
export async function withWorkspace<T>(fn: (client: PoolClient) => Promise<T>) {
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';
  if (!token.startsWith('demo.')) return withTransaction(fn);
  const hash = sha256(token);
  return withTransaction(async client => {
    const active = await client.query(`SELECT 1 FROM public.course_sessions
      WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now() FOR SHARE`,[hash]);
    if (!active.rows.length) throw new Error('演示已结束，请重新登录');
    await client.query('SET LOCAL search_path TO '+schema(hash));
    return fn(client);
  });
}

export function withPlanningLock<T>(fn: (client: PoolClient) => Promise<T>) {
  return withWorkspace(async client => {
    await client.query("SELECT guard_key FROM course_guard WHERE guard_key='PLANNING_DATA' FOR UPDATE");
    return fn(client);
  });
}
