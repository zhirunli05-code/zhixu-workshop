import { archiveLegacy, restoreLegacy } from './legacy';
import { createHash } from 'node:crypto';
import { Pool, type PoolClient } from '@neondatabase/serverless';
import type {
  DraftDTO,
  DraftStatus,
  EquipmentDTO,
  OperationDTO,
  OrderDTO,
  ReviewDTO,
  ReviewDecision,
  Role,
  SchedulingInput,
  TaskDTO,
  UserDTO,
} from './scheduling';
import {
  buildCriticalInput,
  evaluateLateness,
  normalizeDurationHours,
} from './scheduling';

const globalForPool = globalThis as typeof globalThis & {
  __zhixuCoursePool?: Pool;
  __zhixuCourseInit?: Promise<void>;
};

export function getPool(): Pool {
  if (!globalForPool.__zhixuCoursePool) {
    globalForPool.__zhixuCoursePool = new Pool({
      connectionString: process.env.DATABASE_URL!,
      max: 10,
    });
  }
  return globalForPool.__zhixuCoursePool;
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  await ensureSchema();
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function withPlanningLock<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  return withTransaction(async (client) => {
    await client.query(
      "SELECT guard_key FROM course_guard WHERE guard_key = 'PLANNING_DATA' FOR UPDATE"
    );
    return fn(client);
  });
}

export function ensureSchema(): Promise<void> {
  if (!globalForPool.__zhixuCourseInit) {
    globalForPool.__zhixuCourseInit = getPool().query(
      "SELECT guard_key FROM course_guard WHERE guard_key='PLANNING_DATA'"
    ).then(({ rows }) => {
      if (!rows.length) throw new Error('缺少规划保护行，请先运行数据库迁移');
    }).catch((err) => {
      globalForPool.__zhixuCourseInit = undefined;
      throw err;
    });
  }
  return globalForPool.__zhixuCourseInit;
}

