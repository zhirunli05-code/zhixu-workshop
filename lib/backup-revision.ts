import type { CandidateDTO, DraftDTO } from './scheduling';
import { resourceSummary } from './resource-summary';
import { copySelection, matchesSelection } from './selection';

export async function rerunWithBackup(
  detail: DraftDTO,
  request: <T>(url: string, init: RequestInit) => Promise<{data: T}>,
  onEnabled: () => void,
) {
  const original = resourceSummary(detail);
  if (detail.status !== 'REJECTED' || detail.version !== 1 || !original || original.backup) {
    throw new Error('请选择已驳回且未使用 Q02 的法兰质检第一版。');
  }
  await request('/api/equipment/Q02', {method:'PUT', body:JSON.stringify({enabled:true, rejectedId:detail.id})});
  onEnabled();
  const { ids, localStart } = copySelection(detail.input);
  const { data } = await request<CandidateDTO>('/api/scheduling/run', {
    method: 'POST',
    body: JSON.stringify({orderIds: ids, startAt: detail.input.start}),
  });
  const next = resourceSummary(data);
  if (!matchesSelection(data.input, ids, localStart) || !next?.backup || next.key !== original.key) {
    throw new Error('请核对订单、交期、工序及其他设备是否与第一版一致。');
  }
  return data;
}
