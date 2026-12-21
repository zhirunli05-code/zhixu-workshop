import { typeName } from './equipment-types';

export type Role = 'admin' | 'planner' | 'production_manager';
export type DraftStatus = 'DRAFT' | 'PENDING' | 'APPROVED' | 'REJECTED';
export type ReviewDecision = 'APPROVED' | 'REJECTED';

export interface UserDTO {
  id: string;
  username: string;
  name: string;
  role: Role;
  enabled: boolean;
  lockedUntil?: string | null;
  createdAt?: string;
}

export interface OperationDTO {
  id: string;
  orderId?: string;
  name: string;
  sequence: number;
  type: string;
  hours: string; // normalized 4-decimal string e.g. "2.0000" or numeric string
  isActive?: boolean;
}

export interface OrderDTO {
  id: string;
  code: string;
  name: string;
  due: string; // ISO-8601 UTC string
  updatedAt?: string;
  operations: OperationDTO[];
}

export interface EquipmentDTO {
  id: string;
  code: string;
  name: string;
  type: string;
  enabled: boolean;
}

export interface SchedulingInput {
  schemaVersion: 1;
  ruleId: 'EDD_EFT_V1';
  timezone: 'Asia/Shanghai';
  start: string; // ISO-8601 string
  orderIds: string[];
  orders: OrderDTO[];
  equipment: EquipmentDTO[];
}

export interface TaskDTO {
  taskId?: string;
  operationId: string;
  orderId: string;
  orderCode: string;
  orderName: string;
  operationName: string;
  equipmentId: string;
  equipmentCode: string;
  equipmentName: string;
  start: number; // epoch ms
  end: number;   // epoch ms
  startAt: string; // ISO string
  endAt: string;   // ISO string
  hours: string;
}

export interface LatenessWarning {
  orderId: string;
  orderCode: string;
  orderName: string;
  dueAt: string;
  finishAt: string;
  lateHours: number;
  message: string;
}

export interface CandidateDTO {
  revisionOf?: {groupId:string;version:number};
  candidateId: string;
  ownerId: string;
  createdAt: string;
  expiresAt: string;
  input: SchedulingInput;
  tasks: TaskDTO[];
  warnings: string[];
  lateness: LatenessWarning[];
}

export interface ReviewDTO {
  reviewId: string;
  draftId: string;
  reviewerId: string;
  reviewerName: string;
  decision: ReviewDecision;
  opinion: string;
  reviewedAt: string;
}

export interface DraftDTO {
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
  input: SchedulingInput;
  tasks: TaskDTO[];
  lateness: LatenessWarning[];
  review: ReviewDTO | null;
}

export const ROLE_LABELS: Record<Role, string> = {
  admin: '管理员',
  planner: '计划员',
  production_manager: '生产负责人',
};

export const STATUS_LABELS: Record<DraftStatus, string> = {
  DRAFT: '草稿',
  PENDING: '待审核',
  APPROVED: '已通过',
  REJECTED: '已驳回',
};

export class SchedulingValidationError extends Error {
  fieldErrors: Record<string, string>;
  constructor(message: string, fieldErrors: Record<string, string> = {}) {
    super(message);
    this.name = 'SchedulingValidationError';
    this.fieldErrors = fieldErrors;
  }
}

/**
 * 将十进制工时字符串无损规范化为 4 位小数字符串并校验 > 0、<= 99999999.9999
 * 因 1 小时 = 3,600,000 ms，最小单位 0.0001 小时恰好等于 360 整数毫秒，完全避免浮点误差。
 */
export function normalizeDurationHours(raw: string | number): string {
  const str = typeof raw === 'number' ? raw.toString() : String(raw ?? '').trim();
  if (!/^\d+(\.\d{1,4})?$/.test(str)) {
    throw new SchedulingValidationError('加工总时长须为大于 0 且最多 4 位小数的正数', {
      durationHours: '请输入大于 0 且最多 4 位小数的工时',
    });
  }
  const [intRaw, fracRaw = ''] = str.split('.');
  if (intRaw.length > 8) {
    throw new SchedulingValidationError('加工总时长超出上限（最大 99999999.9999 小时）', {
      durationHours: '工时数值过大',
    });
  }
  const intPart = BigInt(intRaw);
  const frac4 = BigInt(fracRaw.padEnd(4, '0'));
  if (intPart === BigInt(0) && frac4 === BigInt(0)) {
    throw new SchedulingValidationError('加工总时长必须大于 0', {
      durationHours: '工时必须大于 0',
    });
  }
  const normalizedInt = intPart.toString();
  const normalizedFrac = frac4.toString().padStart(4, '0');
  return `${normalizedInt}.${normalizedFrac}`;
}

