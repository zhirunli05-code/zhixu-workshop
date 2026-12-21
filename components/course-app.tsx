'use client';
import { rerunWithBackup } from '@/lib/backup-revision';
import { resourceSummary, type versionMetrics } from '@/lib/resource-summary';

import { typeCode, typeLabel, typeName } from '@/lib/equipment-types';

import { collectOrders, copySelection, matchesSelection, shanghaiInputToIso, toShanghaiInputValue } from '@/lib/selection';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  formatHoursCompact,
  ROLE_LABELS,
  STATUS_LABELS,
  type CandidateDTO,
  type DraftDTO,
  type DraftStatus,
  type EquipmentDTO,
  type LatenessWarning,
  type OrderDTO,
  type ReviewDecision,
  type TaskDTO,
  type UserDTO,
} from '@/lib/scheduling';

type SectionKey = 'orders' | 'equipment' | 'schedule' | 'drafts' | 'pending' | 'history' | 'users';

type DraftSummary = {
  id: string;
  groupId: string;
  version: number;
  name: string;
  authorId: string;
  authorName: string;
  status: DraftStatus;
  startAt: string;
  createdAt: string;
  submittedAt: string | null;
  taskCount: number;
  reviewSummary: {
    decision: ReviewDecision;
    reviewerName: string;
    reviewedAt: string;
  } | null;
};

type OperationFormRow = {
  id?: string;
  sequence: number;
  name: string;
  type: string;
  hours: string;
};

const ORDER_PALETTE = ['#171714', '#4d6858', '#b9482e', '#5e536d', '#8c6239', '#2b5876'];

