import { buildCriticalInput, type CandidateDTO, type DraftDTO, type SchedulingInput } from './scheduling';

export function isFlange(input: SchedulingInput) {
  return input.orders.length === 4 && input.orders.every(o => /^FL-50[1-4]$/.test(o.code));
}

export function resourceSummary(candidate: Pick<CandidateDTO,'input'|'tasks'|'lateness'>) {
  const { input, tasks, lateness } = candidate;
  if (!isFlange(input)) return null;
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
  const key = JSON.stringify(buildCriticalInput({...input,equipment:input.equipment.filter(e=>e.code!=='Q02')}));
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

export function versionMetrics(d: DraftDTO) {
  const resource = resourceSummary(d);
  return {
    version:d.version, status:d.status, start:d.input.start, count:d.input.orders.length,
    tasks:d.tasks.length, stations:d.input.equipment.filter(e=>e.enabled && e.type==='quality').map(e=>e.code).join('、'),
    wait:resource?.wait ?? null, late:d.lateness.length,
    hours:d.lateness.reduce((sum,item)=>sum+item.lateHours,0),
    end:Math.max(...d.tasks.map(t=>t.end)), opinion:d.review?.opinion ?? '',
  };
}