export function durationHoursToMillis(raw: string | number): number {
  const norm = normalizeDurationHours(raw);
  const [intStr, fracStr] = norm.split('.');
  const ms = BigInt(intStr) * BigInt(3_600_000) + BigInt(fracStr) * BigInt(360);
  if (ms > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new SchedulingValidationError('加工总时长换算毫秒超出安全整数范围');
  }
  return Number(ms);
}

export function formatHoursCompact(raw: string | number): string {
  const norm = normalizeDurationHours(raw);
  return norm.replace(/\.?0+$/, '');
}

export function parseIsoTimestamp(raw: string, fieldName = 'timestamp'): number {
  const s = String(raw ?? '').trim();
  if (!s) {
    throw new SchedulingValidationError('时间不能为空', { [fieldName]: '请输入有效时间' });
  }
  const parts = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:0\d|1[0-3]):[0-5]\d|[+-]14:00)$/.exec(s);
  const ms = Date.parse(s);
  if (!parts || !Number.isFinite(ms) || new Date(s.slice(0, 10) + 'T00:00:00Z').toISOString().slice(0,10) !== s.slice(0,10)) {
    throw new SchedulingValidationError('请提供有效日期、时间和时区', { [fieldName]: '日期或时区无效' });
  }

  return ms;
}

/**
 * 生成规范化关键字段集合 criticalInput（不含订单/工序/设备名称，用于一致性复核）
 */
