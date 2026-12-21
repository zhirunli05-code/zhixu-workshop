import type { CandidateDTO } from './scheduling';

export function resourceSummary(candidate: CandidateDTO) {
  const { input, tasks, lateness } = candidate;
  if (input.orders.length !== 4 || !input.orders.every(o => /^FL-50[1-4]$/.test(o.code))) return null;
  let waitMs = 0;
  for (const order of input.orders) {
    const ops = order.operations;
    const last = ops[ops.length - 1];
    const previous = tasks.find(t => t.operationId === ops[ops.length - 2]?.id);
    const inspection = tasks.find(t => t.operationId === last?.id);
    if (!previous || !inspection || last.type !== 'quality') return null;
    waitMs += inspection.start - previous.end;
  }
  const machines = input.equipment.filter(e => e.type === 'quality' && e.enabled);
  const key = JSON.stringify({...input,equipment:input.equipment.filter(e=>e.code!=='Q02')});
  return {
    key,
    backup: machines.some(e=>e.code==='Q02'),
    stations: machines.map(e=>e.code).join('、'),
    wait: waitMs/3600000,
    late: lateness.length,
    hours: lateness.reduce((sum,item)=>sum+item.lateHours,0),
    end: Math.max(...tasks.map(t=>t.end)),
  };
}
