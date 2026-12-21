import assert from 'node:assert/strict';
import { hash } from 'bcryptjs';
import { ensureSchema, getPool, withTransaction } from '../lib/db';
import {
  computeSchedule,
  durationHoursToMillis,
  validateTasks,
  type DraftDTO,
  type OrderDTO,
  type CandidateDTO,
} from '../lib/scheduling';

export async function verifyCourse(fetch: typeof globalThis.fetch = globalThis.fetch) {
  const base = process.env.VERIFY_BASE_URL ?? 'http://localhost:3108';
  const prefix = `TEST-${Date.now()}`;
  const password = `TestPwd_${crypto.randomUUID().slice(0, 10)}`;
  const createdUserIds: string[] = [];

  await ensureSchema();
  const pool = getPool();

  async function makeSession(role: 'admin' | 'planner' | 'production_manager', tag: string) {
    const id = crypto.randomUUID();
    const username = `${prefix.toLowerCase()}_${tag}`;
    createdUserIds.push(id);
    await pool.query(
      `INSERT INTO course_users(id, username, name, role, enabled, password_hash)
       VALUES($1, $2, $3, $4, true, $5)`,
      [id, username, `测试_${tag}`, role, await hash(password, 4)]
    );
    const r = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(r.status, 200, `login failed for ${role}`);
    const cookie = r.headers.get('set-cookie')!.split(';')[0];
    return { id, username, cookie };
  }

  async function req<T>(
    cookie: string,
    method: string,
    path: string,
    body?: unknown,
    expectedStatus = 200
  ): Promise<{ data: T; warnings?: string[]; code?: string; message?: string }> {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: {
        cookie,
        origin: base,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (expectedStatus === 204) {
      assert.equal(r.status, 204);
      return { data: undefined as T };
    }
    const json = (await r.json()) as { data: T; warnings?: string[]; code?: string; message?: string };
    assert.equal(r.status, expectedStatus, `${method} ${path} expected ${expectedStatus}, got ${r.status}: ${JSON.stringify(json)}`);
    return json;
  }

  const t0 = Date.now();
  const mark = (label: string) => console.log(`[+${Date.now() - t0}ms] ${label}`);

  try {
    // 0. Exact millisecond conversion check (0.0001 h = 360 ms)
    assert.equal(durationHoursToMillis('0.0001'), 360);
    assert.equal(durationHoursToMillis('2.5000'), 9_000_000);

    mark('creating sessions');
    const admin = await makeSession('admin', 'admin');
    const planner = await makeSession('planner', 'planner');
    const manager = await makeSession('production_manager', 'manager');
    mark('sessions ready');

    // 1. Auth /me & role matrix
    const me = await req<{ user: { role: string } }>(planner.cookie, 'GET', '/api/auth/me');
    assert.equal(me.data.user.role, 'planner');
    await req(planner.cookie, 'GET', '/api/users', undefined, 403);
    await req(planner.cookie, 'POST', '/api/equipment', { code: `${prefix}-DENY`, name: '禁止', type: 'T-CUT' }, 403);
    await req(manager.cookie, 'GET', '/api/orders', undefined, 403);

    // 2. Equipment CRUD (admin) + read-only query (planner)
    const eqTypeCut = `${prefix}-CUT`;
    const eqTypeAsm = `${prefix}-ASM`;
    await req(admin.cookie, 'POST', '/api/equipment', { code: `${prefix}-M01`, name: '切削机1', type: eqTypeCut, enabled: true }, 201);
    await req(admin.cookie, 'POST', '/api/equipment', { code: `${prefix}-M02`, name: '切削机2', type: eqTypeCut, enabled: true }, 201);
    await req(admin.cookie, 'POST', '/api/equipment', { code: `${prefix}-M03`, name: '装配台3', type: eqTypeAsm, enabled: true }, 201);
    const eqList = await req<{ items: unknown[]; equipmentTypes: string[] }>(planner.cookie, 'GET', `/api/equipment?keyword=${prefix}`);
    assert.equal(eqList.data.items.length, 3);
    assert.ok(eqList.data.equipmentTypes.includes(eqTypeCut));

    // 3. Orders & Operations (exact Table 6-6 deterministic test case)
    const orderA = (
      await req<OrderDTO>(
        planner.cookie,
        'POST',
        '/api/orders',
        {
          code: `${prefix}-A`,
          name: '订单A',
          due: '2030-01-01T11:30:00+08:00',
          operations: [
            { sequence: 1, name: 'A切削', type: eqTypeCut, hours: '2' },
            { sequence: 2, name: 'A装配', type: eqTypeAsm, hours: '1' },
          ],
        },
        201
      )
    ).data;

    const orderB = (
      await req<OrderDTO>(
        planner.cookie,
        'POST',
        '/api/orders',
        {
          code: `${prefix}-B`,
          name: '订单B',
          due: '2030-01-01T11:45:00+08:00', // will be 0.25h late (finishes 12:00)
          operations: [
            { sequence: 1, name: 'B切削', type: eqTypeCut, hours: '1' },
            { sequence: 2, name: 'B装配', type: eqTypeAsm, hours: '1' },
          ],
        },
        201
      )
    ).data;

    // Duplicate sequence rejected
    await req(
      planner.cookie,
      'POST',
      '/api/orders',
      {
        code: `${prefix}-BAD`,
        name: '重复序号',
        due: '2030-01-02T08:00:00+08:00',
        operations: [
          { sequence: 1, name: 'op1', type: eqTypeCut, hours: '1' },
          { sequence: 1, name: 'op2', type: eqTypeCut, hours: '1' },
        ],
      },
      400
    );

    // 4. Run schedule (EDD_EFT_V1) & verify deterministic Table 6-6 layout + lateness
    const cand = (
      await req<CandidateDTO>(planner.cookie, 'POST', '/api/scheduling/run', {
        orderIds: [orderB.id, orderA.id], // deliberately reversed order
        startAt: '2030-01-01T08:00:00+08:00',
      })
    ).data;
    validateTasks(cand.input, cand.tasks);
    assert.equal(cand.tasks.length, 4);
    assert.equal(cand.tasks[0].equipmentCode, `${prefix}-M01`); // A-1 tie-break M01
    assert.equal(cand.tasks[2].equipmentCode, `${prefix}-M02`); // B-1 earliest finish M02
    assert.equal(cand.lateness.length, 1);
    assert.equal(cand.lateness[0].orderCode, `${prefix}-B`);

    mark('step 5: save draft & idempotency');
    // 5. Name-only change should NOT fail save, and should return warning
    const renamed = await req<OrderDTO>(planner.cookie, 'PUT', `/api/orders/${orderA.id}`, {
      updatedAt: orderA.updatedAt, name: '订单A-改名',
      due: orderA.due,
      operations: orderA.operations,
    });
    const reqKey = crypto.randomUUID();
    await req(planner.cookie,'POST','/api/scheduling/run',{orderIds:[orderA.id],startAt:'2030-02-30T08:00+08:00'},400);
    const conflict = await req(planner.cookie, 'PUT', `/api/orders/${orderA.id}`, orderA, 409);
    assert.equal(conflict.code, 'ORDER_CHANGED');
    const pageTwo = await req<{items:OrderDTO[];total:number}>(planner.cookie,'GET','/api/orders?pageSize=1&page=2&keyword='+prefix);
    assert.equal(pageTwo.data.items.length,1);
    assert.equal(pageTwo.data.total,2);
    const saveRes = await req<DraftDTO>(
      planner.cookie,
      'POST',
      '/api/drafts',
      { candidateId: cand.candidateId, name: '测试草案V1', requestKey: reqKey },
      201
    );
    assert.ok(saveRes.warnings && saveRes.warnings.length > 0, 'Expected name-change warning');
    assert.equal(saveRes.data.tasks[0].orderName, '订单A', 'Snapshot must preserve calculation-time name');
    assert.equal(saveRes.data.lateness.length, 1, 'Saved draft detail must report lateness');

    // Idempotent retry returns exact same draft
    const retryRes = await req<DraftDTO>(
      planner.cookie,
      'POST',
      '/api/drafts',
      { candidateId: cand.candidateId, name: '测试草案V1', requestKey: reqKey },
      200
    );
    assert.equal(retryRes.data.id, saveRes.data.id);

    // Different digest with same requestKey -> 409
    await req(
      planner.cookie,
      'POST',
      '/api/drafts',
      { candidateId: cand.candidateId, name: '篡改名称', requestKey: reqKey },
      409
    );

    // Manager cannot view DRAFT
    await req(manager.cookie, 'GET', `/api/drafts/${saveRes.data.id}`, undefined, 404);

    mark('step 6: submit & review');
    // 6. Submit -> Pending -> Review REJECTED -> New Version in same group -> Review APPROVED
    const subRes = await req<DraftDTO>(planner.cookie, 'POST', `/api/drafts/${saveRes.data.id}/submit`);
    assert.equal(subRes.data.status, 'PENDING');
    assert.ok(subRes.warnings && subRes.warnings.length > 0, 'Submit should warn on name change');

    const pendingList = await req<{ items: Array<{ id: string }> }>(manager.cookie, 'GET', `/api/reviews/pending?name=测试草案`);
    assert.ok(pendingList.data.items.some((x) => x.id === saveRes.data.id));

    // Blank opinion rejected
    await req(manager.cookie, 'POST', `/api/drafts/${saveRes.data.id}/review`, { decision: 'REJECTED', opinion: '   ' }, 400);

    // Reject V1
    const rejRes = await req<DraftDTO>(manager.cookie, 'POST', `/api/drafts/${saveRes.data.id}/review`, {
      decision: 'REJECTED',
      opinion: '交期紧张，请调整后重编',
    });
    assert.equal(rejRes.data.status, 'REJECTED');
    assert.equal(rejRes.data.review?.decision, 'REJECTED');

    // Duplicate review -> 409
    await req(
      manager.cookie,
      'POST',
      `/api/drafts/${saveRes.data.id}/review`,
      { decision: 'APPROVED', opinion: '二次审核应拒绝' },
      409
    );

    mark('step 7: V2 & STALE_INPUT');
    // 7. Re-run & save V2 in same group, then test STALE_INPUT when operation hours change
    const cand2 = (
      await req<CandidateDTO>(planner.cookie, 'POST', '/api/scheduling/run', {
        orderIds: [orderA.id],
        startAt: '2030-01-01T08:00:00+08:00',
      })
    ).data;
    const v2 = (
      await req<DraftDTO>(
        planner.cookie,
        'POST',
        '/api/drafts',
        {
          candidateId: cand2.candidateId,
          name: '测试草案V2',
          requestKey: crypto.randomUUID(),
          groupId: saveRes.data.groupId,
        },
        201
      )
    ).data;
    assert.equal(v2.version, 2);

    // Mutate critical field (hours 2 -> 3) -> submit must fail with 409 STALE_INPUT
    await req(planner.cookie, 'PUT', `/api/orders/${orderA.id}`, {
      updatedAt: renamed.data.updatedAt, name: '订单A-改名',
      due: orderA.due,
      operations: orderA.operations.map((p, idx) => ({ ...p, hours: idx === 0 ? '3' : p.hours })),
    });
    const staleSubmit = await req(planner.cookie, 'POST', `/api/drafts/${v2.id}/submit`, undefined, 409);
    assert.equal(staleSubmit.code, 'STALE_INPUT');

    await req(planner.cookie,'POST','/api/drafts',{candidateId:cand2.candidateId,name:'过时草案',requestKey:crypto.randomUUID()},409);
    const fresh = (await req<CandidateDTO>(planner.cookie, 'POST', '/api/scheduling/run',
      {orderIds:[orderA.id],startAt:cand.input.start})).data;
    const approved = (await req<DraftDTO>(planner.cookie,'POST','/api/drafts',
      {candidateId:fresh.candidateId,name:'通过测试',requestKey:crypto.randomUUID()},201)).data;
    await req(planner.cookie,'POST','/api/drafts/'+approved.id+'/submit');
    const history = await req<{items:DraftDTO[];total:number}>(manager.cookie,'GET','/api/drafts?status=HISTORY&pageSize=1&name=测试草案');
    assert.equal(history.data.total,1);
    assert.equal(history.data.items[0].id,saveRes.data.id);
    const decision = await req<DraftDTO>(manager.cookie,'POST','/api/drafts/'+approved.id+'/review',
      {decision:'APPROVED',opinion:'核对通过'});
    assert.equal(decision.data.status,'APPROVED');
    assert.equal(decision.data.review?.decision,'APPROVED');
    const reviewPage = await req<{total:number}>(manager.cookie,'GET','/api/drafts?status=HISTORY&name=测试&pageSize=1');
    assert.equal(reviewPage.data.total,2);
    await pool.query("UPDATE course_candidates SET expires_at=now()-interval '1 minute' WHERE candidate_id=$1",[fresh.candidateId]);
    await req(planner.cookie,'POST','/api/drafts',{candidateId:fresh.candidateId,name:'过期草案',requestKey:crypto.randomUUID()},410);
    mark('Admin scheduling, delegated submission and review');
    await req(admin.cookie, 'GET', '/api/orders');
    await req(planner.cookie, 'GET', '/api/reviews/pending', undefined, 403);
    const adminInput = { orderIds: [orderA.id], startAt: cand.input.start };
    for (const owner of [planner, admin]) {
      const run = await req<CandidateDTO>(owner.cookie, 'POST', '/api/scheduling/run', adminInput);
      const draft = (await req<DraftDTO>(owner.cookie, 'POST', '/api/drafts', {
        candidateId: run.data.candidateId, name: prefix + '-admin-' + owner.id,
        requestKey: crypto.randomUUID(), groupId: saveRes.data.groupId,
      }, 201)).data;
      const path = '/api/drafts/' + draft.id;
      await req(admin.cookie, 'GET', path);
      if (owner === admin) await req(planner.cookie, 'POST', path + '/submit', undefined, 403);
      await req(admin.cookie, 'POST', path + '/submit');
      const queue = await req<{ items: DraftDTO[] }>(admin.cookie, 'GET', '/api/reviews/pending?name=' + prefix);
      assert.ok(queue.data.items.some(item => item.id === draft.id));
      const verdict = { decision: 'APPROVED', opinion: '同意执行' };
      await req(planner.cookie, 'POST', path + '/review', verdict, 403);
      const reviewed = await req<DraftDTO>(admin.cookie, 'POST', path + '/review', verdict);
      assert.equal(reviewed.data.review?.reviewerId, admin.id);
      assert.equal(reviewed.data.authorId, owner.id);
      const archive = await req<{ items: DraftDTO[] }>(admin.cookie, 'GET', '/api/drafts?status=HISTORY&name=' + prefix);
      assert.ok(archive.data.items.some(item => item.id === draft.id));
    }
    mark('step 8: immutability trigger & disable session');
    // 8. Verify immutability trigger rejects direct UPDATE/DELETE on saved history
    await assert.rejects(
      pool.query(`UPDATE course_tasks SET operation_name_snapshot = 'HACK' WHERE draft_id = $1`, [saveRes.data.id])
    );

    // 9. Disable planner -> immediate 401 on existing session
    await req(admin.cookie, 'PATCH', `/api/users/${planner.id}/enabled`, { enabled: false });
    await req(planner.cookie, 'GET', '/api/auth/me', undefined, 401);

    // Pure algorithm determinism sanity
    assert.deepEqual(computeSchedule(cand.input).tasks, cand.tasks);

    console.log(
      'PASS: Course workflow assertions passed'
    );
  } finally {
    // Clean up only TEST-prefixed records inside an authorized cleanup transaction
    await withTransaction(async (client) => {
      await client.query(`SET LOCAL app.allow_test_cleanup = 'on'`);
      if (createdUserIds.length) {
        await client.query(`DELETE FROM course_reviews WHERE draft_id IN (SELECT draft_id FROM course_drafts WHERE author_id = ANY($1::text[]))`, [createdUserIds]);
        await client.query(`DELETE FROM course_tasks WHERE draft_id IN (SELECT draft_id FROM course_drafts WHERE author_id = ANY($1::text[]))`, [createdUserIds]);
        await client.query(`DELETE FROM course_drafts WHERE author_id = ANY($1::text[])`, [createdUserIds]);
        await client.query(`DELETE FROM course_candidates WHERE owner_id = ANY($1::text[])`, [createdUserIds]);
      }
      await client.query(`DELETE FROM course_operations WHERE order_id IN (SELECT order_id FROM course_orders WHERE order_code LIKE $1)`, [`${prefix}%`]);
      await client.query(`DELETE FROM course_orders WHERE order_code LIKE $1`, [`${prefix}%`]);
      await client.query(`DELETE FROM course_equipment WHERE equipment_code LIKE $1`, [`${prefix}%`]);
      if (createdUserIds.length) {
        await client.query(`DELETE FROM course_sessions WHERE user_id = ANY($1::text[])`, [createdUserIds]);
        await client.query(`DELETE FROM course_users WHERE id = ANY($1::text[])`, [createdUserIds]);
      }
    });
    await pool.end();
  }
}

if (process.argv[1]?.endsWith("verify-course.ts")) verifyCourse().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
