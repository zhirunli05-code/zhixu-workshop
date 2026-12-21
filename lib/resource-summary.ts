import type { CandidateDTO, DraftDTO } from './scheduling';

export function resourceSummary({input,tasks,lateness}: Pick<CandidateDTO,'input'|'tasks'|'lateness'>) {
  const byOperation = new Map(tasks.map(t=>[t.operationId,t]));
  const waits = new Map<string,number>();
  for (const order of input.orders) {
    let ready = Date.parse(input.start);
    for (const op of [...order.operations].filter(o=>o.isActive!==false).sort((a,b)=>a.sequence-b.sequence)) {
      const task = byOperation.get(op.id);
      if (!task) continue;
      waits.set(op.type,(waits.get(op.type) ?? 0) + Math.max(0,task.start-ready));
      ready = task.end;
    }
  }
  const equipment = input.equipment.filter(e=>e.enabled);
  const groups = Array.from(waits,([type,ms])=>({
    type,wait:ms/3600000,codes:equipment.filter(e=>e.type===type).map(e=>e.code),
  })).sort((a,b)=>b.wait-a.wait || a.type.localeCompare(b.type));
  return {
    groups, equipment, totalWait:groups.reduce((n,g)=>n+g.wait,0),
    late:lateness.length,hours:lateness.reduce((n,l)=>n+l.lateHours,0),
    end:tasks.reduce((end,t)=>Math.max(end,t.end),Date.parse(input.start)),
  };
}

export function versionMetrics(d: DraftDTO) {
  return {
    version:d.version,status:d.status,start:d.input.start,count:d.input.orders.length,
    tasks:d.tasks.length,opinion:d.review?.opinion ?? '',...resourceSummary(d),
  };
}
