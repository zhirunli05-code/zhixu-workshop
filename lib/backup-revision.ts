import type { CandidateDTO, DraftDTO } from './scheduling';

export async function rerunWithBackup(
  detail: DraftDTO, equipmentIds: string[],
  request: <T>(url: string, init: RequestInit) => Promise<{data: T}>,
) {
  if (detail.status !== 'REJECTED' || !equipmentIds.length) throw new Error('请在已驳回的草案中选择设备。');
  const {data} = await request<CandidateDTO>('/api/scheduling/run',{
    method:'POST',body:JSON.stringify({
      rejectedId:detail.id,equipmentIds,
      orderIds:detail.input.orders.map(o=>o.id),startAt:detail.input.start,
    }),
  });
  return data;
}