export function buildCriticalInput(input: SchedulingInput) {
  return {
    start: new Date(parseIsoTimestamp(input.start, 'startAt')).toISOString(),
    orders: [...input.orders]
      .map((o) => ({
        id: o.id,
        code: o.code,
        due: new Date(parseIsoTimestamp(o.due, 'dueAt')).toISOString(),
        operations: [...o.operations]
          .filter((p) => p.isActive !== false)
          .map((p) => ({
            id: p.id,
            orderId: o.id,
            sequence: p.sequence,
            type: p.type,
            hours: normalizeDurationHours(p.hours),
          }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    equipment: [...input.equipment]
      .filter((e) => e.enabled)
      .map((e) => ({
        id: e.id,
        code: e.code,
        type: e.type,
        enabled: e.enabled,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}

export function criticalInputEqual(a: SchedulingInput, b: SchedulingInput): boolean {
  return JSON.stringify(buildCriticalInput(a)) === JSON.stringify(buildCriticalInput(b));
}

/**
 * 比较快照输入与当前基础数据：
 * - 关键字段或候选集合变化 -> stale: true（须重算）
 * - 仅订单/工序/设备名称变化 -> stale: false, nameWarnings: [...]（提示并沿用计算时名称）
 */
export function compareInputChanges(
  snapshot: SchedulingInput,
  current: SchedulingInput
): { stale: boolean; nameWarnings: string[] } {
  if (!criticalInputEqual(snapshot, current)) {
    return { stale: true, nameWarnings: [] };
  }
  const warnings: string[] = [];
  const curOrderMap = new Map(current.orders.map((o) => [o.id, o]));
  const curEqMap = new Map(current.equipment.map((e) => [e.id, e]));

  for (const so of snapshot.orders) {
    const co = curOrderMap.get(so.id);
    if (co && co.name !== so.name) {
      warnings.push(`订单 ${so.code} 名称已由“${so.name}”变更为“${co.name}”，本版本沿用计算时名称`);
    }
    if (co) {
      const curOpMap = new Map(co.operations.map((p) => [p.id, p]));
      for (const sp of so.operations) {
        const cp = curOpMap.get(sp.id);
        if (cp && cp.name !== sp.name) {
          warnings.push(`订单 ${so.code} 工序“${sp.name}”名称已变更为“${cp.name}”，本版本沿用计算时名称`);
        }
      }
    }
  }
  for (const se of snapshot.equipment) {
    const ce = curEqMap.get(se.id);
    if (ce && ce.name !== se.name) {
      warnings.push(`设备 ${se.code} 名称已由“${se.name}”变更为“${ce.name}”，本版本沿用计算时名称`);
    }
  }
  return { stale: false, nameWarnings: warnings };
}

/**
 * 校验排程输入完整性（对应 UC15 / SchedulingService.validateInput）
 */
export function validateInput(input: SchedulingInput): void {
  parseIsoTimestamp(input.start, 'startAt');
  if (!input.orders.length) {
    throw new SchedulingValidationError('请至少选择一个订单参与排程', {
      orderIds: '至少选择一个订单',
    });
  }
  const orderIdSet = new Set<string>();
  const enabledByType = new Map<string, EquipmentDTO[]>();
  for (const eq of input.equipment) {
    if (!eq.enabled) continue;
    const list = enabledByType.get(eq.type) ?? [];
    list.push(eq);
    enabledByType.set(eq.type, list);
  }

  for (const o of input.orders) {
    if (orderIdSet.has(o.id)) {
      throw new SchedulingValidationError(`所选订单包含重复编号：${o.code}`, {
        orderIds: `订单 ${o.code} 重复选择`,
      });
    }
    orderIdSet.add(o.id);
    parseIsoTimestamp(o.due, 'dueAt');

    const activeOps = o.operations.filter((p) => p.isActive !== false);
    if (!activeOps.length) {
      throw new SchedulingValidationError(`订单 ${o.code}（${o.name}）尚未配置有效工序`, {
        orderIds: `订单 ${o.code} 缺少有效工序`,
      });
    }
    const seqSet = new Set<number>();
    const opIdSet = new Set<string>();
    for (const op of activeOps) {
      if (!Number.isInteger(op.sequence) || op.sequence < 1 || seqSet.has(op.sequence)) {
        throw new SchedulingValidationError(`订单 ${o.code} 存在无效或重复的工序序号：${op.sequence}`, {
          operations: `订单 ${o.code} 工序序号 ${op.sequence} 冲突`,
        });
      }
      seqSet.add(op.sequence);
      if (opIdSet.has(op.id)) {
        throw new SchedulingValidationError(`订单 ${o.code} 存在重复工序标识`, {
          operations: `工序重复`,
        });
      }
      opIdSet.add(op.id);
      durationHoursToMillis(op.hours);
      const candidates = enabledByType.get(op.type) ?? [];
      if (!candidates.length) {
        throw new SchedulingValidationError(
          `订单 ${o.code} 的工序“${op.name}”所需设备类型 ${typeName(op.type)} 没有可用启用设备`,
          { equipment: `缺少类型为 ${typeName(op.type)} 的启用设备` }
        );
      }
    }
  }
}

/**
 * 校验任务集合全部硬约束（对应 UC16 / SchedulingService.validateTasks）
 */
export function validateTasks(input: SchedulingInput, tasks: TaskDTO[]): void {
  const startMs = parseIsoTimestamp(input.start, 'startAt');
  const activeOpMap = new Map<string, { order: OrderDTO; op: OperationDTO }>();
  for (const o of input.orders) {
    for (const op of o.operations) {
      if (op.isActive !== false) {
        activeOpMap.set(op.id, { order: o, op });
      }
    }
  }
  const eqMap = new Map(input.equipment.filter((e) => e.enabled).map((e) => [e.id, e]));

  if (!activeOpMap.size || tasks.length !== activeOpMap.size) {
    throw new SchedulingValidationError(
      `排程任务数（${tasks.length}）与输入有效工序数（${activeOpMap.size}）不一致，必须逐一覆盖`
    );
  }

  const seenOpIds = new Set<string>();
  const taskByOp = new Map<string, TaskDTO>();
  const tasksByEq = new Map<string, TaskDTO[]>();

  for (const t of tasks) {
    const entry = activeOpMap.get(t.operationId);
    if (!entry) {
      throw new SchedulingValidationError(`任务引用了不在输入快照内的工序：${t.operationId}`);
    }
    if (seenOpIds.has(t.operationId)) {
      throw new SchedulingValidationError(`工序 ${entry.op.name} 出现重复排程任务`);
    }
    seenOpIds.add(t.operationId);

    if (t.orderId !== entry.order.id) {
      throw new SchedulingValidationError(`任务所属订单与来源工序不一致`);
    }
    const eq = eqMap.get(t.equipmentId);
    if (!eq || !eq.enabled) {
      throw new SchedulingValidationError(`任务分配的设备不在本版本启用候选集合中`);
    }
    if (eq.type !== entry.op.type) {
      throw new SchedulingValidationError(
        `工序“${entry.op.name}”要求设备类型 ${typeName(entry.op.type)}，与设备 ${eq.code}（${typeName(eq.type)}）不匹配`
      );
    }
    const expectedMs = durationHoursToMillis(entry.op.hours);
    if (
      !Number.isFinite(t.start) ||
      !Number.isFinite(t.end) ||
      Date.parse(t.startAt) !== t.start || Date.parse(t.endAt) !== t.end ||
      durationHoursToMillis(t.hours) !== expectedMs ||
      t.start < startMs ||
      t.end <= t.start ||
      t.end - t.start !== expectedMs
    ) {
      throw new SchedulingValidationError(
        `工序“${entry.op.name}”起止时间或加工时长与快照不符`
      );
    }

    taskByOp.set(t.operationId, t);
    const list = tasksByEq.get(eq.id) ?? [];
    list.push(t);
    tasksByEq.set(eq.id, list);
  }

  // 同订单工序先后顺序检查
  for (const o of input.orders) {
    const sortedOps = [...o.operations]
      .filter((p) => p.isActive !== false)
      .sort((a, b) => a.sequence - b.sequence);
    let prevEnd = startMs;
    for (const op of sortedOps) {
      const t = taskByOp.get(op.id);
      if (!t || t.start < prevEnd) {
        throw new SchedulingValidationError(`订单 ${o.code} 工序“${op.name}”违反同订单先后顺序约束`);
      }
      prevEnd = t.end;
    }
  }

  // 同设备区间 [start, end) 不重叠检查
  for (const [eqId, list] of tasksByEq.entries()) {
    const sorted = [...list].sort((a, b) => a.start - b.start || a.end - b.end);
    let prevEnd = -Infinity;
    for (const t of sorted) {
      if (t.start < prevEnd) {
        const eq = eqMap.get(eqId);
        throw new SchedulingValidationError(`设备 ${eq?.code ?? eqId} 上存在任务时间区间重叠`);
      }
      prevEnd = t.end;
    }
  }
}

/**
 * 评估晚交订单（对应 SchedulingService.evaluateLateness，同时用于候选和历史草案详情）
 */
export function evaluateLateness(input: SchedulingInput, tasks: TaskDTO[]): LatenessWarning[] {
  const maxEndByOrder = new Map<string, number>();
  for (const t of tasks) {
    const cur = maxEndByOrder.get(t.orderId) ?? -Infinity;
    if (t.end > cur) maxEndByOrder.set(t.orderId, t.end);
  }
  const lateness: LatenessWarning[] = [];
  const sortedOrders = [...input.orders].sort(
    (a, b) => Date.parse(a.due) - Date.parse(b.due) || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)
  );
  for (const o of sortedOrders) {
    const finishMs = maxEndByOrder.get(o.id);
    if (finishMs === undefined) continue;
    const dueMs = Date.parse(o.due);
    if (finishMs > dueMs) {
      const lateHours = Math.round(((finishMs - dueMs) / 3_600_000) * 100) / 100;
      lateness.push({
        orderId: o.id,
        orderCode: o.code,
        orderName: o.name,
        dueAt: new Date(dueMs).toISOString(),
        finishAt: new Date(finishMs).toISOString(),
        lateHours,
        message: `订单 ${o.code}（${o.name}）预计晚交 ${lateHours.toFixed(2)} 小时`,
      });
    }
  }
  return lateness;
}

/**
 * 执行 EDD + 最早完工设备分配算法（对应 SchedulingService.compute）
 */
export function computeSchedule(input: SchedulingInput): {
  tasks: TaskDTO[];
  lateness: LatenessWarning[];
  warnings: string[];
} {
  validateInput(input);
  const startMs = parseIsoTimestamp(input.start, 'startAt');
  const readyByEquipment = new Map<string, number>(
    input.equipment.filter((e) => e.enabled).map((e) => [e.id, startMs])
  );
  const tasks: TaskDTO[] = [];

  const sortedOrders = [...input.orders].sort((a, b) => {
    const diff = Date.parse(a.due) - Date.parse(b.due);
    if (diff !== 0) return diff;
    return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
  });

  for (const order of sortedOrders) {
    let orderReady = startMs;
    const sortedOps = [...order.operations]
      .filter((p) => p.isActive !== false)
      .sort((a, b) => a.sequence - b.sequence);

    for (const op of sortedOps) {
      const durMs = durationHoursToMillis(op.hours);
      const choices = input.equipment
        .filter((e) => e.enabled && e.type === op.type)
        .map((e) => {
          const s = Math.max(orderReady, readyByEquipment.get(e.id) ?? startMs);
          return { eq: e, start: s, end: s + durMs };
        })
        .sort((a, b) => {
          if (a.end !== b.end) return a.end - b.end;
          return a.eq.code < b.eq.code ? -1 : a.eq.code > b.eq.code ? 1 : 0;
        });

      const best = choices[0];
      if (!best) {
        throw new SchedulingValidationError(`工序“${op.name}”缺少类型为 ${typeName(op.type)} 的启用设备`);
      }

      orderReady = best.end;
      readyByEquipment.set(best.eq.id, best.end);

      tasks.push({
        operationId: op.id,
        orderId: order.id,
        orderCode: order.code,
        orderName: order.name,
        operationName: op.name,
        equipmentId: best.eq.id,
        equipmentCode: best.eq.code,
        equipmentName: best.eq.name,
        start: best.start,
        end: best.end,
        startAt: new Date(best.start).toISOString(),
        endAt: new Date(best.end).toISOString(),
        hours: normalizeDurationHours(op.hours),
      });
    }
  }

  validateTasks(input, tasks);
  const lateness = evaluateLateness(input, tasks);
  return {
    tasks,
    lateness,
    warnings: lateness.map((item) => item.message),
  };
}
