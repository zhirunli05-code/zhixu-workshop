import {test} from 'node:test';
import assert from 'node:assert/strict';
import {computeSchedule, validateTasks, parseIsoTimestamp, compareInputChanges, durationHoursToMillis,
  type SchedulingInput} from '../lib/scheduling';
import {copySelection, matchesSelection, collectOrders, shanghaiInputToIso} from '../lib/selection';

function fixture():SchedulingInput {
  return {
    schemaVersion:1,ruleId:'EDD_EFT_V1',timezone:'Asia/Shanghai',
    start:'2030-01-01T16:00:12.345Z',orderIds:['B','A'],
    orders:['B','A'].map(id=>({id,code:id,name:id,due:'2030-01-02T00:00:00Z',
      operations:[1,2].map(sequence=>({id:id+sequence,sequence,type:'CUT',name:'切削',hours:'1'}))})),
    equipment:['M2','M1'].map(id=>({id,code:id,name:id,type:'CUT',enabled:true})),
  };
}

test('时间校验拒绝不存在的日期、漏填时区和越界时间，接受闰日',()=>{
  for (const raw of ['2026-02-30T08:00:00+08:00','2026-02-29T00:00Z','2026-01-01T08:00','2030-01-01T24:00Z']) {
    assert.throws(()=>parseIsoTimestamp(raw));
  }
  assert.equal(parseIsoTimestamp('2028-02-29T08:00+08:00'),Date.UTC(2028,1,29));
});
test('工时精度为万分之一小时，拒绝零、负数及超精度',()=>{
  assert.equal(durationHoursToMillis('0.0001'),360);
  for(const value of ['0','-1','1.00001']) assert.throws(()=>durationHoursToMillis(value));
});
test('相同交期按编号排序，设备并列时按编号选择，调换输入不改变结果',()=>{
  const x=fixture();
  const result=computeSchedule(x);
  assert.deepEqual(result.tasks.map(t=>t.operationId+t.equipmentId),['A1M1','A2M1','B1M2','B2M2']);
  x.orders.reverse(); x.equipment.reverse();
  assert.deepEqual(computeSchedule(x),result);
});
test('交期优先，按订单末道工序计算晚交',()=>{
  const x=fixture();
  x.orders[0].due=x.start;
  const result=computeSchedule(x);
  assert.equal(result.tasks[0].orderCode,'B');
  assert.deepEqual(result.lateness.map(w=>w.lateHours),[2]);
});
test('拒绝重复工序序号、缺设备和空工序订单',()=>{
  const x=fixture();
  x.orders[0].operations[0].sequence=2;
  assert.throws(()=>computeSchedule(x),/序号/);
  assert.throws(()=>computeSchedule({...fixture(),equipment:[]}),/设备/);
  x.orders[0].operations=[];
  assert.throws(()=>computeSchedule(x),/有效工序/);
});
test('任务须逐一覆盖工序，设备不能重叠，任务起止与快照时长一致',()=>{
  const x=fixture();
  const {tasks}=computeSchedule(x);
  assert.throws(()=>validateTasks(x,tasks.slice(1)),/覆盖/);
  assert.throws(()=>validateTasks(x,[tasks[0],...tasks.slice(0,3)]),/重复/);
  assert.throws(()=>validateTasks(x,tasks.map(t=>({...t,equipmentId:'M1'}))),/重叠/);
  assert.throws(()=>validateTasks(x,tasks.map(t=>({...t,hours:'3'}))),/时长/);
  assert.throws(()=>validateTasks(x,tasks.map(t=>({...t,endAt:x.start}))),/时长/);
  assert.throws(()=>validateTasks(x,tasks.map((t,i)=>i===1?{...t,start:tasks[0].start,end:tasks[0].end,startAt:tasks[0].startAt,endAt:tasks[0].endAt}:t)),/先后/);
});
test('只改名称保留快照，改工时、交期、设备可用性须重算',()=>{
  const x=fixture(), y=fixture();
  y.orders[0].name='新订单名';
  assert.equal(compareInputChanges(x,y).nameWarnings.length,1);
  assert.equal(compareInputChanges(x,y).stale,false);
  y.orders[0].operations[0].hours='3';
  assert.equal(compareInputChanges(x,y).stale,true);
  const z=fixture(); z.equipment[0].enabled=false;
  assert.equal(compareInputChanges(x,z).stale,true);
  const w=fixture(); w.orders[0].due=x.start;
  assert.equal(compareInputChanges(x,w).stale,true);
});
test('复制全部订单和上海时间，保留跨日、秒及毫秒精度，拦截不匹配的候选',()=>{
  const x=fixture();
  const {ids,localStart}=copySelection(x);
  assert.deepEqual(ids,['B','A']);
  assert.equal(localStart,'2030-01-02T00:00:12.345');
  assert.equal(Date.parse(shanghaiInputToIso(localStart)),Date.parse(x.start));
  assert.ok(matchesSelection(x,['A','B'],localStart));
  assert.ok(!matchesSelection(x,['A'],localStart));
  assert.ok(!matchesSelection(x,ids,'2030-01-02T00:01'));
});
test('排程选择可跨 100 条分页取全订单，重复页须提示重新加载',async()=>{
  const rows=Array.from({length:201},(_,i)=>({...fixture().orders[0],id:String(i)}));
  const all=await collectOrders(async page=>({items:rows.slice((page-1)*100,page*100),total:rows.length}));
  assert.deepEqual(all,rows);
  await assert.rejects(collectOrders(async()=>({items:rows.slice(0,100),total:201})),/重新加载/);
});

test('设备类型中文显示与原代码双向匹配', async()=>{
  const { typeName, typeCode } = await import('../lib/equipment-types');
  const types=['lathe','mill','five_axis','assembly','quality','grinder','CUT','激光切割机'];
  const labels=['数控车床','铣床','五轴加工中心','装配工位','质检工位','磨床','切削设备','激光切割机'];
  assert.deepEqual(types.map(typeName),labels);
  assert.deepEqual(labels.map(label=>typeCode(label,types)),types);
});