function formatShanghai(isoOrMs: string | number | null | undefined): string {
  if (isoOrMs === null || isoOrMs === undefined || isoOrMs === '') return '—';
  const d = new Date(isoOrMs);
  if (!Number.isFinite(d.getTime())) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

function formatShanghaiShort(ms: number): string {
  const d = new Date(ms);
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

async function apiJson<T>(
  url: string,
  init?: RequestInit
): Promise<{ data: T; warnings?: string[] }> {
  const res = await fetch(url, {
    cache: 'no-store',
    ...init,
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  if (res.status === 401) {
    window.location.href = '/login';
    throw new Error('会话已失效，请重新登录');
  }
  if (res.status === 204) {
    return { data: undefined as T };
  }
  const body = (await res.json()) as {
    data?: T;
    warnings?: string[];
    code?: string;
    message?: string;
    fieldErrors?: Record<string, string>;
  };
  if (!res.ok) {
    const err = new Error(body.message ?? '请求失败') as Error & {
      status?: number;
      code?: string;
      fieldErrors?: Record<string, string>;
    };
    err.status = res.status;
    err.code = body.code;
    err.fieldErrors = body.fieldErrors;
    throw err;
  }
  return { data: body.data as T, warnings: body.warnings };
}

function Pager({page,total,load}: {page:number;total:number;load:(n:number)=>Promise<void>}) {
  const [error,setError] = useState('');
  const [pending,setPending] = useState(false);
  if (total <= 20 && page === 1) return null;
  async function go(n:number) {
    setPending(true);
    setError('');
    try { await load(n); } catch (err) { setError((err as Error).message); }
    finally { setPending(false); }
  }
  return <div className="actions-row">
    <button type="button" className="secondary-button" disabled={pending || page <= 1} onClick={()=>void go(page-1)}>上一页</button>
    <span>第 {page} / {Math.max(1,Math.ceil(total/20))} 页 · 共 {total} 条</span>
    <button type="button" className="secondary-button" disabled={pending || page*20 >= total} onClick={()=>void go(page+1)}>下一页</button>
    {error && <span role="alert">{error}</span>}
  </div>;
}

async function allScheduleOrders() {
  return collectOrders(async page =>
    (await apiJson<{items:OrderDTO[];total:number}>('/api/orders?pageSize=100&page='+page)).data);
}

function ScheduleResultsView({
  tasks,
  lateness,
  titlePrefix,
}: {
  tasks: TaskDTO[];
  lateness: LatenessWarning[];
  titlePrefix?: string;
}) {
  const orderColorMap = useMemo(() => {
    const codes = Array.from(new Set(tasks.map((t) => t.orderCode)));
    return new Map(codes.map((code, idx) => [code, ORDER_PALETTE[idx % ORDER_PALETTE.length]]));
  }, [tasks]);

  if (!tasks.length) {
    return <p className="banner info">尚无排程任务数据。</p>;
  }

  const minStart = Math.min(...tasks.map((t) => t.start));
  const maxEnd = Math.max(...tasks.map((t) => t.end));
  const span = Math.max(maxEnd - minStart, 1);

  const equipmentRows = Array.from(
    new Map(
      tasks.map((t) => [t.equipmentId, { id: t.equipmentId, code: t.equipmentCode, name: t.equipmentName }])
    ).values()
  ).sort((a, b) => a.code.localeCompare(b.code));

  return (
    <>
      {lateness.length > 0 ? (
        <div className="banner warning" role="alert">
          <strong>预计晚交订单提示（共 {lateness.length} 单）：</strong>
          {lateness.map((w) => (
            <div key={w.orderId}>
              • {w.message}（交期 {formatShanghai(w.dueAt)}，预计完工 {formatShanghai(w.finishAt)}）
            </div>
          ))}
        </div>
      ) : null}

      <section className="panel">
        <div className="panel-head">
          <div>
            <p className="section-kicker">EQUIPMENT GANTT</p>
            <h3>{titlePrefix ? `${titlePrefix} · ` : ''}设备甘特图</h3>
          </div>
          <span className="mono" style={{ fontSize: 11, color: '#77736b' }}>
            {formatShanghai(minStart)} — {formatShanghai(maxEnd)}（工序等待保留空白）
          </span>
        </div>
        <div className="gantt-wrap">
          <div className="gantt-chart">
            <div className="gantt-axis">
              <b>设备</b>
              <div className="gantt-ticks">
                {[0, 0.25, 0.5, 0.75, 1].map((ratio) => (
                  <span key={ratio} style={{ left: `${ratio * 100}%` }}>
                    {formatShanghaiShort(minStart + span * ratio)}
                  </span>
                ))}
              </div>
            </div>
            {equipmentRows.map((eq) => (
              <div className="gantt-line" key={eq.id}>
                <div className="gantt-eq-label" title={`${eq.code} ${eq.name}`}>
                  <b>{eq.name}</b>
                  <small>{eq.code}</small>
                </div>
                <div className="gantt-track">
                  {tasks
                    .filter((t) => t.equipmentId === eq.id)
                    .map((t) => {
                      const leftPct = ((t.start - minStart) / span) * 100;
                      const widthPct = Math.max(((t.end - t.start) / span) * 100, 1.8);
                      return (
                        <div
                          key={t.operationId}
                          className="gantt-bar"
                          style={{
                            left: `${leftPct}%`,
                            width: `${widthPct}%`,
                            background: orderColorMap.get(t.orderCode) ?? '#171714',
                          }}
                          title={`${t.orderCode} ${t.orderName} · ${t.operationName} (${formatHoursCompact(t.hours)}h) · ${formatShanghai(t.start)} — ${formatShanghai(t.end)}`}
                        >
                          {t.orderCode} · {t.operationName}
                        </div>
                      );
                    })}
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="panel table-panel">
        <div className="panel-head" style={{ padding: '18px 20px 0' }}>
          <div>
            <p className="section-kicker">TASK SCHEDULE</p>
            <h3>排程任务明细（与甘特图共用同一任务集合）</h3>
          </div>
          <span className="count-badge">{tasks.length}</span>
        </div>
        <div className="data-table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>订单编号</th>
                <th>订单名称</th>
                <th>工序名称</th>
                <th>分配设备</th>
                <th>加工时长</th>
                <th>预计开始时间</th>
                <th>预计结束时间</th>
              </tr>
            </thead>
            <tbody>
              {tasks.map((t) => (
                <tr key={t.operationId}>
                  <td className="mono">
                    <b>{t.orderCode}</b>
                  </td>
                  <td>{t.orderName}</td>
                  <td>{t.operationName}</td>
                  <td>
                    <span className="mono">{t.equipmentCode}</span> · {t.equipmentName}
                  </td>
                  <td className="mono">{formatHoursCompact(t.hours)} h</td>
                  <td className="mono">{formatShanghai(t.start)}</td>
                  <td className="mono">{formatShanghai(t.end)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

type Metric = ReturnType<typeof versionMetrics>;
type Detail = DraftDTO & { comparison?: Metric[]; hasNewer?: boolean; options?: EquipmentDTO[] };

function VersionComparison({rows}:{rows:Metric[]}) {
  const [a,b]=rows;
  const types = [...new Set(rows.flatMap(m=>m.groups.map(g=>g.type)))];
  const fields: [string,(m:Metric)=>string][] = [
    ['排程起点',m=>formatShanghai(m.start)],
    ['订单 / 任务',m=>m.count+' 单 / '+m.tasks+' 道'],
    ['可用设备数',m=>m.equipment.length+' 台'],
    ['相比前版新增',m=>m===a ? '—' : b.equipment.filter(e=>!a.equipment.some(x=>x.id===e.id)).map(e=>e.code+' '+typeName(e.type)).join('、') || '无'],
    ['累计工序等待',m=>Number(m.totalWait.toFixed(2))+' 小时'],
    ...types.map((type):[string,(m:Metric)=>string]=>[typeName(type),m=>{
      const group=m.groups.find(g=>g.type===type);
      return group ? group.codes.join('、')+' · 等待 '+Number(group.wait.toFixed(2))+' 小时' : '—';
    }]),
    ['晚交订单',m=>m.late+' 单'],
    ['累计晚交',m=>Number(m.hours.toFixed(2))+' 小时'],
    ['末单完工',m=>formatShanghai(m.end)],
    ['审核意见',m=>m.opinion],
  ];
  return <section className="panel">
    <h3>同组版本对比 · V{a.version} 与 V{b.version}</h3>
    <p>仅统计订单所需类型的可用设备。等待从开工或上道工序完成算至本工序开始，按订单累加。</p>
    <div style={{overflowX:'auto'}}><table style={{width:'100%',minWidth:520,tableLayout:'fixed'}}>
      <thead><tr><th style={{width:'24%'}}>排程指标</th>{rows.map(m=>
        <th key={m.version}>V{m.version} · {STATUS_LABELS[m.status]}</th>)}</tr></thead>
      <tbody>{fields.map(([label,value])=><tr key={label}><td>{label}</td>
        {rows.map(m=><td key={m.version} style={{whiteSpace:'normal',overflowWrap:'anywhere'}}>{value(m)}</td>)}
      </tr>)}</tbody>
    </table></div>
  </section>;
}

export function CourseApp({ viewer, demo }: { viewer: UserDTO; demo: boolean }) {
  const navItems = useMemo(() => {
    const items: { id: SectionKey; label: string; icon: string }[] = [];
    if (viewer.role === 'admin') {
      items.push(
        { id: 'equipment', label: '设备管理', icon: '▦' },
        { id: 'users', label: '业务账号', icon: '⌘' }
      );
    }
    if (viewer.role !== 'production_manager') {
      items.push({ id: 'orders', label: '订单工序', icon: '▤' });
      if (viewer.role === 'planner') items.push({ id: 'equipment', label: '设备查询', icon: '▦' });
      items.push(
        { id: 'schedule', label: '排程工作台', icon: '≋' },
        { id: 'drafts', label: '草案记录', icon: '◎' }
      );
    }
    if (viewer.role !== 'planner') {
      items.push(
        { id: 'pending', label: '待审草案', icon: '✓' },
        { id: 'history', label: '历史审核', icon: '◎' }
      );
    }
    return items;
  }, [viewer.role]);

  const [section, setSection] = useState<SectionKey>(navItems[0].id);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [errorBanner, setErrorBanner] = useState('');
  const [warningBanner, setWarningBanner] = useState('');
  const [toast, setToast] = useState('');

  // Password modal
  const [pwdModalOpen, setPwdModalOpen] = useState(false);
  const [pwdError, setPwdError] = useState('');

  // Orders state
  const [orders, setOrders] = useState<OrderDTO[]>([]);
  const [ordersTotal, setOrdersTotal] = useState(0);
  const [orderSearch, setOrderSearch] = useState('');
  const [editingOrder, setEditingOrder] = useState<OrderDTO | null>(null);
  const [opRows, setOpRows] = useState<OperationFormRow[]>([]);

  // Equipment state
  const [equipment, setEquipment] = useState<EquipmentDTO[]>([]);
  const [eqStats, setEqStats] = useState({ total: 0, enabled: 0, disabled: 0 });
  const [equipmentTypes, setEquipmentTypes] = useState<string[]>([]);
  const [eqTotal, setEqTotal] = useState(0);
  const [eqKeyword, setEqKeyword] = useState('');
  const [eqTypeFilter, setEqTypeFilter] = useState('');
  const [eqEnabledFilter, setEqEnabledFilter] = useState('');
  const [editingEq, setEditingEq] = useState<EquipmentDTO | null>(null);

  // Users state (admin)
  const [users, setUsers] = useState<UserDTO[]>([]);
  const [userKeyword, setUserKeyword] = useState('');

  // Scheduling state (planner)
  const [selectedOrderIds, setSelectedOrderIds] = useState<string[]>([]);
  const [startAtLocal, setStartAtLocal] = useState<string>(() => toShanghaiInputValue());
  const [candidate, setCandidate] = useState<CandidateDTO | null>(null);
  const [saveRequestKey, setSaveRequestKey] = useState('');
  const [draftNameInput, setDraftNameInput] = useState('');
  const [revision, setRevision] = useState<{parentId: string; result: CandidateDTO; requestKey: string} | null>(null);
  const [revisionGroupId, setRevisionGroupId] = useState<string>('');

  // Drafts / Pending / History state
  const [draftList, setDraftList] = useState<DraftSummary[]>([]);
  const [draftTotal, setDraftTotal] = useState(0);
  const [pendingCount, setPendingCount] = useState(0);
  const [draftNameQuery, setDraftNameQuery] = useState('');
  const [draftStatusFilter, setDraftStatusFilter] = useState<string>('');
  const [submittedFrom, setSubmittedFrom] = useState('');
  const [submittedTo, setSubmittedTo] = useState('');
  const [activeDetail, setActiveDetail] = useState<Detail | null>(null);
  const [reviewOpinion, setReviewOpinion] = useState('');

  const notify = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((cur) => (cur === msg ? '' : cur)), 3200);
  }, []);

  const clearAlerts = () => {
    setErrorBanner('');
    setWarningBanner('');
  };

  const [orderPage,setOrderPage] = useState(1);
  const [eqPage,setEqPage] = useState(1);
  const [userPage,setUserPage] = useState(1);
  const [userTotal,setUserTotal] = useState(0);
  const [draftPage,setDraftPage] = useState(1);
  const [scheduleOrders,setScheduleOrders] = useState<OrderDTO[]>([]);
  const draftQuery = useRef(0);

  const loadOrders = useCallback(
    async (keyword = orderSearch, page = 1) => {
      if (viewer.role === 'production_manager') return;
      const qs = new URLSearchParams({ pageSize: '20', page: String(page) });
      if (keyword.trim()) qs.set('keyword', keyword.trim());
      const { data } = await apiJson<{ items: OrderDTO[]; total: number }>(`/api/orders?${qs}`);
      setOrderPage(page);
      setOrders(data.items);
      setOrdersTotal(data.total);
    },
    [viewer.role, orderSearch]
  );

  const loadEquipment = useCallback(
    async (kw = eqKeyword, t = eqTypeFilter, en = eqEnabledFilter, page = 1) => {
      if (viewer.role === 'production_manager') return;
      const qs = new URLSearchParams({ pageSize: '20', page: String(page) });
      if (kw.trim()) qs.set('keyword', kw.trim());
      if (t) qs.set('type', t);
      if (en) qs.set('enabled', en);
      const { data } = await apiJson<{
        items: EquipmentDTO[];
        equipmentTypes: string[];
        stats: typeof eqStats;
        total: number;
      }>(`/api/equipment?${qs}`);
      setEqPage(page);
      setEquipment(data.items);
      setEquipmentTypes(data.equipmentTypes);
      setEqStats(data.stats);
      setEqTotal(data.total);
    },
    [viewer.role, eqKeyword, eqTypeFilter, eqEnabledFilter]
  );

  const loadUsers = useCallback(
    async (kw = userKeyword, page = 1) => {
      if (viewer.role !== 'admin') return;
      const qs = new URLSearchParams({ pageSize: '20', page: String(page) });
      if (kw.trim()) qs.set('keyword', kw.trim());
      const { data } = await apiJson<{ items: UserDTO[]; total: number }>(`/api/users?${qs}`);
      setUserTotal(data.total);
      setUserPage(page);
      setUsers(data.items);
    },
    [viewer.role, userKeyword]
  );

  const loadDrafts = useCallback(
    async (targetSection: SectionKey = section, page = 1) => {
      const query = ++draftQuery.current;
      if (targetSection === 'pending' && viewer.role !== 'planner') {
        const qs = new URLSearchParams({ pageSize: '20', page: String(page) });
        if (draftNameQuery.trim()) qs.set('name', draftNameQuery.trim());
        if (submittedFrom) qs.set('submittedFrom', shanghaiInputToIso(submittedFrom));
        if (submittedTo) qs.set('submittedTo', shanghaiInputToIso(submittedTo));
        const { data } = await apiJson<{ items: DraftSummary[]; total: number }>(
          `/api/reviews/pending?${qs}`
        );
        if (draftQuery.current !== query) return;
        setDraftPage(page);
        setDraftList(data.items);
        setDraftTotal(data.total);
        setPendingCount(data.total);
        return;
      }

      const qs = new URLSearchParams({ pageSize: '20', page: String(page) });
      if (draftNameQuery.trim()) qs.set('name', draftNameQuery.trim());
      if (targetSection === 'drafts' && draftStatusFilter) {
        qs.set('status', draftStatusFilter);
      }
      if (targetSection === 'history') qs.set('status','HISTORY');
      const { data } = await apiJson<{ items: DraftSummary[]; total: number }>(`/api/drafts?${qs}`);
      if (draftQuery.current !== query) return;
      setDraftPage(page);
      setDraftList(data.items);
      setDraftTotal(data.total);

      if (viewer.role !== 'planner') {
        const pRes = await apiJson<{ total: number }>('/api/reviews/pending?pageSize=1');
        if (draftQuery.current === query) setPendingCount(pRes.data.total);
      }
    },
    [viewer.role, section, draftNameQuery, draftStatusFilter, submittedFrom, submittedTo]
  );

  const openDraftDetail = useCallback(async (draftId: string) => {
    setBusy(true);
    setErrorBanner('');
    try {
      const { data } = await apiJson<Detail>(`/api/drafts/${draftId}`);
      setActiveDetail(data);
      setReviewOpinion('');
    } catch (err) {
      setErrorBanner((err as Error).message);
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        if (viewer.role === 'admin') {
          await Promise.all([loadEquipment('', '', ''), loadUsers(''), loadOrders(''), loadDrafts('drafts')]);
        } else if (viewer.role === 'planner') {
          await Promise.all([loadOrders(''), loadEquipment('', '', ''), loadDrafts('drafts')]);
        } else {
          await loadDrafts('pending');
        }
      } catch (err) {
        setErrorBanner((err as Error).message);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewer.role]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (section !== 'drafts' && section !== 'pending' && section !== 'history') return;
    let cancelled = false;
    (async () => {
      try {
        await loadDrafts(section);
      } catch (err) {
        if (!cancelled) setErrorBanner((err as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [section, loadDrafts]);

  useEffect(() => {
    if (section !== 'schedule') return;
    let active = true;
    allScheduleOrders().then(rows=>{ if (active) setScheduleOrders(rows); })
      .catch(err=>{if (active) setErrorBanner(err.message);});
    return ()=>{active=false;};
  }, [section]);

  // Handlers
  async function handleLogout() {
    try {
      const res = await fetch('/api/auth/logout', { method: 'POST' });
      if (!res.ok) throw new Error();
    } catch {
      setErrorBanner('退出未完成，请检查网络后重试');
      return;
    }
    window.location.href = '/login';
  }

  async function handleChangePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPwdError('');
    const f = new FormData(event.currentTarget);
    const oldPassword = String(f.get('oldPassword') ?? '');
    const newPassword = String(f.get('newPassword') ?? '');
    const confirmPassword = String(f.get('confirmPassword') ?? '');
    if (newPassword !== confirmPassword) {
      setPwdError('两次输入的新密码不一致');
      return;
    }
    setBusy(true);
    try {
      await apiJson('/api/auth/password', {
        method: 'PUT',
        body: JSON.stringify({ oldPassword, newPassword, confirmPassword }),
      });
      window.location.href = '/login';
    } catch (err) {
      setPwdError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveOrder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    clearAlerts();
    setBusy(true);
    const formEl = event.currentTarget;
    const f = new FormData(formEl);
    try {
      const payload = {
        updatedAt: editingOrder?.updatedAt,
        code: String(f.get('code') ?? ''),
        name: String(f.get('name') ?? ''),
        due: shanghaiInputToIso(String(f.get('due') ?? '')),
        operations: opRows.map((row) => ({
          ...(row.id ? { id: row.id } : {}),
          sequence: Number(row.sequence),
          name: row.name,
          type: typeCode(row.type, equipmentTypes),
          hours: row.hours,
        })),
      };
      if (editingOrder) {
        await apiJson(`/api/orders/${editingOrder.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        notify(`订单 ${editingOrder.code} 与工序已更新`);
      } else {
        await apiJson('/api/orders', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        notify(`订单 ${payload.code} 已创建`);
      }
      formEl.reset();
      setEditingOrder(null);
      setOpRows([]);
      if (editingOrder && selectedOrderIds.includes(editingOrder.id)) {
        setCandidate(null);
        setSaveRequestKey('');
      }
      await loadOrders();
    } catch (err) {
      setErrorBanner((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveEquipment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    clearAlerts();
    setBusy(true);
    const formEl = event.currentTarget;
    const f = new FormData(formEl);
    try {
      const payload = {
        code: String(f.get('code') ?? ''),
        name: String(f.get('name') ?? ''),
        type: typeCode(String(f.get('type') ?? ''), equipmentTypes),
        enabled: f.get('enabled') === 'on',
      };
      if (editingEq) {
        await apiJson(`/api/equipment/${editingEq.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        notify(`设备 ${editingEq.code} 已更新`);
      } else {
        await apiJson('/api/equipment', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        notify(`设备 ${payload.code} 已新增`);
      }
      formEl.reset();
      setEditingEq(null);
      if (candidate) {
        setCandidate(null);
        setSaveRequestKey('');
      }
      await loadEquipment();
    } catch (err) {
      setErrorBanner((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateUser(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    clearAlerts();
    setBusy(true);
    const formEl = event.currentTarget;
    const f = new FormData(formEl);
    try {
      await apiJson('/api/users', {
        method: 'POST',
        body: JSON.stringify({
          username: f.get('username'),
          name: f.get('name'),
          password: f.get('password'),
          role: f.get('role'),
        }),
      });
      formEl.reset();
      await loadUsers();
      notify('业务账号已创建');
    } catch (err) {
      setErrorBanner((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleUserEnabled(target: UserDTO) {
    const verb = target.enabled ? '停用' : '启用';
    if (!window.confirm(`确认${verb}业务账号 ${target.name}（@${target.username}）？`)) return;
    clearAlerts();
    setBusy(true);
    try {
      await apiJson(`/api/users/${target.id}/enabled`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: !target.enabled }),
      });
      await loadUsers();
      notify(`账号 @${target.username} 已${verb}，既有会话已同步失效`);
    } catch (err) {
      setErrorBanner((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleRunSchedule() {
    clearAlerts();
    if (selectedOrderIds.some(id => !scheduleOrders.some(o => o.id === id))) {
      setErrorBanner('所选订单尚未加载或已经不存在，请重新核对订单');
      return;
    }
    if (!selectedOrderIds.length) {
      setErrorBanner('请先选择至少一个已配置有效工序的订单');
      return;
    }
    setBusy(true);
    try {
      const { data, warnings } = await apiJson<CandidateDTO>('/api/scheduling/run', {
        method: 'POST',
        body: JSON.stringify({
          orderIds: selectedOrderIds,
          startAt: shanghaiInputToIso(startAtLocal),
        }),
      });
      if (!matchesSelection(data.input,selectedOrderIds,startAtLocal)) throw new Error('返回结果与所选订单或起始时间不一致，请重新排程');
      setCandidate(data);
      setSaveRequestKey(crypto.randomUUID());
      if (warnings?.length) {
        setWarningBanner(`检测到 ${warnings.length} 个订单预计晚交，详情见下方提示`);
      }
      notify(`排程完成：生成 ${data.tasks.length} 条任务，候选 30 分钟内有效`);
    } catch (err) {
      setCandidate(null);
      setSaveRequestKey('');
      setErrorBanner((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!candidate) return;
    clearAlerts();
    if (!matchesSelection(candidate.input,selectedOrderIds,startAtLocal)) {
      setCandidate(null);
      setErrorBanner('输入已变化，请重新排程');
      return;
    }
    setBusy(true);
    const submitNow = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'submit';
    const reqKey = saveRequestKey || crypto.randomUUID();
    if (!saveRequestKey) setSaveRequestKey(reqKey);
    try {
      const { data, warnings } = await apiJson<DraftDTO>('/api/drafts', {
        method: 'POST',
        body: JSON.stringify({
          candidateId: candidate.candidateId,
          name: draftNameInput,
          requestKey: reqKey,
          ...(revisionGroupId ? { groupId: revisionGroupId } : {}),
        }),
      });
      setCandidate(null);
      setSaveRequestKey('');
      setDraftNameInput('');
      setRevisionGroupId('');
      setSection('drafts');
      setActiveDetail(data);
      if (submitNow) {
        await handleSubmitDraft(data.id, true);
        return;
      }
      await loadDrafts('drafts');
      if (warnings?.length) {
        setWarningBanner(warnings.join('；'));
      }
      notify(`草案 ${data.name}（V${data.version}）已保存，可在详情中提交审核`);
    } catch (err) {
      const e = err as Error & { status?: number };
      setErrorBanner(e.message);
      if (e.status === 410) {
        setCandidate(null);
        setSaveRequestKey('');
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmitDraft(draftId: string, justSaved = false) {
    clearAlerts();
    setBusy(true);
    try {
      const { data, warnings } = await apiJson<DraftDTO>(`/api/drafts/${draftId}/submit`, {
        method: 'POST',
      });
      setActiveDetail(data);
      if (warnings?.length) setWarningBanner(warnings.join('；'));
      notify(`草案 V${data.version} 已提交审核` + (viewer.role === 'planner' ? '' : '，请前往「待审草案」处理'));
      await loadDrafts('drafts').catch(() => setWarningBanner('已提交，请刷新草案列表。'));
    } catch (err) {
      setErrorBanner((justSaved ? '草案已保存，请在草案记录中核对提交状态，无需重新保存。' : '') + (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleReviewDecision(decision: ReviewDecision) {
    if (section !== 'pending' || !activeDetail) return;
    clearAlerts();
    const opinion = reviewOpinion.trim();
    if (!opinion) {
      setErrorBanner('审核意见为必填项（1—1000字）');
      return;
    }
    setBusy(true);
    try {
      const { data, warnings } = await apiJson<DraftDTO>(
        `/api/drafts/${activeDetail.id}/review`,
        {
          method: 'POST',
          body: JSON.stringify({ decision, opinion }),
        }
      );
      setActiveDetail(data);
      setReviewOpinion('');
      if (decision === 'REJECTED' && viewer.role === 'admin') {
        setPromptBackup(true);
      }
      await loadDrafts(section);
      if (warnings?.length) {
        setWarningBanner(warnings.join('；'));
      }
      notify(decision === 'APPROVED' ? '已审核通过，记录已固化只读' : '已驳回，并向计划员留痕意见');
    } catch (err) {
      const e = err as Error & { status?: number; code?: string };
      setErrorBanner(e.message);
      if (e.status === 409 && e.code === 'ALREADY_REVIEWED') {
        await openDraftDetail(activeDetail.id);
        await loadDrafts(section);
      }
    } finally {
      setBusy(false);
    }
  }

  function handleCopyDraftToSchedule(detail: DraftDTO) {
    clearAlerts();
    const selection = copySelection(detail.input);
    setSelectedOrderIds(selection.ids);
    setStartAtLocal(selection.localStart);
    setCandidate(null);
    setSaveRequestKey('');
    setDraftNameInput(detail.name);
    setRevisionGroupId((detail.authorId === viewer.id || viewer.role === 'admin') ? detail.groupId : '');
    setActiveDetail(null);
    setSection('schedule');
    notify(
      (detail.authorId === viewer.id || viewer.role === 'admin')
        ? `已复制 V${detail.version} 输入，保存时将在原草案组生成新版本`
        : `已复制输入，保存时将为您新建独立草案组`
    );
  }

  const [options,setOptions] = useState<EquipmentDTO[] | null>(null);
  const [chosen,setChosen] = useState<string[]>([]);
  const picker = useRef<HTMLDialogElement>(null);
  useEffect(()=>{
    if (options) picker.current?.showModal();
  },[options]);

  async function chooseResources(detail: DraftDTO) {
    clearAlerts();
    setBusy(true);
    try {
      const {data} = await apiJson<Detail>(`/api/drafts/${detail.id}?resources=1`);
      if (!data.options) throw new Error('该草案已有新版本或不可调整，请刷新草案记录。');
      setChosen(data.options.filter(e=>e.enabled).map(e=>e.id));
      setOptions(data.options);
    } catch (err) {
      setErrorBanner((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function enableBackup(detail: DraftDTO) {
    clearAlerts();
    setBusy(true);
    setOptions(null);
    setRevision(null);
    try {
      const data = await rerunWithBackup(detail, chosen, apiJson);
      setCandidate(null);
      setSaveRequestKey('');
      void loadEquipment().catch(()=>setWarningBanner('请重新打开设备管理核对状态。'));
      setRevision({parentId: detail.id, result:data, requestKey:crypto.randomUUID()});
      notify('设备资源已调整，请核对新版本后重新提交。');
    } catch (err) {
      setErrorBanner((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function resubmitRevision(detail: DraftDTO) {
    if (!revision || revision.parentId !== detail.id) return;
    clearAlerts();
    setBusy(true);
    try {
      const { data } = await apiJson<DraftDTO>('/api/drafts', {
        method: 'POST',
        body: JSON.stringify({
          candidateId: revision.result.candidateId, requestKey: revision.requestKey,
          groupId: detail.groupId, name: detail.name,
        }),
      });
      setRevision(null);
      setActiveDetail(data);
      await handleSubmitDraft(data.id, true);
    } catch (err) {
      setErrorBanner((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const metrics = activeDetail ? resourceSummary(activeDetail) : null;
  const longest = metrics?.groups[0];
  const suggestion = longest && longest.wait>0
    ? typeName(longest.type)+'累计等待最长（'+Number(longest.wait.toFixed(2))+' 小时），建议优先核对该类设备。'
    : '当前没有工序排队，请核对交期和加工时长。';
  const [promptBackup, setPromptBackup] = useState(false);
  const backupDialog = useRef<HTMLDialogElement>(null);
  const backupBanner = useRef<HTMLElement>(null);
  const backupButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (promptBackup) backupDialog.current?.showModal();
  }, [promptBackup]);
  const canOptimize = activeDetail?.status === 'REJECTED' && !activeDetail.hasNewer &&
    (viewer.role === 'admin' || (viewer.role === 'planner' && viewer.id===activeDetail.authorId));
  const preview = canOptimize && section === 'drafts' && revision?.parentId === activeDetail?.id ? revision?.result : null;
  const nextMetrics = preview && resourceSummary(preview);
  const backupAction = canOptimize && activeDetail ? (
    <button type="button" className="primary-button" disabled={busy} onClick={() => {
      setPromptBackup(false);
      setSection('drafts');
    }}>前往草案记录调整设备资源</button>
  ) : null;
  useEffect(() => {
    if (section === 'drafts' && canOptimize) (backupButton.current ?? backupBanner.current)?.scrollIntoView({block: 'center'});
  }, [section, canOptimize, preview]);
  // Derived KPI metrics for scheduling
  const resource = candidate ? resourceSummary(candidate) : null;
  const scheduleMetrics = useMemo(() => {
    const picked = scheduleOrders.filter((o) => selectedOrderIds.includes(o.id));
    const totalOps = picked.reduce((sum, o) => sum + o.operations.length, 0);
    const lateCount = candidate ? candidate.lateness.length : 0;
    const spanHours =
      candidate && candidate.tasks.length
        ? (
            (Math.max(...candidate.tasks.map((t) => t.end)) -
              Math.min(...candidate.tasks.map((t) => t.start))) /
            3_600_000
          ).toFixed(1)
        : '—';
    return { orderCount: picked.length, totalOps, lateCount, spanHours };
  }, [scheduleOrders, selectedOrderIds, candidate]);

  const totalOrderOps = useMemo(
    () => orders.reduce((sum, o) => sum + o.operations.length, 0),
    [orders]
  );
  return (
    <main className="app-shell">
      <aside className="sidebar">
        <button
          type="button"
          className="brand-mark"
          onClick={() => {
            setSection(navItems[0].id);
            setActiveDetail(null);
            clearAlerts();
          }}
          disabled={busy} aria-label="返回默认工作台"
        >
          序
        </button>
        <nav aria-label="主功能导航">
          {navItems.map((item) => (
            <button
              disabled={busy} key={item.id}
              type="button"
              className={`nav-item ${section === item.id ? 'active' : ''}`}
              onClick={() => {
                setSection(item.id);
                setActiveDetail(null);
                clearAlerts();
              }}
            >
              <span aria-hidden="true">{item.icon}</span>
              <em>{item.label}</em>
              {item.id === 'pending' && pendingCount > 0 ? <b>{pendingCount}</b> : null}
            </button>
          ))}
        </nav>
        <div className="sidebar-foot">
          <i />
          PostgreSQL
        </div>
      </aside>

      <section className="workspace">
        <header className="topbar">
          <div className="product-title">
            <p className="eyebrow">{demo ? '演示模式 · 退出后复原' : '正式模式 · 修改永久保存'}</p>
            <h1>智序工坊 · 订单协同与生产排程信息系统</h1>
          </div>
          <div className="top-actions">
            <span className="status-dot">
              <i />
              单车间运行正常
            </span>
            {!demo && <button
              type="button"
              className="ghost-button"
              onClick={() => {
                setPwdError('');
                setPwdModalOpen(true);
              }}
            >
              修改密码
            </button>}
            <button
              type="button"
              className="user-menu"
              onClick={handleLogout}
              title="点击退出登录"
            >
              <span className="avatar" aria-hidden="true">
                {viewer.name.slice(0, 1)}
              </span>
              <span>
                <b>{viewer.name}</b>
                <small>{ROLE_LABELS[viewer.role]} · {demo ? '退出复原' : '退出登录'}</small>
              </span>
            </button>
          </div>
        </header>

        <div className="content">
          {errorBanner ? (
            <div className="banner error" role="alert">
              <strong>操作提示：</strong>
              {errorBanner}
            </div>
          ) : null}
          {warningBanner ? (
            <div className="banner warning" role="status">
              <strong>数据变更与风险提醒：</strong>
              {warningBanner}
            </div>
          ) : null}

          {/* =====================================================
              1. 订单与工序（计划员）
             ===================================================== */}
          {section === 'orders' && viewer.role !== 'production_manager' ? (
            <>
              <section className="page-heading">
                <div>
                  <p className="section-kicker">ORDER &amp; OPERATIONS</p>
                  <h2>订单与工序维护</h2>
                  <p>
                    通过表单维护单车间生产订单、交期及有序工序；移除被历史任务引用的工序时仅标记无效，确保历史快照只读可查。
                  </p>
                </div>
                <div className="hero-actions">
                  <button
                    type="button"
                    className="primary-button"
                    onClick={() => {
                      setSection('schedule');
                      clearAlerts();
                    }}
                  >
                    进入排程工作台 →
                  </button>
                </div>
              </section>

              <section className="kpi-grid">
                <article className="kpi-card">
                  <p>订单总数</p>
                  <strong>{ordersTotal}</strong>
                  <span>当前查询匹配订单</span>
                </article>
                <article className="kpi-card">
                  <p>本页有效工序</p>
                  <strong>{totalOrderOps}</strong>
                  <span>按正整数序号唯一排列</span>
                </article>
                <article className="kpi-card">
                  <p>本页可排程订单</p>
                  <strong>{orders.filter((o) => o.operations.length > 0).length}</strong>
                  <span className="good">已配置至少一道有效工序</span>
                </article>
                <article className="kpi-card">
                  <p>系统设备类型数</p>
                  <strong>{equipmentTypes.length}</strong>
                  <span>由管理员统一维护</span>
                </article>
              </section>

              <section className="panel">
                <div className="panel-head">
                  <div>
                    <p className="section-kicker">{editingOrder ? 'EDIT ORDER' : 'NEW ORDER'}</p>
                    <h3>{editingOrder ? `修改订单：${editingOrder.code}` : '新建订单与工序'}</h3>
                  </div>
                  {editingOrder ? (
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => {
                        setEditingOrder(null);
                        setOpRows([]);
                      }}
                    >
                      取消编辑
                    </button>
                  ) : null}
                </div>

                <form key={editingOrder?.id ?? 'new-order'} onSubmit={handleSaveOrder}>
                  <div className="form-grid">
                    <div className="field-group">
                      <label htmlFor="ord-code">订单编号（1—40位字母/数字/连字符）</label>
                      <input
                        id="ord-code"
                        name="code"
                        className="field-input mono"
                        required
                        maxLength={40}
                        defaultValue={editingOrder?.code ?? ''}
                        readOnly={Boolean(editingOrder)}
                        placeholder="如 ORD-2026-001"
                      />
                    </div>
                    <div className="field-group">
                      <label htmlFor="ord-name">订单名称（1—100字）</label>
                      <input
                        id="ord-name"
                        name="name"
                        className="field-input"
                        required
                        maxLength={100}
                        defaultValue={editingOrder?.name ?? ''}
                        placeholder="产品或零部件名称"
                      />
                    </div>
                    <div className="field-group">
                      <label htmlFor="ord-due">交期（Asia/Shanghai）</label>
                      <input
                        id="ord-due"
                        name="due"
                        type="datetime-local" step="any"
                        className="field-input mono"
                        required
                        defaultValue={
                          editingOrder ? toShanghaiInputValue(editingOrder.due) : toShanghaiInputValue()
                        }
                      />
                    </div>
                  </div>

                  <div className="ops-box">
                    <div className="ops-header">
                      <div>
                        <b>工序列表（正整数序号、规范设备类型、正数工时最多 4 位小数）</b>
                        <small style={{ display: 'block', marginTop: 2 }}>
                          每道工序加工不中断、不拆分；修改工时或设备类型将使旧候选与未审核草案失效。
                        </small>
                      </div>
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={() =>
                          setOpRows((cur) => [
                            ...cur,
                            {
                              sequence: Math.max(0, ...cur.map((r) => Number(r.sequence) || 0)) + 1,
                              name: '',
                              type: equipmentTypes[0] ?? '',
                              hours: '1',
                            },
                          ])
                        }
                      >
                        ＋ 添加工序
                      </button>
                    </div>

                    {opRows.length === 0 ? (
                      <p style={{ margin: '8px 0 0', color: '#77736b', fontSize: 12 }}>
                        当前暂无工序。可先保存订单基本信息，配置至少一道有效工序后即可参与排程。
                      </p>
                    ) : (
                      opRows.map((row, idx) => {
                        const typeOptions =
                          row.type && !equipmentTypes.includes(row.type)
                            ? [row.type, ...equipmentTypes]
                            : equipmentTypes;
                        return (
                          <div className="op-row" key={row.id ?? `new-${idx}`}>
                            <input
                              type="number"
                              min={1}
                              step={1}
                              required
                              aria-label="工序序号"
                              className="field-input mono"
                              value={row.sequence}
                              onChange={(e) =>
                                setOpRows((cur) =>
                                  cur.map((x, j) =>
                                    j === idx ? { ...x, sequence: Number(e.target.value) } : x
                                  )
                                )
                              }
                            />
                            <input
                              required
                              maxLength={100}
                              aria-label="工序名称"
                              placeholder="工序名称（如粗车、精铣）"
                              className="field-input"
                              value={row.name}
                              onChange={(e) =>
                                setOpRows((cur) =>
                                  cur.map((x, j) => (j === idx ? { ...x, name: e.target.value } : x))
                                )
                              }
                            />
                            {typeOptions.length > 0 ? (
                              <select
                                required
                                aria-label="所需设备类型"
                                className="field-select mono"
                                value={row.type}
                                onChange={(e) =>
                                  setOpRows((cur) =>
                                    cur.map((x, j) => (j === idx ? { ...x, type: e.target.value } : x))
                                  )
                                }
                              >
                                <option value="">选择设备类型</option>
                                {typeOptions.map((tp) => (
                                  <option key={tp} value={tp}>
                                    {typeLabel(tp, equipmentTypes)}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <input
                                required
                                maxLength={40}
                                aria-label="所需设备类型"
                                placeholder="设备类型"
                                className="field-input mono"
                                value={row.type}
                                onChange={(e) =>
                                  setOpRows((cur) =>
                                    cur.map((x, j) => (j === idx ? { ...x, type: e.target.value } : x))
                                  )
                                }
                              />
                            )}
                            <input
                              type="number"
                              min="0.0001"
                              step="0.0001"
                              required
                              aria-label="加工总时长（小时）"
                              placeholder="小时数"
                              className="field-input mono"
                              value={row.hours}
                              onChange={(e) =>
                                setOpRows((cur) =>
                                  cur.map((x, j) => (j === idx ? { ...x, hours: e.target.value } : x))
                                )
                              }
                            />
                            <button
                              type="button"
                              className="reject-button"
                              onClick={() => setOpRows((cur) => cur.filter((_, j) => j !== idx))}
                            >
                              移除
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>

                  <div className="actions-row">
                    <button type="submit" className="primary-button" disabled={busy}>
                      {busy ? '正在提交事务…' : editingOrder ? '保存订单修改' : '保存新订单与工序'}
                    </button>
                  </div>
                </form>
              </section>

              <section className="panel table-panel">
                <div className="filter-bar">
                  <div className="filter-bar-left">
                    <input
                      className="search-input"
                      placeholder="按订单编号或名称搜索…"
                      value={orderSearch}
                      onChange={(e) => setOrderSearch(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void loadOrders(orderSearch);
                      }}
                    />
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => void loadOrders(orderSearch)}
                    >
                      查询
                    </button>
                  </div>
                  <span className="count-badge">{orders.length} 单</span>
                </div>
                <div className="data-table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>订单编号</th>
                        <th>订单名称</th>
                        <th>交期</th>
                        <th>有效工序数</th>
                        <th>工序概览</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {orders.map((o) => (
                        <tr key={o.id}>
                          <td className="mono">
                            <b>{o.code}</b>
                          </td>
                          <td>{o.name}</td>
                          <td className="mono">{formatShanghai(o.due)}</td>
                          <td className="mono">{o.operations.length} 道</td>
                          <td style={{ maxWidth: 340, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {o.operations.length
                              ? o.operations
                                  .map(
                                    (p) =>
                                      `${p.sequence}.${p.name}(${typeName(p.type)}/${formatHoursCompact(p.hours)}h)`
                                  )
                                  .join(' → ')
                              : '尚未配置工序'}
                          </td>
                          <td>
                            <button
                              type="button"
                              className="text-button"
                              onClick={() => {
                                setEditingOrder(o);
                                setOpRows(
                                  o.operations.map((p) => ({
                                    id: p.id,
                                    sequence: p.sequence,
                                    name: p.name,
                                    type: p.type,
                                    hours: formatHoursCompact(p.hours),
                                  }))
                                );
                                window.scrollTo({ top: 0, behavior: 'smooth' });
                              }}
                            >
                              查看 / 修改
                            </button>
                          </td>
                        </tr>
                      ))}
                      {orders.length === 0 ? (
                        <tr>
                          <td colSpan={6} style={{ textAlign: 'center', color: '#77736b', padding: 28 }}>
                            暂无匹配的订单记录。
                          </td>
                        </tr>
                      ) : null}
                    </tbody>
                  </table>
                </div>
                <Pager page={orderPage} total={ordersTotal} load={n=>loadOrders(orderSearch,n)} />
              </section>
            </>
          ) : null}

          {/* =====================================================
              2. 设备管理（管理员） / 设备查询（计划员只读）
             ===================================================== */}
          {section === 'equipment' && viewer.role !== 'production_manager' ? (
            <>
              <section className="page-heading">
                <div>
                  <p className="section-kicker">EQUIPMENT REGISTRY</p>
                  <h2>{viewer.role === 'admin' ? '设备台账管理' : '设备资源只读查询'}</h2>
                  <p>
                    {viewer.role === 'admin'
                      ? '维护车间设备编号、设备类型与启用状态；停用设备将退出后续新排程候选池，历史记录保持只读。'
                      : '计划员可按编号、名称、设备类型和状态筛选查看车间设备资源，不可修改设备台账。'}
                  </p>
                </div>
              </section>

              <section className="kpi-grid">
                <article className="kpi-card">
                  <p>设备总数</p>
                  <strong>{eqStats.total}</strong>
                  <span>单车间在册设备</span>
                </article>
                <article className="kpi-card">
                  <p>已启用设备</p>
                  <strong>{eqStats.enabled}</strong>
                  <span className="good">可参与新排程候选池</span>
                </article>
                <article className="kpi-card">
                  <p>已停用设备</p>
                  <strong>{eqStats.disabled}</strong>
                  <span>仅保留历史任务引用</span>
                </article>
                <article className="kpi-card">
                  <p>设备类型数</p>
                  <strong>{equipmentTypes.length}</strong>
                  <span>供工序配置下拉匹配</span>
                </article>
              </section>

              {viewer.role === 'admin' ? (
                <section className="panel">
                  <div className="panel-head">
                    <div>
                      <p className="section-kicker">{editingEq ? 'EDIT EQUIPMENT' : 'NEW EQUIPMENT'}</p>
                      <h3>{editingEq ? `编辑设备：${editingEq.code}` : '新增车间设备'}</h3>
                    </div>
                    {editingEq ? (
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={() => setEditingEq(null)}
                      >
                        取消编辑
                      </button>
                    ) : null}
                  </div>
                  <form key={editingEq?.id ?? 'new-eq'} onSubmit={handleSaveEquipment}>
                    <div className="form-grid">
                      <div className="field-group">
                        <label htmlFor="eq-code">设备编号（唯一固定）</label>
                        <input
                          id="eq-code"
                          name="code"
                          className="field-input mono"
                          required
                          maxLength={40}
                          defaultValue={editingEq?.code ?? ''}
                          readOnly={Boolean(editingEq)}
                          placeholder="如 M01"
                        />
                      </div>
                      <div className="field-group">
                        <label htmlFor="eq-name">设备名称</label>
                        <input
                          id="eq-name"
                          name="name"
                          className="field-input"
                          required
                          maxLength={100}
                          defaultValue={editingEq?.name ?? ''}
                          placeholder="如 数控车床 1 号"
                        />
                      </div>
                      <div className="field-group">
                        <label htmlFor="eq-type">设备类型（可复用或新建）</label>
                        <input
                          id="eq-type"
                          name="type"
                          list="equipment-type-suggestions"
                          className="field-input mono"
                          required
                          maxLength={40}
                          defaultValue={editingEq ? typeLabel(editingEq.type, equipmentTypes) : ''}
                          placeholder="如 数控车床"
                        />
                        <datalist id="equipment-type-suggestions">
                          {equipmentTypes.map((tp) => (
                            <option key={tp} value={typeLabel(tp, equipmentTypes)} />
                          ))}
                        </datalist>
                      </div>
                    </div>
                    <div className="actions-row">
                      <label className="checkbox-inline">
                        <input
                          type="checkbox"
                          name="enabled"
                          defaultChecked={editingEq?.enabled ?? true}
                        />
                        启用该设备参与排程
                      </label>
                      <button type="submit" className="primary-button" disabled={busy}>
                        {busy ? '保存中…' : editingEq ? '保存设备修改' : '新增设备'}
                      </button>
                    </div>
                  </form>
                </section>
              ) : null}

              <section className="panel table-panel">
                <div className="filter-bar">
                  <div className="filter-bar-left">
                    <input
                      className="search-input"
                      placeholder="按编号、名称或类型查询…"
                      value={eqKeyword}
                      onChange={(e) => setEqKeyword(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void loadEquipment(eqKeyword, eqTypeFilter, eqEnabledFilter);
                      }}
                    />
                    <select
                      className="field-select mono"
                      style={{ width: 170 }}
                      value={eqTypeFilter}
                      onChange={(e) => {
                        setEqTypeFilter(e.target.value);
                        void loadEquipment(eqKeyword, e.target.value, eqEnabledFilter);
                      }}
                    >
                      <option value="">全部设备类型</option>
                      {equipmentTypes.map((tp) => (
                        <option key={tp} value={tp}>
                          {typeLabel(tp, equipmentTypes)}
                        </option>
                      ))}
                    </select>
                    <select
                      className="field-select"
                      style={{ width: 130 }}
                      value={eqEnabledFilter}
                      onChange={(e) => {
                        setEqEnabledFilter(e.target.value);
                        void loadEquipment(eqKeyword, eqTypeFilter, e.target.value);
                      }}
                    >
                      <option value="">全部状态</option>
                      <option value="true">仅启用</option>
                      <option value="false">仅停用</option>
                    </select>
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => void loadEquipment(eqKeyword, eqTypeFilter, eqEnabledFilter)}
                    >
                      筛选
                    </button>
                  </div>
                  <span className="count-badge">{equipment.length} 台</span>
                </div>
                <div className="data-table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>设备编号</th>
                        <th>设备名称</th>
                        <th>设备类型</th>
                        <th>状态</th>
                        {viewer.role === 'admin' ? <th>操作</th> : null}
                      </tr>
                    </thead>
                    <tbody>
                      {equipment.map((eq) => (
                        <tr key={eq.id}>
                          <td className="mono">
                            <b>{eq.code}</b>
                          </td>
                          <td>{eq.name}</td>
                          <td className="mono">{typeLabel(eq.type, equipmentTypes)}</td>
                          <td>
                            <span className={`status-badge ${eq.enabled ? 'ENABLED' : 'DISABLED'}`}>
                              {eq.enabled ? '已启用' : '已停用'}
                            </span>
                          </td>
                          {viewer.role === 'admin' ? (
                            <td>
                              <button
                                type="button"
                                className="text-button"
                                onClick={() => {
                                  setEditingEq(eq);
                                  window.scrollTo({ top: 0, behavior: 'smooth' });
                                }}
                              >
                                编辑
                              </button>
                            </td>
                          ) : null}
                        </tr>
                      ))}
                      {equipment.length === 0 ? (
                        <tr>
                          <td
                            colSpan={viewer.role === 'admin' ? 5 : 4}
                            style={{ textAlign: 'center', color: '#77736b', padding: 28 }}
                          >
                            暂无匹配的设备记录。
                          </td>
                        </tr>
                      ) : null}
                    </tbody>
                  </table>
                </div>
                <Pager page={eqPage} total={eqTotal} load={n=>loadEquipment(eqKeyword,eqTypeFilter,eqEnabledFilter,n)} />
              </section>
            </>
          ) : null}

          {/* =====================================================
              3. 排程工作台（计划员，严格匹配图 6-3）
             ===================================================== */}
          {section === 'schedule' && viewer.role !== 'production_manager' ? (
            <>
              <section className="page-heading">
                <div>
                  <p className="section-kicker">SCHEDULING WORKBENCH · EDD_EFT_V1</p>
                  <h2>排程工作台</h2>
                  <p>
                    按订单交期升序排序（平局按编号），逐道为有效工序分配类型匹配的最早完工启用设备；改选输入将自动清除旧候选。
                  </p>
                </div>
                <div className="hero-actions">
                  <button
                    type="button"
                    className="primary-button"
                    disabled={busy || selectedOrderIds.length === 0}
                    onClick={() => void handleRunSchedule()}
                  >
                    {busy ? '正在计算排程…' : '运行排程'}
                  </button>
                </div>
              </section>

              <section className="kpi-grid">
                <article className="kpi-card">
                  <p>已选订单</p>
                  <strong>{scheduleMetrics.orderCount} 单</strong>
                  <span>至少选择 1 单</span>
                </article>
                <article className="kpi-card">
                  <p>有效工序总数</p>
                  <strong>{scheduleMetrics.totalOps} 道</strong>
                  <span>逐一覆盖，不可拆分</span>
                </article>
                <article className={`kpi-card ${scheduleMetrics.lateCount > 0 ? 'alert-kpi' : ''}`}>
                  <p>预计晚交订单</p>
                  <strong>{candidate ? `${scheduleMetrics.lateCount} 单` : '—'}</strong>
                  <span className={scheduleMetrics.lateCount > 0 ? 'danger' : 'good'}>
                    {candidate
                      ? scheduleMetrics.lateCount > 0
                        ? '满足硬约束，可保存并交负责人核对'
                        : '全部订单均在交期内'
                      : '运行排程后自动评估'}
                  </span>
                </article>
                <article className="kpi-card">
                  <p>排程跨度</p>
                  <strong>{scheduleMetrics.spanHours === '—' ? '—' : `${scheduleMetrics.spanHours} h`}</strong>
                  <span>{candidate ? `候选 ${formatShanghai(candidate.expiresAt)} 过期` : '候选状态：未生成'}</span>
                </article>
              </section>

              <section className="panel">
                <div className="panel-head">
                  <div>
                    <p className="section-kicker">INPUT PARAMETERS</p>
                    <h3>排程输入选择</h3>
                  </div>
                  <div className="actions-row" style={{ marginTop: 0 }}>
                    <button
                      disabled={busy} type="button"
                      className="secondary-button"
                      onClick={() => {
                        setSelectedOrderIds(
                          scheduleOrders.filter((o) => o.operations.length > 0).map((o) => o.id)
                        );
                        setCandidate(null);
                        setSaveRequestKey('');
                      }}
                    >
                      全选可用订单
                    </button>
                    <button
                      disabled={busy} type="button"
                      className="secondary-button"
                      onClick={() => {
                        setSelectedOrderIds([]);
                        setCandidate(null);
                        setSaveRequestKey('');
                      }}
                    >
                      清空选择
                    </button>
                  </div>
                </div>

                {revisionGroupId ? (
                  <div className="banner info">
                    <strong>同组版本修订模式：</strong>当前将作为原草案组（<span className="mono">{revisionGroupId.slice(0, 8)}…</span>）的新版本号保存。
                    <button
                      type="button"
                      className="text-button"
                      style={{ marginLeft: 12 }}
                      disabled={busy} onClick={() => setRevisionGroupId('')}
                    >
                      切换为新建草案组
                    </button>
                  </div>
                ) : null}

                <fieldset disabled={busy} style={{border:0,margin:0,padding:0,minWidth:0}}>
                <div className="order-pick-grid">
                  {scheduleOrders.map((o) => {
                    const checked = selectedOrderIds.includes(o.id);
                    return (
                      <label
                        key={o.id}
                        className={`order-pick-card ${checked ? 'selected' : ''}`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            const next = e.target.checked
                              ? Array.from(new Set([...selectedOrderIds, o.id]))
                              : selectedOrderIds.filter((id) => id !== o.id);
                            setSelectedOrderIds(next);
                            setCandidate(null);
                            setSaveRequestKey('');
                          }}
                        />
                        <div>
                          <strong>
                            <span className="mono">{o.code}</span> · {o.name}
                          </strong>
                          <small>
                            交期 {formatShanghai(o.due)} · {o.operations.length} 道有效工序
                          </small>
                        </div>
                      </label>
                    );
                  })}
                </div>

                <div className="form-grid" style={{ maxWidth: 420 }}>
                  <div className="field-group">
                    <label htmlFor="sched-start">排程起始时间（Asia/Shanghai）</label>
                    <input
                      id="sched-start"
                      type="datetime-local" step="any"
                      className="field-input mono"
                      value={startAtLocal}
                      onChange={(e) => {
                        setStartAtLocal(e.target.value);
                        setCandidate(null);
                        setSaveRequestKey('');
                      }}
                    />
                  </div>
                </div>
                </fieldset>
              </section>

              {candidate ? (
                <>
                  {resource && (
                    <section className="highlight-box">
                      <h3>设备资源与工序等待</h3>
                      <p>{resource.groups.map(g=>typeName(g.type)+' '+g.codes.join('、')+' 等待 '+Number(g.wait.toFixed(2))+' 小时').join('；')}</p>
                      <p>如因设备不足被驳回，可在草案记录中调整设备资源并重新排程。</p>
                    </section>
                  )}
                  <ScheduleResultsView
                    tasks={candidate.tasks}
                    lateness={candidate.lateness}
                    titlePrefix="候选排程（未保存）"
                  />

                  <section className="highlight-box">
                    <p className="section-kicker">PERSIST VERSION SNAPSHOT</p>
                    <h3 style={{ margin: '4px 0 8px', fontSize: 16 }}>保存为排程草案</h3>
                    <p style={{ margin: '0 0 14px', color: '#57534d', fontSize: 12 }}>
                      保存草案后可在草案记录中提交。选择“保存并提交审核”会保留本版输入和任务，直接送交生产负责人。
                    </p>
                    <form onSubmit={handleSaveDraft} className="actions-row" style={{ marginTop: 0 }}>
                      <input
                        className="field-input"
                        style={{ maxWidth: 380 }}
                        required
                        maxLength={100}
                        placeholder="输入草案名称（1—100字），如 12月第一批车间排程"
                        value={draftNameInput}
                        onChange={(e) => setDraftNameInput(e.target.value)}
                      />
                      <button type="submit" className="secondary-button"
                        disabled={busy || Date.parse(candidate.expiresAt) <= nowMs}>保存草案</button>
                      <button type="submit" value="submit" className="primary-button"
                        disabled={busy || Date.parse(candidate.expiresAt) <= nowMs}>保存并提交审核</button>
                    </form>
                  </section>
                </>
              ) : null}
            </>
          ) : null}

          {/* =====================================================
              4. 草案记录（计划员） / 待审草案 & 历史审核（生产负责人）
             ===================================================== */}
          {section === 'drafts' || section === 'pending' || section === 'history' ? (
            <>
              <section className="page-heading">
                <div>
                  <p className="section-kicker">
                    {section === 'pending'
                      ? 'PENDING REVIEW QUEUE'
                      : section === 'history'
                      ? 'REVIEW HISTORY'
                      : 'DRAFT VERSIONS & REVIEWS'}
                  </p>
                  <h2>
                    {section === 'pending'
                      ? '待审核排程草案'
                      : section === 'history'
                      ? '历史审核记录'
                      : '草案版本与审核结果'}
                  </h2>
                  <p>
                    {section === 'pending'
                      ? '核对已提交版本的工时、交期、人员物料及实际在制安排，任务与甘特图始终保持只读。'
                      : section === 'history'
                      ? '查阅已通过与已驳回的历史固定版本、输入快照及最终审核意见。'
                      : '草案被驳回后，打开最新版本，选择“调整设备资源并重新排程”。' + (viewer.role === 'admin' ? '管理员可提交任意草稿。' : '计划员可提交本人草稿。')}
                  </p>
                </div>
                {activeDetail ? (
                  <div className="hero-actions">
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => {
                        setActiveDetail(null);
                        clearAlerts();
                      }}
                    >
                      ← 返回列表
                    </button>
                  </div>
                ) : null}
              </section>

              {!activeDetail ? (
                <section className="panel table-panel">
                  <div className="filter-bar">
                    <div className="filter-bar-left">
                      <input
                        className="search-input"
                        placeholder="按草案名称或编制者姓名搜索…"
                        value={draftNameQuery}
                        onChange={(e) => setDraftNameQuery(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void loadDrafts(section);
                        }}
                      />
                      {section === 'pending' ? (
                        <>
                          <input
                            type="datetime-local" step="any"
                            className="field-input mono"
                            style={{ width: 195 }}
                            aria-label="提交起始时间"
                            value={submittedFrom}
                            onChange={(e) => setSubmittedFrom(e.target.value)}
                          />
                          <input
                            type="datetime-local" step="any"
                            className="field-input mono"
                            style={{ width: 195 }}
                            aria-label="提交截止时间"
                            value={submittedTo}
                            onChange={(e) => setSubmittedTo(e.target.value)}
                          />
                        </>
                      ) : null}
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={() => void loadDrafts(section)}
                      >
                        查询
                      </button>
                    </div>
                    {section === 'drafts' ? (
                      <div className="filter-chips" role="group" aria-label="状态筛选">
                        {[
                          ['', '全部'],
                          ['DRAFT', '草稿'],
                          ['PENDING', '待审核'],
                          ['APPROVED', '已通过'],
                          ['REJECTED', '已驳回'],
                        ].map(([val, label]) => (
                          <button
                            key={val || 'all'}
                            type="button"
                            className={draftStatusFilter === val ? 'active' : ''}
                            onClick={() => setDraftStatusFilter(val)}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    ) : (
                      <span className="count-badge">{draftTotal} 条</span>
                    )}
                  </div>

                  <div className="data-table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>草案名称</th>
                          <th>版本</th>
                          <th>编制者</th>
                          <th>工序任务</th>
                          <th>状态</th>
                          <th>{section === 'pending' ? '提交时间' : '创建时间'}</th>
                          <th>审核结论</th>
                          <th>操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {draftList.map((d) => (
                          <tr key={d.id}>
                            <td>
                              <b>{d.name}</b>
                            </td>
                            <td className="mono">V{d.version}</td>
                            <td>{d.authorName}</td>
                            <td className="mono">{d.taskCount} 道</td>
                            <td>
                              <span className={`status-badge ${d.status}`}>
                                {STATUS_LABELS[d.status]}
                              </span>
                            </td>
                            <td className="mono">
                              {formatShanghai(section === 'pending' ? d.submittedAt : d.createdAt)}
                            </td>
                            <td>
                              {d.reviewSummary
                                ? `${d.reviewSummary.reviewerName} · ${formatShanghai(d.reviewSummary.reviewedAt)}`
                                : '—'}
                            </td>
                            <td>
                              <button
                                type="button"
                                className="text-button"
                                onClick={() => void openDraftDetail(d.id)}
                              >
                                {section === 'pending' ? '进入审核 →' : section === 'history' ? '详情与版本对比' : d.status==='REJECTED' ? '查看驳回意见与资源调整' : '查看详情'}
                              </button>
                            </td>
                          </tr>
                        ))}
                        {draftList.length === 0 ? (
                          <tr>
                            <td colSpan={8} style={{ textAlign: 'center', color: '#77736b', padding: 28 }}>
                              {section === 'pending'
                                ? '当前暂无待审核排程草案。'
                                : '当前没有符合条件的草案版本。'}
                            </td>
                          </tr>
                        ) : null}
                      </tbody>
                    </table>
                  </div>
                <Pager page={draftPage} total={draftTotal} load={n=>loadDrafts(section,n)} />
                </section>
              ) : (
                /* 草案详情 / 审核详情视图（严格对齐图 6-4） */
                <>
                  {canOptimize && metrics && (
                    <section ref={backupBanner} className="backup-banner">
                      <div>
                        <strong>V{activeDetail.version} 已驳回 · {preview ? '核对新版本' : '设备资源调整提醒'}</strong>
                        <p>{suggestion} 保留原订单、交期和开工时间 {copySelection(activeDetail.input).localStart.replace('T',' ')}。</p>
                        {activeDetail.review && <p>驳回意见：{activeDetail.review.opinion}</p>}
                        {nextMetrics && <p>新增设备：{nextMetrics.equipment.filter(e=>!metrics.equipment.some(x=>x.id===e.id)).map(e=>e.code+' '+typeName(e.type)).join('、')}。累计工序等待 {Number(metrics.totalWait.toFixed(2))} → {Number(nextMetrics.totalWait.toFixed(2))} 小时，晚交 {metrics.late} → {nextMetrics.late} 单，累计晚交 {Number(metrics.hours.toFixed(2))} → {Number(nextMetrics.hours.toFixed(2))} 小时。</p>}
                      </div>
                      {section !== 'drafts' ? backupAction : preview && Date.parse(preview.expiresAt) > nowMs ? (
                        <button type="button" className="primary-button" disabled={busy}
                          onClick={() => void resubmitRevision(activeDetail)}>保存 V{activeDetail.version+1} 并重新提交审核</button>
                      ) : null}
                    </section>
                  )}
                  {preview && <ScheduleResultsView tasks={preview.tasks} lateness={preview.lateness} titlePrefix="新版本预览（未提交）" />}
                  <section className="kpi-grid">
                    <article className="kpi-card">
                      <p>当前状态</p>
                      <strong>{STATUS_LABELS[activeDetail.status]}</strong>
                      <span>任务与输入快照只读</span>
                    </article>
                    <article className="kpi-card">
                      <p>版本与编制者</p>
                      <strong>
                        V{activeDetail.version} · {activeDetail.authorName}
                      </strong>
                      <span>
                        {activeDetail.submittedAt
                          ? `提交于 ${formatShanghai(activeDetail.submittedAt)}`
                          : `创建于 ${formatShanghai(activeDetail.createdAt)}`}
                      </span>
                    </article>
                    <article className="kpi-card">
                      <p>任务工序数</p>
                      <strong>{activeDetail.tasks.length} 道</strong>
                      <span>覆盖 {activeDetail.input.orders.length} 个订单</span>
                    </article>
                    <article
                      className={`kpi-card ${activeDetail.lateness.length > 0 ? 'alert-kpi' : ''}`}
                    >
                      <p>晚交提醒</p>
                      <strong>
                        {activeDetail.lateness.length > 0
                          ? `${activeDetail.lateness.length} 单晚交`
                          : '无晚交'}
                      </strong>
                      <span className={activeDetail.lateness.length > 0 ? 'danger' : 'good'}>
                        {activeDetail.lateness.length > 0
                          ? activeDetail.lateness[0].message
                          : '全部订单预计按期完成'}
                      </span>
                    </article>
                  </section>

                  {activeDetail.comparison && <VersionComparison rows={activeDetail.comparison}/>}
                  {metrics && <section className="highlight-box">
                    <h3>设备资源与工序等待</h3>
                    <p>{metrics.groups.map(g=>typeName(g.type)+' '+g.codes.join('、')+' 等待 '+Number(g.wait.toFixed(2))+' 小时').join('；')}</p>
                    {section==='pending' && activeDetail.status==='PENDING' && <p>{suggestion} 如需调整设备资源，请填写意见并驳回重编。</p>}
                  </section>}
                  <section className="panel">
                    <div className="panel-head">
                      <div>
                        <p className="section-kicker">IMMUTABLE DRAFT VERSION</p>
                        <h3>
                          {activeDetail.name} · V{activeDetail.version}{' '}
                          <span className={`status-badge ${activeDetail.status}`}>
                            {STATUS_LABELS[activeDetail.status]}
                          </span>
                        </h3>
                      </div>
                      <span className="mono" style={{ fontSize: 11, color: '#77736b' }}>
                        组编号 {activeDetail.groupId.slice(0, 8)} · 版本编号 {activeDetail.id.slice(0, 8)}
                      </span>
                    </div>

                    <div className="banner info" style={{ marginBottom: 0 }}>
                      <strong>线下核对与一致性说明：</strong>
                      系统已对本版本执行工序覆盖、先后序、设备类型匹配及同设备不重叠校验；人员物料、班次停机与实际在制安排由生产负责人线下核对，审核通过后线下安排下发执行。
                    </div>

                    <details className="snapshot-details">
                      <summary>展开查看计算时输入依据快照（只读）</summary>
                      <div className="snapshot-body">
                        <p>
                          <strong>排程起始时间：</strong>
                          <span className="mono">{formatShanghai(activeDetail.input.start)}</span> ·{' '}
                          <strong>规则：</strong>
                          <span className="mono">{activeDetail.input.ruleId}</span>
                        </p>
                        {activeDetail.input.orders.map((o) => (
                          <div key={o.id} style={{ marginBottom: 8 }}>
                            <strong className="mono">{o.code}</strong> {o.name}（交期{' '}
                            <span className="mono">{formatShanghai(o.due)}</span>）：
                            {o.operations
                              .map(
                                (p) =>
                                  `${p.sequence}. ${p.name} [${typeName(p.type)} / ${formatHoursCompact(p.hours)}h]`
                              )
                              .join('；')}
                          </div>
                        ))}
                        <p style={{ marginBottom: 0 }}>
                          <strong>候选启用设备集合：</strong>
                          {activeDetail.input.equipment
                            .map((e) => `${e.code} ${e.name}(${typeName(e.type)})`)
                            .join('；')}
                        </p>
                      </div>
                    </details>

                    {viewer.role !== 'production_manager' && (section === 'drafts' || !canOptimize) ? (
                      <div className="actions-row">
                        {(activeDetail.authorId === viewer.id || viewer.role === 'admin') && activeDetail.status === 'DRAFT' ? (
                          <button
                            type="button"
                            className="primary-button"
                            disabled={busy}
                            onClick={() => void handleSubmitDraft(activeDetail.id)}
                          >
                            {busy ? '正在校验并提交…' : '提交审核'}
                          </button>
                        ) : null}
                        {section === 'drafts' ? (
                          canOptimize && (!preview || Date.parse(preview.expiresAt)<=nowMs) ? (
                            <button ref={backupButton} type="button" className="primary-button"
                              disabled={busy} onClick={()=>void chooseResources(activeDetail)}>
                              {preview ? '预览已过期，重新调整设备资源' : '调整设备资源并重新排程'}
                            </button>
                          ) : activeDetail.hasNewer && activeDetail.status==='REJECTED' ? <span>已有新版本，请查看最新草案。</span> : null
                        ) : (
                          <button
                            type="button"
                            className="secondary-button"
                            disabled={busy}
                            onClick={() => handleCopyDraftToSchedule(activeDetail)}
                          >
                            复制输入并重新排程
                            {(activeDetail.authorId === viewer.id || viewer.role === 'admin') ? '（同组新版本）' : '（新建草案组）'}
                          </button>
                        )}
                      </div>
                    ) : null}
                  </section>

                  <ScheduleResultsView
                    tasks={activeDetail.tasks}
                    lateness={activeDetail.lateness}
                    titlePrefix={`V${activeDetail.version} 只读`}
                  />

                  {section === 'pending' && viewer.role !== 'planner' && activeDetail.status === 'PENDING' ? (
                    <section className="highlight-box">
                      <p className="section-kicker">SINGLE-STAGE REVIEW DECISION</p>
                      <h3 style={{ margin: '4px 0 8px', fontSize: 16 }}>审核处理</h3>
                      <p style={{ margin: '0 0 12px', color: '#57534d', fontSize: 12 }}>
                        通过前系统将复核当前关键基础数据（交期、工序与候选设备）；若关键数据已变化将阻止通过，您仍可填写原因后选择驳回。
                      </p>
                      <div className="field-group">
                        {metrics && <button type="button" className="text-button" disabled={busy}
                          onClick={()=>setReviewOpinion(metrics.late
                            ? '预计晚交 '+metrics.late+' 单。'+suggestion+'请核对设备资源并重新排程。'
                            : '已核对设备资源及工序排程，预计全部按期完成。')}>
                          {metrics.late ? '填入驳回建议' : '填入复核意见'}
                        </button>}
                        <label htmlFor="review-opinion">审核意见（必填，1—1000字）</label>
                        <textarea
                          id="review-opinion"
                          className="field-textarea"
                          maxLength={1000}
                          placeholder="请输入审核意见或驳回重编说明…"
                          value={reviewOpinion}
                          onChange={(e) => setReviewOpinion(e.target.value)}
                        />
                      </div>
                      <div className="actions-row">
                        <button
                          type="button"
                          className="reject-button"
                          disabled={busy || !reviewOpinion.trim()}
                          onClick={() => void handleReviewDecision('REJECTED')}
                        >
                          {busy ? '处理中…' : '驳回重编'}
                        </button>
                        <button
                          type="button"
                          className="approve-button"
                          disabled={busy || !reviewOpinion.trim()}
                          onClick={() => void handleReviewDecision('APPROVED')}
                        >
                          {busy ? '核验并提交…' : '审核通过'}
                        </button>
                      </div>
                    </section>
                  ) : null}

                  {activeDetail.review ? (
                    <section className={`review-record-box ${activeDetail.review.decision}`}>
                      <p className="section-kicker">FINAL REVIEW RECORD（永久只读）</p>
                      <h3 style={{ margin: '6px 0 8px', fontSize: 16 }}>
                        最终决定：{STATUS_LABELS[activeDetail.review.decision]} · 审核人：
                        {activeDetail.review.reviewerName}
                      </h3>
                      <p style={{ margin: '0 0 6px', fontSize: 12, color: '#57534d' }}>
                        审核时间：
                        <span className="mono">{formatShanghai(activeDetail.review.reviewedAt)}</span>
                      </p>
                      <p style={{ margin: 0, fontSize: 13, lineHeight: 1.7 }}>
                        <strong>审核意见：</strong>
                        {activeDetail.review.opinion}
                      </p>
                    </section>
                  ) : null}
                </>
              )}
            </>
          ) : null}

          {/* =====================================================
              5. 业务账号管理（管理员，左右分栏）
             ===================================================== */}
          {section === 'users' && viewer.role === 'admin' ? (
            <>
              <section className="page-heading">
                <div>
                  <p className="section-kicker">ACCOUNT &amp; ACCESS CONTROL</p>
                  <h2>业务账号管理</h2>
                  <p>
                    管理员统一创建计划员与生产负责人账号并管理启停状态；停用账号后将立即递增认证版本并撤销既有会话。
                  </p>
                </div>
              </section>

              <section className="panel">
                <div className="panel-head">
                  <div>
                    <p className="section-kicker">ROLE DIRECTORY</p>
                    <h3>账号创建与状态维护</h3>
                  </div>
                  <span className="count-badge">{userTotal}</span>
                </div>

                <div className="account-layout">
                  <form className="account-form" onSubmit={handleCreateUser}>
                    <h4>创建业务账号</h4>
                    <div className="field-group">
                      <label htmlFor="u-username">账号名（3—40位小写字母/数字/下划线/连字符）</label>
                      <input
                        id="u-username"
                        name="username"
                        className="field-input mono"
                        required
                        minLength={3}
                        maxLength={40}
                        placeholder="例如 planner02"
                      />
                    </div>
                    <div className="field-group">
                      <label htmlFor="u-name">用户姓名</label>
                      <input
                        id="u-name"
                        name="name"
                        className="field-input"
                        required
                        maxLength={100}
                        placeholder="如 李计划"
                      />
                    </div>
                    <div className="field-group">
                      <label htmlFor="u-role">固定业务角色</label>
                      <select id="u-role" name="role" className="field-select" defaultValue="planner">
                        <option value="planner">计划员</option>
                        <option value="production_manager">生产负责人</option>
                      </select>
                    </div>
                    <div className="field-group">
                      <label htmlFor="u-pwd">初始密码（8—64字符）</label>
                      <input
                        id="u-pwd"
                        name="password"
                        type="password"
                        className="field-input"
                        required
                        minLength={8}
                        maxLength={64}
                        placeholder="请输入初始密码"
                      />
                    </div>
                    <button type="submit" className="primary-button" disabled={busy}>
                      {busy ? '正在创建…' : '创建业务账号'}
                    </button>
                  </form>

                  <div className="account-list">
                    <div className="actions-row" style={{ marginTop: 0, marginBottom: 6 }}>
                      <input
                        className="search-input"
                        placeholder="按账号名或姓名筛选…"
                        value={userKeyword}
                        onChange={(e) => setUserKeyword(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void loadUsers(userKeyword);
                        }}
                      />
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={() => void loadUsers(userKeyword)}
                      >
                        搜索
                      </button>
                    </div>

                    {users.map((u) => {
                      const isLocked = Boolean(u.lockedUntil && Date.parse(u.lockedUntil) > nowMs);
                      return (
                        <article className="account-card" key={u.id}>
                          <span className="account-avatar">{u.name.slice(0, 1)}</span>
                          <div>
                            <b>
                              {u.name} · <span className="mono">@{u.username}</span>
                            </b>
                            <small>
                              {ROLE_LABELS[u.role]}
                              {isLocked ? ' · 登录锁定中' : ''}
                            </small>
                          </div>
                          <span className={`status-badge ${u.enabled ? 'ENABLED' : 'DISABLED'}`}>
                            {u.enabled ? '已启用' : '已停用'}
                          </span>
                          <div>
                            {u.role !== 'admin' ? (
                              <button
                                type="button"
                                className={u.enabled ? 'reject-button' : 'secondary-button'}
                                disabled={busy}
                                onClick={() => void handleToggleUserEnabled(u)}
                              >
                                {u.enabled ? '停用' : '启用'}
                              </button>
                            ) : (
                              <span style={{ fontSize: 11, color: '#77736b' }}>系统保留</span>
                            )}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                  <Pager page={userPage} total={userTotal} load={n=>loadUsers(userKeyword,n)} />
                </div>
              </section>
            </>
          ) : null}
        </div>

        <footer className="workspace-footer">
          <span>面向离散制造企业的订单协同与生产排程信息系统</span>
          <span>单车间确定性排程（EDD_EFT_V1） · 固定版本快照 · 单级人工审核</span>
        </footer>
      </section>

      {/* 修改本人密码弹窗（顶栏统一入口） */}
      {options && activeDetail && metrics && (
        <dialog className="backup-dialog resource-dialog" ref={picker} aria-labelledby="resource-title"
          onClose={()=>setOptions(null)} onCancel={()=>setOptions(null)}>
          <h2 id="resource-title">调整设备资源</h2>
          <p>{activeDetail.name} · V{activeDetail.version}　开工时间 {formatShanghai(activeDetail.input.start)}</p>
          <p>{suggestion} 等待时间按原版各订单累计，增添设备不保证减少晚交。</p>
          {metrics.groups.map(group=>{
            const devices=options.filter(e=>e.type===group.type);
            return <section key={group.type} className="resource-choice">
              <strong>{typeName(group.type)} · 等待 {Number(group.wait.toFixed(2))} 小时</strong>
              <span>原版可用：{group.codes.join('、')}</span>
              {!devices.length && <span>暂无备用设备</span>}
              {devices.map(e=><label key={e.id}>
                <input type="checkbox" checked={chosen.includes(e.id)} disabled={e.enabled}
                  onChange={event=>setChosen(event.target.checked ? [...chosen,e.id] : chosen.filter(id=>id!==e.id))}/>
                {e.code} · {e.name}{e.enabled ? '（已启用，自动纳入）' : ''}
              </label>)}
            </section>;
          })}
          <p role="note">{options.length ? '可多选。确认后将启用所选设备，影响当前工作区后续排程。原版本保留，新版本需另行提交。' : '当前没有匹配的备用设备，请联系管理员核对设备配置。'}</p>
          <div>
            <button type="button" className="primary-button" disabled={busy || !chosen.length}
              onClick={()=>void enableBackup(activeDetail)}>确认调整并重新排程（{chosen.length} 台）</button>
            <button type="button" className="secondary-button" onClick={()=>setOptions(null)}>取消</button>
          </div>
        </dialog>
      )}
      {promptBackup && backupAction && metrics && (
        <dialog ref={backupDialog} className="backup-dialog" aria-labelledby="backup-title"
          onCancel={() => setPromptBackup(false)}
          onClose={() => setPromptBackup(false)}>
          <h2 id="backup-title">草案已驳回 · 设备资源调整提醒</h2>
          <p>{suggestion} 预计晚交 {metrics.late} 单。</p>
          <p>可在草案记录中选择与工序匹配的备用设备，保持原开工时间重排，核对后再提交。</p>
          <div>
            {backupAction}
            <button type="button" className="secondary-button" onClick={() => {
              setPromptBackup(false);
              backupBanner.current?.scrollIntoView({block: 'center'});
            }}>稍后处理</button>
          </div>
        </dialog>
      )}
      {pwdModalOpen ? (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !busy) setPwdModalOpen(false);
          }}
        >
          <section className="modal" role="dialog" aria-modal="true" aria-labelledby="pwd-modal-title">
            <div className="modal-head">
              <div>
                <p className="section-kicker">SECURITY SETTINGS</p>
                <h3 id="pwd-modal-title">修改本人密码</h3>
              </div>
              <button
                type="button"
                className="icon-button"
                disabled={busy}
                aria-label="关闭"
                onClick={() => setPwdModalOpen(false)}
              >
                ×
              </button>
            </div>
            <p style={{ margin: '0 0 16px', color: '#57534d', fontSize: 12, lineHeight: 1.6 }}>
              修改成功后将递增认证版本并撤销全部既有会话，系统会自动返回登录页要求使用新密码重新登录。
            </p>
            <form className="auth-form" onSubmit={handleChangePassword}>
              <label>
                <span>原密码</span>
                <input name="oldPassword" type="password" required autoComplete="current-password" />
              </label>
              <label>
                <span>新密码（8—64字符）</span>
                <input
                  name="newPassword"
                  type="password"
                  required
                  minLength={8}
                  maxLength={64}
                  autoComplete="new-password"
                />
              </label>
              <label>
                <span>再次输入新密码</span>
                <input
                  name="confirmPassword"
                  type="password"
                  required
                  minLength={8}
                  maxLength={64}
                  autoComplete="new-password"
                />
              </label>
              {pwdError ? (
                <p className="auth-error" role="alert">
                  {pwdError}
                </p>
              ) : null}
              <div className="actions-row" style={{ justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="secondary-button"
                  disabled={busy}
                  onClick={() => setPwdModalOpen(false)}
                >
                  取消
                </button>
                <button type="submit" className="primary-button" disabled={busy}>
                  {busy ? '正在保存…' : '保存并重新登录'}
                </button>
              </div>
            </form>
          </section>
        </div>
      ) : null}

      {toast ? (
        <div className="toast" role="status">
          ✓ {toast}
        </div>
      ) : null}
    </main>
  );
}
