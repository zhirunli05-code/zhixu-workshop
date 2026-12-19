import { PGlite } from '@electric-sql/pglite';
import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { runSchemaMigration, loadDraftDetail, getPool } from '../lib/db';
import { verifyCourse } from './verify-course';
import { verifyLock } from './verify-login-lock';
import { computeSchedule, type SchedulingInput } from '../lib/scheduling';

// Use the real SQL, route handlers and bcrypt. Only the connection and Next request context are local.
const db = new PGlite();
const localRequire = createRequire(process.cwd()+'/scripts/workflow.test.ts');
let token = '';
before(async()=>{
  delete process.env.DATABASE_URL;
  const query = async (sql:string,args?:unknown[])=>{
    const result=await db.query(sql,args);
    return {...result,rowCount:result.affectedRows};
  };
  const client={query,release(){}};
  Object.assign(globalThis,{__zhixuCoursePool:{query,connect:async()=>client,end:async()=>{}}});
  mock.method(localRequire('next/headers'),'cookies',async()=>({get:()=>({value:token})}));
});
after(async()=>{mock.restoreAll();await db.close();});

const localFetch:typeof fetch = async (url,init)=>{
  const req=new Request(String(url),init);
  token=req.headers.get('cookie')?.split('=')[1]??'';
  const parts=new URL(req.url).pathname.split('/');
  const id=parts[3];
  if (id && ['orders','drafts','users','equipment'].includes(parts[2])) parts[3]='[id]';
  const route=localRequire('../app'+parts.join('/')+'/route.ts');
  return route[req.method](req,{params:Promise.resolve({id})});
};

test('旧版异常数据中止迁移，原表和历史均保留',async()=>{
  await db.exec(`
    CREATE TABLE course_users(id text primary key,username text unique,name text,role text,enabled boolean,password_hash text);
    INSERT INTO course_users VALUES ('p','planner','P','planner',true,'x'),('r','reviewer','R','production_manager',true,'x');
    CREATE TABLE course_orders(id text primary key,payload jsonb);
    CREATE TABLE course_operations(id text primary key,payload jsonb);
    CREATE TABLE course_guard(id int);
    CREATE TABLE course_equipment(id text primary key,payload jsonb);
    CREATE TABLE course_candidates(id text primary key,payload jsonb);
    CREATE TABLE course_drafts(id text primary key,payload jsonb);
    CREATE TABLE course_reviews(id text primary key,payload jsonb);
    CREATE TABLE course_tasks(id text primary key,draft_id text,operation_id text,equipment_id text);
    INSERT INTO course_orders VALUES ('o','{}');
    INSERT INTO course_drafts VALUES ('d','{}');
  `);
  await assert.rejects(runSchemaMigration());
  assert.equal((await db.query('SELECT payload FROM course_drafts')).rows.length,1);
  assert.equal((await db.query("SELECT 1 FROM pg_namespace WHERE nspname='course_legacy_v1'")).rows.length,0);
});
test('升级保留审核记录、任务、已移除工序、候选及原表，重复执行安全',async()=>{
  const start='2030-01-01T00:00:00.000Z';
  const input:SchedulingInput={schemaVersion:1,ruleId:'EDD_EFT_V1',timezone:'Asia/Shanghai',start,orderIds:['o'],
    equipment:[{id:'e',code:'E',name:'机床',enabled:true,type:'M'}],
    orders:[{id:'o',code:'O',name:'轴',due:start,operations:[{id:'a',name:'车削',sequence:1,type:'M',hours:'2'}]}]};
  const {tasks}=computeSchedule(input);
  const review={id:'r1',reviewer:'r',time:start,decision:'APPROVED',opinion:'通过'};
  const draft={input,tasks,id:'d',group:'g',version:1,name:'旧版',author:'p',requestKey:'k',candidateId:'c',
    status:'APPROVED',created:start,submitted:start,review};
  await db.query("UPDATE course_orders SET payload=$1",[JSON.stringify({...input.orders[0],operations:[]})]);
  await db.query("UPDATE course_drafts SET payload=$1",[JSON.stringify(draft)]);
  await db.query("INSERT INTO course_equipment VALUES ('e',$1)",[JSON.stringify(input.equipment[0])]);
  await db.query("INSERT INTO course_reviews VALUES ('r1',$1)",[JSON.stringify(review)]);
  await db.query("INSERT INTO course_candidates VALUES ('c',$1)",[JSON.stringify({id:'c',owner:'p',expires:Date.now()+30000,input,tasks})]);
  await db.exec("INSERT INTO course_tasks VALUES ('t','d','a','e')");
  await runSchemaMigration();
  await runSchemaMigration();
  const detail=await loadDraftDetail(await getPool().connect(),'d');
  assert.equal(detail?.review?.decision,'APPROVED');
  assert.equal(detail?.tasks[0].taskId,'t');
  assert.equal((await db.query('SELECT * FROM course_legacy_v1.course_drafts')).rows.length,1);
  assert.equal((await db.query('SELECT * FROM course_candidates')).rows.length,1);
  assert.equal((await db.query('SELECT * FROM course_operations WHERE is_active')).rows.length,0);
});
test('连续登录失败锁定及到期恢复',async()=>verifyLock());
test('三角色、订单并发版本、分页、排程、保存、审核、历史、停用会话',async()=>verifyCourse(localFetch));