export async function runSchemaMigration(): Promise<void> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    // Serialize explicit migrations across concurrent serverless requests
    await client.query('SELECT pg_advisory_xact_lock(720261207)');

    // 1. course_users (preserve existing rows, add missing design columns)
    await client.query(`
      CREATE TABLE IF NOT EXISTS course_users (
        id text PRIMARY KEY,
        username varchar(40) UNIQUE NOT NULL,
        name varchar(100) NOT NULL,
        role varchar(24) NOT NULL CHECK (role IN ('admin','planner','production_manager')),
        enabled boolean NOT NULL DEFAULT true,
        password_hash text NOT NULL,
        auth_version integer NOT NULL DEFAULT 1,
        failed_count integer NOT NULL DEFAULT 0,
        locked_until timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await client.query(`ALTER TABLE course_users ADD COLUMN IF NOT EXISTS auth_version integer NOT NULL DEFAULT 1`);
    await client.query(`ALTER TABLE course_users ADD COLUMN IF NOT EXISTS failed_count integer NOT NULL DEFAULT 0`);
    await client.query(`ALTER TABLE course_users ADD COLUMN IF NOT EXISTS locked_until timestamptz`);
    await client.query(`ALTER TABLE course_users ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now()`);

    // Seed initial accounts only if course_users is empty and legacy users table exists
    const userCountRes = await client.query(`SELECT count(*)::int AS cnt FROM course_users`);
    if (userCountRes.rows[0].cnt === 0) {
      const legacyUsersExists = await client.query(
        `SELECT to_regclass('public.users') AS u, to_regclass('public.user_roles') AS ur, to_regclass('public.roles') AS r`
      );
      if (legacyUsersExists.rows[0].u && legacyUsersExists.rows[0].ur && legacyUsersExists.rows[0].r) {
        await client.query(`
          INSERT INTO course_users(id, username, name, role, enabled, password_hash)
          SELECT DISTINCT ON (u.id)
            u.id,
            lower(COALESCE(u.username, u.email)),
            u.name,
            r.code,
            u.status = 'active',
            u.password_hash
          FROM users u
          JOIN user_roles ur ON ur.user_id = u.id
          JOIN roles r ON r.id = ur.role_id
          WHERE r.code IN ('admin','planner','production_manager')
          ORDER BY u.id, CASE r.code WHEN 'admin' THEN 0 WHEN 'planner' THEN 1 ELSE 2 END
          ON CONFLICT DO NOTHING
        `);
      }
    }

    // 2. course_sessions
    await client.query(`
      CREATE TABLE IF NOT EXISTS course_sessions (
        token_hash text PRIMARY KEY,
        user_id text NOT NULL REFERENCES course_users(id) ON DELETE CASCADE,
        auth_version integer NOT NULL DEFAULT 1,
        created_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL,
        revoked_at timestamptz
      )
    `);
    await client.query(`ALTER TABLE course_sessions ADD COLUMN IF NOT EXISTS auth_version integer NOT NULL DEFAULT 1`);
    await client.query(`ALTER TABLE course_sessions ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now()`);
    await client.query(`ALTER TABLE course_sessions ADD COLUMN IF NOT EXISTS revoked_at timestamptz`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_course_sessions_user ON course_sessions(user_id)`);

    // 3. Detect if course_orders is still legacy (id, payload jsonb) and migrate losslessly
    const colCheck = await client.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'course_orders'
    `);
    const existingCols = new Set(colCheck.rows.map((r: { column_name: string }) => r.column_name));
    const needsUpgradeFromLegacyJsonb = existingCols.size > 0 && !existingCols.has('order_code');

    if (needsUpgradeFromLegacyJsonb) {
      if (!existingCols.has('payload')) throw new Error('无法识别旧表结构，升级已中止');
      await archiveLegacy(client);
    }

    // 4. Create normalized relational tables matching Chapter 5
    await client.query(`
      CREATE TABLE IF NOT EXISTS course_guard (
        guard_key varchar(40) PRIMARY KEY
      )
    `);
    await client.query(`INSERT INTO course_guard(guard_key) VALUES ('PLANNING_DATA') ON CONFLICT DO NOTHING`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS course_orders (
        order_id text PRIMARY KEY,
        order_code varchar(40) UNIQUE NOT NULL,
        order_name varchar(100) NOT NULL,
        due_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS course_operations (
        operation_id text PRIMARY KEY,
        order_id text NOT NULL REFERENCES course_orders(order_id) ON DELETE RESTRICT,
        operation_name varchar(100) NOT NULL,
        sequence_no integer NOT NULL CHECK (sequence_no > 0),
        equipment_type varchar(40) NOT NULL,
        duration_hours numeric(12,4) NOT NULL CHECK (duration_hours > 0),
        is_active boolean NOT NULL DEFAULT true
      )
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_course_operations_active_seq
      ON course_operations(order_id, sequence_no)
      WHERE is_active = true
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_course_operations_lookup
      ON course_operations(order_id, is_active, sequence_no)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS course_equipment (
        equipment_id text PRIMARY KEY,
        equipment_code varchar(40) UNIQUE NOT NULL,
        equipment_name varchar(100) NOT NULL,
        equipment_type varchar(40) NOT NULL,
        enabled boolean NOT NULL DEFAULT true
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_course_equipment_type_enabled
      ON course_equipment(equipment_type, enabled)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS course_drafts (
        draft_id text PRIMARY KEY,
        group_id text NOT NULL,
        version_no integer NOT NULL CHECK (version_no > 0),
        draft_name varchar(100) NOT NULL,
        author_id text NOT NULL REFERENCES course_users(id) ON DELETE RESTRICT,
        status varchar(12) NOT NULL CHECK (status IN ('DRAFT','PENDING','APPROVED','REJECTED')),
        start_at timestamptz NOT NULL,
        input_snapshot jsonb NOT NULL,
        critical_input jsonb NOT NULL,
        save_request_key text NOT NULL,
        save_request_digest text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        submitted_at timestamptz,
        UNIQUE(group_id, version_no),
        UNIQUE(author_id, save_request_key)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_course_drafts_status_sub ON course_drafts(status, submitted_at)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_course_drafts_author_created ON course_drafts(author_id, created_at)`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS course_tasks (
        task_id text PRIMARY KEY,
        draft_id text NOT NULL REFERENCES course_drafts(draft_id) ON DELETE RESTRICT,
        operation_id text NOT NULL REFERENCES course_operations(operation_id) ON DELETE RESTRICT,
        equipment_id text NOT NULL REFERENCES course_equipment(equipment_id) ON DELETE RESTRICT,
        start_at timestamptz NOT NULL,
        end_at timestamptz NOT NULL CHECK (end_at > start_at),
        order_id_snapshot text NOT NULL,
        order_code_snapshot varchar(40) NOT NULL,
        order_name_snapshot varchar(100) NOT NULL,
        operation_name_snapshot varchar(100) NOT NULL,
        equipment_name_snapshot varchar(100) NOT NULL,
        UNIQUE(draft_id, operation_id)
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_course_tasks_draft_eq_start
      ON course_tasks(draft_id, equipment_id, start_at)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS course_reviews (
        review_id text PRIMARY KEY,
        draft_id text UNIQUE NOT NULL REFERENCES course_drafts(draft_id) ON DELETE RESTRICT,
        reviewer_id text NOT NULL REFERENCES course_users(id) ON DELETE RESTRICT,
        decision varchar(12) NOT NULL CHECK (decision IN ('APPROVED','REJECTED')),
        opinion varchar(1000) NOT NULL CHECK (length(btrim(opinion)) BETWEEN 1 AND 1000),
        reviewed_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS course_candidates (
        candidate_id text PRIMARY KEY,
        owner_id text NOT NULL REFERENCES course_users(id) ON DELETE CASCADE,
        payload_json jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_course_candidates_owner_exp
      ON course_candidates(owner_id, expires_at)
    `);

    // 5. Deferred constraint triggers (Chapter 5.5 Table 5-10)
    await client.query(`
      CREATE OR REPLACE FUNCTION course_check_draft_consistency()
      RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        target_draft_id text;
        d_status text;
        d_submitted timestamptz;
        review_cnt integer;
        review_dec text;
        task_cnt integer;
      BEGIN
        IF current_setting('app.allow_test_cleanup', true) = 'on' THEN
          RETURN NULL;
        END IF;

        IF TG_TABLE_NAME = 'course_drafts' THEN
          target_draft_id := COALESCE(NEW.draft_id, OLD.draft_id);
        ELSE
          target_draft_id := COALESCE(NEW.draft_id, OLD.draft_id);
        END IF;

        SELECT status, submitted_at INTO d_status, d_submitted
        FROM course_drafts WHERE draft_id = target_draft_id;

        IF NOT FOUND THEN
          RETURN NULL;
        END IF;

        SELECT count(*)::int INTO task_cnt FROM course_tasks WHERE draft_id = target_draft_id;
        IF task_cnt < 1 THEN
          RAISE EXCEPTION '已保存草案必须至少包含一条排程任务' USING ERRCODE = 'P0001';
        END IF;

        SELECT count(*)::int, max(decision) INTO review_cnt, review_dec
        FROM course_reviews WHERE draft_id = target_draft_id;

        IF d_status IN ('DRAFT', 'PENDING') THEN
          IF review_cnt <> 0 THEN
            RAISE EXCEPTION '草稿或待审核状态不允许存在最终审核记录' USING ERRCODE = 'P0001';
          END IF;
          IF d_status = 'PENDING' AND d_submitted IS NULL THEN
            RAISE EXCEPTION '待审核版本必须记录提交时间' USING ERRCODE = 'P0001';
          END IF;
        ELSIF d_status IN ('APPROVED', 'REJECTED') THEN
          IF review_cnt <> 1 OR review_dec <> d_status THEN
            RAISE EXCEPTION '终态草案必须恰有一条决定一致的最终审核记录' USING ERRCODE = 'P0001';
          END IF;
          IF d_submitted IS NULL THEN
            RAISE EXCEPTION '终态草案必须保留提交时间' USING ERRCODE = 'P0001';
          END IF;
        END IF;

        RETURN NULL;
      END $$;
    `);

    await client.query(`DROP TRIGGER IF EXISTS trg_course_draft_consistency ON course_drafts`);
    await client.query(`
      CREATE CONSTRAINT TRIGGER trg_course_draft_consistency
      AFTER INSERT OR UPDATE ON course_drafts
      DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION course_check_draft_consistency()
    `);

    await client.query(`DROP TRIGGER IF EXISTS trg_course_review_consistency ON course_reviews`);
    await client.query(`
      CREATE CONSTRAINT TRIGGER trg_course_review_consistency
      AFTER INSERT OR UPDATE OR DELETE ON course_reviews
      DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION course_check_draft_consistency()
    `);

    // 6. Immutability trigger: forbid mutating saved tasks, reviews, or fixed draft columns
    await client.query(`
      CREATE OR REPLACE FUNCTION course_guard_immutable_history()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF current_setting('app.allow_test_cleanup', true) = 'on' THEN
          IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
          RETURN NEW;
        END IF;

        IF TG_OP = 'DELETE' THEN
          RAISE EXCEPTION '历史业务记录受只读保护，禁止物理删除' USING ERRCODE = 'P0001';
        END IF;

        IF TG_TABLE_NAME IN ('course_tasks', 'course_reviews') AND TG_OP = 'UPDATE' THEN
          RAISE EXCEPTION '历史任务与最终审核记录不可修改' USING ERRCODE = 'P0001';
        END IF;

        IF TG_TABLE_NAME = 'course_drafts' AND TG_OP = 'UPDATE' THEN
          IF NEW.draft_id <> OLD.draft_id
            OR NEW.group_id <> OLD.group_id
            OR NEW.version_no <> OLD.version_no
            OR NEW.draft_name <> OLD.draft_name
            OR NEW.author_id <> OLD.author_id
            OR NEW.start_at <> OLD.start_at
            OR NEW.input_snapshot <> OLD.input_snapshot
            OR NEW.critical_input <> OLD.critical_input
            OR NEW.save_request_key <> OLD.save_request_key
            OR NEW.save_request_digest <> OLD.save_request_digest
          THEN
            RAISE EXCEPTION '草案版本号、编制者与输入快照一经保存不可篡改' USING ERRCODE = 'P0001';
          END IF;
        END IF;
        RETURN NEW;
      END $$;
    `);

    await client.query(`DROP TRIGGER IF EXISTS trg_course_drafts_immutable ON course_drafts`);
    await client.query(`
      CREATE TRIGGER trg_course_drafts_immutable
      BEFORE UPDATE OR DELETE ON course_drafts
      FOR EACH ROW EXECUTE FUNCTION course_guard_immutable_history()
    `);

    await client.query(`DROP TRIGGER IF EXISTS trg_course_tasks_immutable ON course_tasks`);
    await client.query(`
      CREATE TRIGGER trg_course_tasks_immutable
      BEFORE UPDATE OR DELETE ON course_tasks
      FOR EACH ROW EXECUTE FUNCTION course_guard_immutable_history()
    `);

    await client.query(`DROP TRIGGER IF EXISTS trg_course_reviews_immutable ON course_reviews`);
    await client.query(`
      CREATE TRIGGER trg_course_reviews_immutable
      BEFORE UPDATE OR DELETE ON course_reviews
      FOR EACH ROW EXECUTE FUNCTION course_guard_immutable_history()
    `);

    if (needsUpgradeFromLegacyJsonb) await restoreLegacy(client, computeSaveDigest);
    await client.query('COMMIT');
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function getUserBySessionToken(token: string): Promise<UserDTO | null> {
  if (!token) return null;
  await ensureSchema();
  const tokenHash = sha256(token);
  const res = await getPool().query(
    `SELECT u.id, u.username, u.name, u.role, u.enabled, u.locked_until, u.created_at
     FROM course_users u
     JOIN course_sessions s ON s.user_id = u.id
     WHERE s.token_hash = $1
       AND s.revoked_at IS NULL
       AND s.expires_at > now()
       AND u.enabled = true
       AND s.auth_version = u.auth_version`,
    [tokenHash]
  );
  if (!res.rows.length) return null;
  const r = res.rows[0];
  return {
    id: r.id,
    username: r.username,
    name: r.name,
    role: r.role as Role,
    enabled: Boolean(r.enabled),
    lockedUntil: r.locked_until ? new Date(r.locked_until).toISOString() : null,
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : undefined,
  };
}

/**
 * 读取指定订单集合的当前排程输入视图（对应 Repository.readSchedulingInput / readCriticalInput）
 */
export async function readSchedulingInput(
  client: PoolClient,
  orderIds: string[],
  startAtIso: string
): Promise<SchedulingInput | null> {
  if (!orderIds.length) return null;
  const orderRes = await client.query(
    `SELECT order_id, order_code, order_name, due_at, updated_at
     FROM course_orders
     WHERE order_id = ANY($1::text[])
     ORDER BY due_at ASC, order_code ASC`,
    [orderIds]
  );
  if (orderRes.rows.length !== orderIds.length) {
    return null; // 某些订单已不存在
  }

  const opRes = await client.query(
    `SELECT operation_id, order_id, operation_name, sequence_no, equipment_type, duration_hours::text AS duration_hours, is_active
     FROM course_operations
     WHERE order_id = ANY($1::text[]) AND is_active = true
     ORDER BY order_id ASC, sequence_no ASC`,
    [orderIds]
  );

  const opsByOrder = new Map<string, OperationDTO[]>();
  const requiredTypes = new Set<string>();
  for (const row of opRes.rows) {
    const op: OperationDTO = {
      id: row.operation_id,
      orderId: row.order_id,
      name: row.operation_name,
      sequence: Number(row.sequence_no),
      type: row.equipment_type,
      hours: normalizeDurationHours(row.duration_hours),
      isActive: Boolean(row.is_active),
    };
    const arr = opsByOrder.get(row.order_id) ?? [];
    arr.push(op);
    opsByOrder.set(row.order_id, arr);
    requiredTypes.add(op.type);
  }

  const orders: OrderDTO[] = orderRes.rows.map((row) => ({
    id: row.order_id,
    code: row.order_code,
    name: row.order_name,
    due: new Date(row.due_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    operations: opsByOrder.get(row.order_id) ?? [],
  }));

  let equipment: EquipmentDTO[] = [];
  if (requiredTypes.size > 0) {
    const eqRes = await client.query(
      `SELECT equipment_id, equipment_code, equipment_name, equipment_type, enabled
       FROM course_equipment
       WHERE enabled = true AND equipment_type = ANY($1::text[])
       ORDER BY equipment_code ASC`,
      [Array.from(requiredTypes)]
    );
    equipment = eqRes.rows.map((row) => ({
      id: row.equipment_id,
      code: row.equipment_code,
      name: row.equipment_name,
      type: row.equipment_type,
      enabled: Boolean(row.enabled),
    }));
  }

  return {
    schemaVersion: 1,
    ruleId: 'EDD_EFT_V1',
    timezone: 'Asia/Shanghai',
    start: new Date(startAtIso).toISOString(),
    orderIds: orders.map((o) => o.id),
    orders,
    equipment,
  };
}

/**
 * 组装完整草案详情（含输入快照、任务列表、实时计算的晚交提醒与唯一审核记录）
 */
export async function loadDraftDetail(
  client: PoolClient,
  draftId: string
): Promise<DraftDTO | null> {
  const dRes = await client.query(
    `SELECT d.draft_id, d.group_id, d.version_no, d.draft_name, d.author_id, u.name AS author_name,
            d.status, d.start_at, d.input_snapshot, d.created_at, d.submitted_at
     FROM course_drafts d
     JOIN course_users u ON u.id = d.author_id
     WHERE d.draft_id = $1`,
    [draftId]
  );
  if (!dRes.rows.length) return null;
  const dr = dRes.rows[0];
  const snapshot = dr.input_snapshot as SchedulingInput;

  // Build duration & equipment code lookup from snapshot
  const opHoursMap = new Map<string, string>();
  for (const o of snapshot.orders ?? []) {
    for (const op of o.operations ?? []) {
      opHoursMap.set(op.id, op.hours);
    }
  }
  const eqCodeMap = new Map<string, string>(
    (snapshot.equipment ?? []).map((e) => [e.id, e.code])
  );

  const tRes = await client.query(
    `SELECT task_id, operation_id, equipment_id, start_at, end_at,
            order_id_snapshot, order_code_snapshot, order_name_snapshot,
            operation_name_snapshot, equipment_name_snapshot
     FROM course_tasks
     WHERE draft_id = $1
     ORDER BY start_at ASC, order_code_snapshot ASC`,
    [draftId]
  );

  const tasks: TaskDTO[] = tRes.rows.map((r) => {
    const startMs = Date.parse(r.start_at);
    const endMs = Date.parse(r.end_at);
    return {
      taskId: r.task_id,
      operationId: r.operation_id,
      orderId: r.order_id_snapshot,
      orderCode: r.order_code_snapshot,
      orderName: r.order_name_snapshot,
      operationName: r.operation_name_snapshot,
      equipmentId: r.equipment_id,
      equipmentCode: eqCodeMap.get(r.equipment_id) ?? r.equipment_id,
      equipmentName: r.equipment_name_snapshot,
      start: startMs,
      end: endMs,
      startAt: new Date(startMs).toISOString(),
      endAt: new Date(endMs).toISOString(),
      hours: opHoursMap.get(r.operation_id) ?? normalizeDurationHours((endMs - startMs) / 3_600_000),
    };
  });

  const rRes = await client.query(
    `SELECT r.review_id, r.draft_id, r.reviewer_id, u.name AS reviewer_name,
            r.decision, r.opinion, r.reviewed_at
     FROM course_reviews r
     JOIN course_users u ON u.id = r.reviewer_id
     WHERE r.draft_id = $1`,
    [draftId]
  );

  let review: ReviewDTO | null = null;
  if (rRes.rows.length) {
    const rv = rRes.rows[0];
    review = {
      reviewId: rv.review_id,
      draftId: rv.draft_id,
      reviewerId: rv.reviewer_id,
      reviewerName: rv.reviewer_name,
      decision: rv.decision as ReviewDecision,
      opinion: rv.opinion,
      reviewedAt: new Date(rv.reviewed_at).toISOString(),
    };
  }

  return {
    id: dr.draft_id,
    groupId: dr.group_id,
    version: Number(dr.version_no),
    name: dr.draft_name,
    authorId: dr.author_id,
    authorName: dr.author_name,
    status: dr.status as DraftStatus,
    startAt: new Date(dr.start_at).toISOString(),
    createdAt: new Date(dr.created_at).toISOString(),
    submittedAt: dr.submitted_at ? new Date(dr.submitted_at).toISOString() : null,
    input: snapshot,
    tasks,
    lateness: evaluateLateness(snapshot, tasks),
    review,
  };
}

export function computeSaveDigest(candidateId: string, draftName: string, groupId?: string): string {
  return sha256(`${candidateId}|${draftName}|${groupId ?? ''}`);
}

export { buildCriticalInput };
