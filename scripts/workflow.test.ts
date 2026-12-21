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

test('演示模式：会话隔离、刷新保留、退出复原及重复使用编号',async()=>{
  const {hash}=await import('bcryptjs');
  const base='http://localhost:3108';
  const password=crypto.randomUUID();
  await db.query("INSERT INTO course_users(id,username,name,role,enabled,password_hash) VALUES ('demo-test','demo-test','Demo','admin',true,$1)",[await hash(password,4)]);
  const call=(cookie:string,path:string,body?:object)=>localFetch(base+'/api/'+path,{
    method:body?'POST':'GET', headers:{cookie,origin:base,'content-type':'application/json'},
    body:body?JSON.stringify(body):undefined
  });
  async function login(){
    const res=await call('','auth/login',{username:'demo-test',password,demo:true});
    assert.equal(res.status,200,await res.text());
    const cookie=res.headers.get('set-cookie')!.split(';')[0];
    assert.ok(cookie.includes('=demo.'));
    return cookie;
  }
  const device={code:'DEMO-01',name:'测试',type:'DEMO',enabled:true};
  const count=async(cookie:string)=>(await (await call(cookie,'equipment?keyword=DEMO-01')).json()).data.total;
  async function checkSeed(cookie:string) {
    const read=async(path:string)=>(await (await call(cookie,path)).json()).data;
    const eq=await read('equipment');
    assert.deepEqual(eq.stats,{total:15,enabled:12,disabled:3});
    assert.equal(eq.equipmentTypes.length,6);
    const list=await read('orders?pageSize=20');
    assert.equal(list.total,16);
    const history=await read('drafts?status=HISTORY');
    assert.equal(history.total,2);
    const pending=await read('reviews/pending');
    assert.equal(pending.total,1);
    const {toShanghaiInputValue}=await import('../lib/selection');
    const date=toShanghaiInputValue((await read('orders/CD-101')).due).slice(0,10);
    for(const [hour,late] of [['08',2],['06',0]] as const){
      const res=await call(cookie,'scheduling/run',{orderIds:['CD-101','CD-102','CD-103','CD-104'],startAt:date+'T'+hour+':00:00+08:00'});
      const {data}=await res.json();
      assert.equal(data.tasks.length,12);
      assert.deepEqual(data.lateness.map((x:{lateHours:number})=>x.lateHours),late?[late]:[]);
    }
    for(const item of history.items){
      const detail=await read('drafts/'+item.id);
      assert.equal(detail.tasks.length,6);
      assert.equal(detail.review.decision,item.status);
    }
    return pending.items[0].id;
  }
  const a=await login();
  const pendingId=await checkSeed(a);
  const { resourceSummary }=await import('../lib/resource-summary');
  const { toShanghaiInputValue }=await import('../lib/selection');
  const orderIds=['FL-501','FL-502','FL-503','FL-504'];
  const due=(await (await call(a,'orders/FL-501')).json()).data.due;
  const startAt=toShanghaiInputValue(due).slice(0,10)+'T08:00:00+08:00';
  let candidateId="";
  const qualityStats=(result: Parameters<typeof resourceSummary>[0])=>{
    const summary=resourceSummary(result);
    const group=summary.groups.find(g=>g.type==='quality')!;
    return {backup:group.codes.includes('Q02'),stations:group.codes.join('、'),wait:group.wait,
      late:summary.late,hours:summary.hours,end:toShanghaiInputValue(new Date(summary.end).toISOString()).slice(11,16)};
  };
  const run=async(cookie:string)=>{
    const result=await (await call(cookie,'scheduling/run',{orderIds,startAt})).json();
    assert.equal(result.data.tasks.length,12);
    candidateId=result.data.candidateId;
    return qualityStats(result.data);
  };
  const first=await run(a);
  assert.deepEqual(first,{backup:false,stations:'Q01',wait:10,late:3,hours:8,end:'20:00'});
  const save=async(groupId?:string)=>{
    const r=await call(a,'drafts',{name:'法兰质检排程',groupId,candidateId,requestKey:crypto.randomUUID()});
    const payload=await r.json();
    assert.equal(r.status,201,JSON.stringify(payload.message));
    return payload.data;
  };
  const enable=(rejectedId?:string)=>localFetch(base+'/api/equipment/Q02',{method:'PUT',
    headers:{cookie:a,origin:base,'content-type':'application/json'},
    body:JSON.stringify({name:'备用质检工位',type:'quality',enabled:true,rejectedId})});
  assert.equal((await enable()).status,409);
  const v1=await save();
  assert.equal(v1.version,1);
  const p1='drafts/'+v1.id;
  assert.equal((await call(a,p1+'/submit',{})).status,200);
  assert.equal((await enable(v1.id)).status,409);
  assert.equal((await call(a,p1+'/review',{decision:'REJECTED',opinion:'请启用备用工位'})).status,200);
  assert.equal((await enable(pendingId)).status,409);
  const { rerunWithBackup } = await import('../lib/backup-revision');
  const rejected = (await (await call(a,p1)).json()).data;
  const steps: string[] = [];
  const rerun = await rerunWithBackup(rejected, ['Q02'], async (url, init) => {
    steps.push(url);
    const response = await localFetch(base+url, {...init, headers:{cookie:a,origin:base,'content-type':'application/json'}});
    assert.equal(response.status,200);
    return response.json();
  });
  assert.deepEqual(steps, ['/api/scheduling/run']);
  candidateId = rerun.candidateId;
  assert.equal(rerun.tasks.length,12);
  const second=qualityStats(rerun);
  assert.equal(rerun.input.start,rejected.input.start);
  assert.deepEqual(second,{backup:true,stations:'Q01、Q02',wait:2,late:0,hours:0,end:'16:00'});
  const v2=await save(v1.groupId);
  assert.equal(v2.version,2);
  assert.equal(v2.groupId,v1.groupId);
  const p2='drafts/'+v2.id;
  assert.equal((await call(a,p2+'/submit',{})).status,200);
  assert.equal((await (await call(a,p1)).json()).data.comparison,undefined);
  assert.equal((await call(a,p2+'/review',{decision:'APPROVED',opinion:'同意执行'})).status,200);
  for(const path of [p1,p2]){
    const saved=(await (await call(a,path)).json()).data.comparison;
    assert.equal(saved.length,2);
    for(const [i,row] of saved.entries()){
      const expected=[first,second][i];
      assert.equal(row.version,i+1);
      assert.equal(row.status,i?'APPROVED':'REJECTED');
      const quality=row.groups.find((g:{type:string})=>g.type==='quality');
      assert.equal(quality.codes.join('、'),expected.stations);
      assert.equal(quality.wait,expected.wait);
      assert.ok(row.totalWait>=quality.wait);
      assert.equal(row.late,expected.late);
      assert.equal(row.hours,expected.hours);
      assert.equal(toShanghaiInputValue(new Date(row.end).toISOString()).slice(11,16),expected.end);
    }
  }
  console.log('质检对照 08:00', [first,second].map(r=>[r.stations,r.wait,r.late,r.hours,r.end]));
  const mixed=['JM-201','JM-202','JM-203','XT-301','XT-302','XT-303'];
  const original=(await (await call(a,'scheduling/run',{orderIds:mixed,startAt})).json()).data;
  candidateId=original.candidateId;
  const before=await save();
  const mixedPath='drafts/'+before.id;
  const adjust=(equipmentIds:string[],start=startAt)=>call(a,'scheduling/run',{
    rejectedId:before.id,equipmentIds,orderIds:mixed,startAt:start});
  assert.equal((await adjust(['G02'])).status,409);
  assert.equal((await call(a,mixedPath+'/submit',{})).status,200);
  assert.equal((await call(a,mixedPath+'/review',{decision:'REJECTED',opinion:'调整设备资源'})).status,200);
  const available=async()=>(await (await call(a,mixedPath+'?resources=1')).json()).data.options;
  assert.deepEqual((await available()).map((e:{code:string})=>e.code),['F03','G02']);
  assert.equal((await adjust(['G02','A01'])).status,409);
  assert.equal((await adjust(['G02','G02'])).status,400);
  assert.equal((await adjust(['F03','G02'],startAt.replace('T08','T09'))).status,409);
  assert.ok((await available()).every((e:{enabled:boolean})=>!e.enabled));
  const updated=await adjust(['G02','F03']);
  const response=await updated.json();
  assert.equal(updated.status,200,JSON.stringify(response.message));
  candidateId=response.data.candidateId;
  const after=await save(before.groupId);
  const afterPath='drafts/'+after.id;
  assert.equal((await call(a,afterPath+'/submit',{})).status,200);
  assert.equal((await call(a,afterPath+'/review',{decision:'APPROVED',opinion:'已核对设备'})).status,200);
  const pair=(await (await call(a,mixedPath)).json()).data.comparison;
  assert.equal(pair[1].equipment.length,pair[0].equipment.length+2);
  assert.equal(pair[1].start,pair[0].start);
  for(const type of ['grinder','five_axis']){
    const waits=pair.map((row:ReturnType<typeof resourceSummary>)=>row.groups.find(g=>g.type===type)!.wait);
    console.log(type,waits);
    assert.ok(waits[1]<waits[0]);
  }
  assert.equal((await adjust(['F03'])).status,409);
  const decision=await call(a,'drafts/'+pendingId+'/review',{decision:'APPROVED',opinion:'已核对'});
  assert.equal(decision.status,409);
  assert.equal((await decision.json()).code,'STALE_INPUT');
  assert.equal((await call(a,'equipment',device)).status,201);
  assert.equal(await count(a),1);
  const order=await (await call(a,'orders',{code:'DEMO-A',name:'轴',due:'2030-01-02T16:00+08:00',
    operations:[{sequence:1,name:'粗车',type:'DEMO',hours:'1'}]})).json();
  const candidate=await (await call(a,'scheduling/run',{orderIds:[order.data.id],startAt:'2030-01-02T08:00+08:00'})).json();
  const draft=await (await call(a,'drafts',{name:'DEMO-A',candidateId:candidate.data.candidateId,requestKey:crypto.randomUUID()})).json();
  const path='drafts/'+draft.data.id;
  assert.equal((await call(a,path+'/submit',{})).status,200);
  assert.equal((await call(a,path+'/review',{decision:'APPROVED',opinion:'通过'})).status,200);
  assert.equal((await (await call(a,path)).json()).data.status,'APPROVED');
  const beforeStats=(await (await call(a,'equipment')).json()).data.stats;
  for (const [code,type,enabled] of [['FIVE-1','five_axis',true],['FIVE-2','five_axis',false],['NEW-1','激光切割机',false]]) {
    assert.equal((await call(a,'equipment',{code,type,enabled,name:'设备'})).status,201);
  }
  const globalStats={total:beforeStats.total+3,enabled:beforeStats.enabled+1,disabled:beforeStats.disabled+2};
  for (const query of ['keyword=五轴&pageSize=1&page=2','enabled=false','type=five_axis','keyword=未命中']) {
    const page=(await (await call(a,'equipment?'+query)).json()).data;
    assert.deepEqual(page.stats,globalStats);
    if(query.startsWith('keyword=五轴')){
      assert.equal(page.total,5);
      assert.equal(page.items.length,1);
      assert.equal(page.items[0].type,'five_axis');
    }
  }
  const b=await login();
  assert.equal((await call(b,path)).status,404);
  assert.equal(await count(b),0);
  assert.equal((await call(a,'auth/logout',{})).status,204);
  assert.equal((await call(a,'equipment')).status,401);
  assert.equal((await call(b,'equipment',device)).status,201);
  assert.equal((await call(b,'auth/logout',{})).status,204);
  const c=await login();
  const restoredId=await checkSeed(c);
  const restored=await call(c,'drafts/'+restoredId+'/review',{decision:'APPROVED',opinion:'已核对'});
  assert.equal(restored.status,200,await restored.text());
  assert.equal((await run(c)).backup,false);
  assert.equal(await count(c),0);
  assert.equal((await call(c,'auth/logout',{})).status,204);
  assert.equal((await db.query("SELECT 1 FROM pg_namespace WHERE nspname LIKE 'demo_%'")).rows.length,0);
  assert.equal((await db.query("SELECT 1 FROM public.course_equipment WHERE equipment_code='DEMO-01'")).rows.length,0);
});
