import type { SchedulingInput, OrderDTO } from './scheduling';

export function toShanghaiInputValue(iso?: string): string {
  const d = iso ? new Date(iso) : new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hour = map.hour === '24' ? '00' : map.hour;
  const suffix = iso ? d.toISOString().slice(16,23).replace(/\.000$/, '').replace(/^:00$/, '') : '';
  return `${map.year}-${map.month}-${map.day}T${hour}:${map.minute}${suffix}`;
}

export function shanghaiInputToIso(localVal: string): string {
  if (!localVal) return '';
  if (/[Zz]|[+-]\d{2}:\d{2}$/.test(localVal)) return localVal;
  return `${localVal}${localVal.length===16 ? ":00" : ""}+08:00`;
}

export function copySelection(input: SchedulingInput) {
  return {ids:input.orders.map(o=>o.id),localStart:toShanghaiInputValue(input.start)};
}

export function matchesSelection(input: SchedulingInput, ids:string[], localStart:string) {
  const selected = new Set(ids);
  return selected.size===ids.length && ids.length===input.orders.length &&
    input.orders.every(o=>selected.has(o.id)) &&
    Date.parse(input.start)===Date.parse(shanghaiInputToIso(localStart));
}

export async function collectOrders(fetchPage:(page:number)=>Promise<{items:OrderDTO[];total:number}>) {
  const rows=new Map<string,OrderDTO>();
  for (let page=1; ;page++) {
    const data=await fetchPage(page);
    data.items.forEach(o=>rows.set(o.id,o));
    if (page*100 >= data.total) {
      if (rows.size !== data.total) throw new Error('订单列表已变化，请重新加载');
      return [...rows.values()];
    }
  }
}
