import type { PoolClient } from '@neondatabase/serverless';
import {
  buildCriticalInput, normalizeDurationHours, validateInput, validateTasks, evaluateLateness,
  type SchedulingInput, type TaskDTO, type CandidateDTO, type DraftStatus, type ReviewDecision,
} from './scheduling';

type OldResult = {
  input: SchedulingInput;
  tasks: TaskDTO[];
};
type OldDraft = OldResult & {
  id:string; group:string; version:number; name:string; author:string; status:DraftStatus;
  requestKey:string; candidateId:string; created:string; submitted?:string;
  review?: {id:string; reviewer:string; decision:ReviewDecision; opinion:string; time:string};
};

export async function archiveLegacy(client: PoolClient) {
  // All identifiers come from this fixed list. Existing archives must never be overwritten.
  await client.query('CREATE SCHEMA course_legacy_v1');
  for (const table of ['guard','orders','operations','equipment','drafts','tasks','reviews','candidates']) {
    await client.query(`ALTER TABLE public.course_${table} SET SCHEMA course_legacy_v1`);
  }
  const fn = await client.query("SELECT to_regprocedure('public.course_commit(jsonb,integer)') AS id");
  if (fn.rows[0].id) {
    await client.query('ALTER FUNCTION public.course_commit(jsonb,integer) SET SCHEMA course_legacy_v1');
    await client.query('ALTER FUNCTION course_legacy_v1.course_commit(jsonb,integer) SET search_path TO course_legacy_v1,pg_catalog');
  }
}

function convert(result:OldResult) {
  const orders = result.input.orders.map(o=>({...o,operations:o.operations.map(p=>({
    ...p,orderId:o.id,isActive:true,hours:normalizeDurationHours(p.hours)
  }))}));
  const input:SchedulingInput = {
    ...result.input, schemaVersion:1, ruleId:'EDD_EFT_V1', timezone:'Asia/Shanghai',
    orders, orderIds:orders.map(o=>o.id)
  };
  const tasks = result.tasks.map(t=>({
    ...t, hours:normalizeDurationHours(t.hours),
    equipmentCode:input.equipment.find(e=>e.id===t.equipmentId)!.code,
    startAt:new Date(t.start).toISOString(),endAt:new Date(t.end).toISOString()
  }));
  validateInput(input);
  validateTasks(input,tasks);
  return {input,tasks};
}

export async function restoreLegacy(client:PoolClient, digest:(c:string,n:string,g?:string)=>string) {
  const equipment = await client.query('SELECT payload FROM course_legacy_v1.course_equipment');
  for (const {payload:e} of equipment.rows) {
    await client.query('INSERT INTO course_equipment(equipment_id,equipment_code,equipment_name,equipment_type,enabled) VALUES ($1,$2,$3,$4,$5)',
      [e.id,e.code,e.name,e.type,e.enabled]);
  }
  const orders = await client.query('SELECT payload FROM course_legacy_v1.course_orders');
  for (const {payload:o} of orders.rows) {
    await client.query('INSERT INTO course_orders(order_id,order_code,order_name,due_at) VALUES ($1,$2,$3,$4)',
      [o.id,o.code,o.name,o.due]);
    for (const p of o.operations) {
      await client.query('INSERT INTO course_operations(operation_id,order_id,operation_name,sequence_no,equipment_type,duration_hours) VALUES ($1,$2,$3,$4,$5,$6)',
        [p.id,o.id,p.name,p.sequence,p.type,normalizeDurationHours(p.hours)]);
    }
  }
  const drafts = await client.query('SELECT payload FROM course_legacy_v1.course_drafts');
  for (const row of drafts.rows) {
    const d:OldDraft = row.payload;
    const {input,tasks} = convert(d);
    await client.query(`INSERT INTO course_drafts(draft_id,group_id,version_no,draft_name,author_id,status,start_at,
      input_snapshot,critical_input,save_request_key,save_request_digest,created_at,submitted_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [d.id,d.group,d.version,d.name,d.author,d.status,input.start,JSON.stringify(input),
       JSON.stringify(buildCriticalInput(input)),d.requestKey,digest(d.candidateId,d.name,d.version>1?d.group:undefined),d.created,d.submitted??null]);
    for (const o of input.orders) for (const p of o.operations) {
      await client.query(`INSERT INTO course_operations(operation_id,order_id,operation_name,sequence_no,equipment_type,duration_hours,is_active)
        VALUES ($1,$2,$3,$4,$5,$6,false) ON CONFLICT(operation_id) DO NOTHING`,[p.id,o.id,p.name,p.sequence,p.type,p.hours]);
    }
    for (const t of tasks) {
      await client.query(`INSERT INTO course_tasks(task_id,draft_id,operation_id,equipment_id,start_at,end_at,
        order_id_snapshot,order_code_snapshot,order_name_snapshot,operation_name_snapshot,equipment_name_snapshot)
        SELECT id,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10 FROM course_legacy_v1.course_tasks
        WHERE draft_id=$1 AND operation_id=$2 AND equipment_id=$3`,
        [d.id,t.operationId,t.equipmentId,t.startAt,t.endAt,t.orderId,t.orderCode,t.orderName,t.operationName,t.equipmentName]);
    }
    const r=d.review;
    if (r) await client.query(`INSERT INTO course_reviews(review_id,draft_id,reviewer_id,decision,opinion,reviewed_at)
      VALUES ($1,$2,$3,$4,$5,$6)`,[r.id,d.id,r.reviewer,r.decision,r.opinion,r.time]);
  }
  const candidates = await client.query('SELECT payload FROM course_legacy_v1.course_candidates');
  for (const {payload:c} of candidates.rows) {
    const {input,tasks}=convert(c);
    const expiresAt=new Date(c.expires).toISOString();
    const createdAt=new Date(c.expires-1800000).toISOString();
    const payload:CandidateDTO={candidateId:c.id,ownerId:c.owner,createdAt,expiresAt,input,tasks,
      warnings:c.warnings??[],lateness:evaluateLateness(input,tasks)};
    await client.query('INSERT INTO course_candidates(candidate_id,owner_id,payload_json,created_at,expires_at) VALUES ($1,$2,$3,$4,$5)',
      [c.id,c.owner,JSON.stringify(payload),createdAt,expiresAt]);
  }
  for (const [table,id] of Object.entries({orders:'order',equipment:'equipment',tasks:'task',reviews:'review',drafts:'draft',candidates:'candidate'})) {
    const diff = await client.query(`SELECT 1 FROM course_legacy_v1.course_${table} old
      FULL JOIN public.course_${table} cur ON old.id=cur.${id}_id
      WHERE old.id IS NULL OR cur.${id}_id IS NULL LIMIT 1`);
    if (diff.rows.length) throw new Error('迁移标识不一致：'+table);
  }
}
