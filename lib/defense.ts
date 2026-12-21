import type { PoolClient } from '@neondatabase/serverless';
import { buildCriticalInput, computeSchedule, normalizeDurationHours, type SchedulingInput } from './scheduling';
import { typeName } from './equipment-types';

const machines: [string,string,number][] = [
  ['L','lathe',3], ['M','mill',3], ['F','five_axis',3],
  ['G','grinder',2], ['A','assembly',2], ['Q','quality',2],
];
const shaft = [['lathe','外圆车削',4],['mill','键槽铣削',6],['quality','尺寸检验',2]] as const;
type Route = ReadonlyArray<readonly [string,string,number]>;
const precision: Route = [['lathe','精车',3],['grinder','外圆磨削',3],['quality','精度检验',1]];
const housing: Route = [['mill','基准面铣削',2],['five_axis','多面精加工',4],['quality','形位检验',1]];
const unit: Route = [['five_axis','孔系加工',3],['assembly','部件装配',3],['quality','装配检验',1]];
const flange: Route = [['lathe','端面车削',2],['mill','孔位铣削',2],['quality','尺寸检验',2]];
const jobs: [string,string,number,number,Route][] = [
  ['CD-101','减速机输入轴（急件）',1,18,shaft],
  ['CD-102','减速机输出轴',2,12,shaft],
  ['CD-103','输送机传动轴',2,16,shaft],
  ['CD-104','联轴器中间轴',3,10,shaft],
  ['JM-201','主轴定位套',1,16,precision],
  ['JM-202','精密导向轴',2,16,precision],
  ['XT-301','齿轮箱壳体',3,16,housing],
  ['XT-302','伺服电机端盖',4,12,housing],
  ['ZP-401','液压阀组',4,16,unit],
  ['ZP-402','回转支承组件',5,12,unit],
  ['JM-203','滚轮销轴',5,16,precision],
  ['XT-303','变速箱支座',6,16,housing],
  ['FL-501','泵端连接法兰',1,14,flange],
  ['FL-502','电机安装法兰',1,14,flange],
  ['FL-503','轴承座法兰',1,16,flange],
  ['FL-504','减速机输出法兰',1,16,flange],
];

export async function seedDefense(client: PoolClient, schema: string, now = Date.now()) {
  if (!/^demo_[a-f0-9]{48}$/.test(schema)) throw new Error('需要独立演示库');
  const hour = 3600000;
  const day = 24 * hour;
  const midnight = Math.floor((now + 8*hour)/day)*day - 8*hour;
  const time = (days:number,h:number) => new Date(midnight + days*day + h*hour).toISOString();
  const equipment = machines.flatMap(([prefix,type,count])=>Array.from({length:count},(_,i)=>{
    const code = prefix + '0' + (i+1);
    return {id:code,code,name:code==='Q02'?'备用质检工位':typeName(type)+(i+1)+'号',type,enabled:!['F03','G02','Q02'].includes(code)};
  }));
  const orders = jobs.map(([code,name,days,h,route])=>({
    id:code,code,name,due:time(days,h),
    operations:route.map(([type,label,duration],i)=>({
      id:code+'-'+(i+1),orderId:code,sequence:i+1,name:label,type,
      hours:normalizeDurationHours(String(duration)),isActive:true,
    })),
  }));
  const precisionGroup=crypto.randomUUID();
  const drafts=[], tasks=[], reviews=[];
  for (const [index,status] of ['REJECTED','APPROVED','PENDING'].entries()) {
    const pending = status==='PENDING';
    const selected = pending ? orders.slice(6,8) : orders.slice(4,6);
    const input:SchedulingInput={
      schemaVersion:1,ruleId:'EDD_EFT_V1',timezone:'Asia/Shanghai',
      start:time(pending?3:1,[14,6,8][index]),orders:selected,orderIds:selected.map(o=>o.id),
      equipment:equipment.filter(e=>e.enabled && selected.some(o=>o.operations.some(p=>p.type===e.type)))
        .sort((a,b)=>a.code.localeCompare(b.code)),
    };
    const draft_id='plan-'+index;
    const at=(minutes:number)=>new Date(now-(180-index*60-minutes)*60000).toISOString();
    drafts.push({draft_id,group_id:pending?crypto.randomUUID():precisionGroup,version_no:pending?1:index+1,
      draft_name:pending?'箱体加工排程':'精密轴套排程',author_id:'sample-planner',status,
      start_at:input.start,input_snapshot:input,critical_input:buildCriticalInput(input),
      save_request_key:draft_id,save_request_digest:draft_id,created_at:at(0),submitted_at:at(5)});
    for(const t of computeSchedule(input).tasks) tasks.push({
      task_id:draft_id+'-'+t.operationId,draft_id,operation_id:t.operationId,equipment_id:t.equipmentId,
      start_at:new Date(t.start).toISOString(),end_at:new Date(t.end).toISOString(),order_id_snapshot:t.orderId,order_code_snapshot:t.orderCode,
      order_name_snapshot:t.orderName,operation_name_snapshot:t.operationName,equipment_name_snapshot:t.equipmentName,
    });
    if(!pending) reviews.push({review_id:'review-'+index,draft_id,reviewer_id:'sample-manager',
      decision:status,reviewed_at:at(15),opinion:index===0?'定位套预计晚交五小时，请提前至早班加工。':'已核对磨床和质检工位，定位套可按期完成，同意执行。'});
  }

  // Batch all rows in one statement; only the newly created session schema is writable here.
  const rows = {
    equipment:equipment.map(e=>({equipment_id:e.id,equipment_code:e.code,equipment_name:e.name,equipment_type:e.type,enabled:e.enabled})),
    orders:orders.map(o=>({order_id:o.id,order_code:o.code,order_name:o.name,due_at:o.due,updated_at:new Date(now-4*hour).toISOString()})),
    operations:orders.flatMap(o=>o.operations.map(p=>({operation_id:p.id,order_id:o.id,operation_name:p.name,
      sequence_no:p.sequence,equipment_type:p.type,duration_hours:p.hours,is_active:true}))),
    drafts,tasks,reviews,
  };
  const inserts=Object.entries(rows).map(([table,items])=>{
    const columns=Object.keys(items[0]).join(',');
    const target=schema+'.course_'+table;
    return 'seed_'+table+' AS (INSERT INTO '+target+' ('+columns+') SELECT '+columns+
      " FROM jsonb_populate_recordset(NULL::"+target+", $1::jsonb->'"+table+"'))";
  });
  await client.query('WITH '+inserts.join(',')+' SELECT 1',[JSON.stringify(rows)]);
}
