import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import type { Role, UserDTO } from './scheduling';
import { SchedulingValidationError, normalizeDurationHours } from './scheduling';
import { getUserBySessionToken } from './db';

export const SESSION_COOKIE = 'course_session';

export class ApiError extends Error {
  status: number;
  code: string;
  fieldErrors?: Record<string, string>;
  constructor(status: number, code: string, message: string, fieldErrors?: Record<string, string>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.fieldErrors = fieldErrors;
  }
}

export function ok<T>(data: T, warnings?: string[], status = 200) {
  const body: { data: T; warnings?: string[] } = { data };
  if (warnings && warnings.length > 0) body.warnings = warnings;
  return NextResponse.json(body, { status });
}

export function noContent() {
  return new NextResponse(null, { status: 204 });
}

export function handleError(err: unknown) {
  const requestId = crypto.randomUUID();
  if (err instanceof ApiError) {
    return NextResponse.json(
      {
        code: err.code,
        message: err.message,
        ...(err.fieldErrors && Object.keys(err.fieldErrors).length ? { fieldErrors: err.fieldErrors } : {}),
        requestId,
      },
      { status: err.status }
    );
  }
  if (err instanceof SchedulingValidationError) {
    return NextResponse.json(
      {
        code: 'VALIDATION_ERROR',
        message: err.message,
        ...(Object.keys(err.fieldErrors).length ? { fieldErrors: err.fieldErrors } : {}),
        requestId,
      },
      { status: 400 }
    );
  }
  const pg = err as { code?: string; constraint?: string; message?: string };
  if (pg?.code === '23505') {
    return NextResponse.json(
      { code: 'CONFLICT', message: '编号或唯一字段已存在，请勿重复提交', requestId },
      { status: 409 }
    );
  }
  if (pg?.code === '23503') {
    return NextResponse.json(
      { code: 'REFERENCE_CONFLICT', message: '关联记录不存在或受历史引用保护', requestId },
      { status: 409 }
    );
  }
  if (pg?.code === 'P0001' && pg.message) {
    return NextResponse.json(
      { code: 'CONSTRAINT_VIOLATION', message: pg.message, requestId },
      { status: 409 }
    );
  }
  console.error(`[API ${requestId}]`, pg?.message ?? err);
  return NextResponse.json(
    { code: 'INTERNAL_ERROR', message: '服务端处理失败，请稍后重试', requestId },
    { status: 500 }
  );
}

export function assertSameOrigin(req: Request) {
  const origin = req.headers.get('origin');
  if (!origin) return; // Allow same-origin non-CORS server calls; browser POST always sends Origin
  const expected = new URL(req.url).origin;
  if (origin !== expected) {
    throw new ApiError(403, 'INVALID_ORIGIN', '非法请求来源');
  }
}

export async function getSessionToken(): Promise<string> {
  return (await cookies()).get(SESSION_COOKIE)?.value ?? '';
}

export async function requireAuth(allowedRoles?: Role[]): Promise<UserDTO> {
  const token = await getSessionToken();
  const user = await getUserBySessionToken(token);
  if (!user) {
    throw new ApiError(401, 'UNAUTHORIZED', '请先登录或会话已失效');
  }
  if (allowedRoles && !allowedRoles.includes(user.role)) {
    throw new ApiError(403, 'FORBIDDEN', '当前角色没有此操作权限');
  }
  return user;
}

export function parsePagination(url: string): { page: number; pageSize: number; offset: number } {
  const sp = new URL(url).searchParams;
  const pageRaw = Number(sp.get('page') ?? '1');
  const sizeRaw = Number(sp.get('pageSize') ?? '20');
  const page = Number.isInteger(pageRaw) && pageRaw >= 1 ? pageRaw : 1;
  const pageSize = Number.isInteger(sizeRaw) && sizeRaw >= 1 ? Math.min(sizeRaw, 100) : 20;
  return { page, pageSize, offset: (page - 1) * pageSize };
}

export function requireText(
  val: unknown,
  field: string,
  label: string,
  min = 1,
  max = 100
): string {
  const s = String(val ?? '').trim();
  if (s.length < min || s.length > max) {
    throw new ApiError(400, 'VALIDATION_ERROR', `${label}长度须为 ${min}—${max} 字`, {
      [field]: `${label}长度须为 ${min}—${max} 字`,
    });
  }
  return s;
}

export function requireEquipmentType(val: unknown, field: string, label: string): string {
  const s = requireText(val, field, label, 1, 40);
  if (!/^[A-Za-z0-9_一-龥-]+$/.test(s)) {
    throw new ApiError(400, 'VALIDATION_ERROR', label + '仅允许中文、字母、数字、下划线或连字符');
  }
  return s;
}

export function requireBizCode(val: unknown, field: string, label: string): string {
  const s = requireText(val, field, label, 1, 40);
  if (!/^[A-Za-z0-9-]+$/.test(s)) {
    throw new ApiError(400, 'VALIDATION_ERROR', `${label}仅允许 1—40 位字母、数字或连字符`, {
      [field]: `${label}仅允许字母、数字或连字符`,
    });
  }
  return s;
}

export function requireUsername(val: unknown): string {
  const s = String(val ?? '').trim().toLowerCase();
  if (!/^[a-z0-9_-]{3,40}$/.test(s)) {
    throw new ApiError(400, 'VALIDATION_ERROR', '账号名须为 3—40 位字母、数字、下划线或连字符', {
      username: '须为 3—40 位字母、数字、下划线或连字符',
    });
  }
  return s;
}

export function requirePassword(val: unknown, field = 'password', label = '密码'): string {
  const s = String(val ?? '');
  if (s.length < 8 || s.length > 64) {
    throw new ApiError(400, 'VALIDATION_ERROR', `${label}长度须为 8—64 字符`, {
      [field]: `${label}长度须为 8—64 字符`,
    });
  }
  return s;
}

export function requireUuid(val: unknown, field: string, label: string): string {
  const s = String(val ?? '').trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) {
    throw new ApiError(400, 'VALIDATION_ERROR', `${label}格式无效`, {
      [field]: `${label}须为有效的 UUID`,
    });
  }
  return s;
}

export function validateIncomingOperations(rawOps: unknown): Array<{
  id?: string;
  name: string;
  sequence: number;
  type: string;
  hours: string;
}> {
  if (!Array.isArray(rawOps)) {
    throw new ApiError(400, 'VALIDATION_ERROR', '工序列表必须为数组', {
      operations: '工序列表格式无效',
    });
  }
  const seenSeq = new Set<number>();
  const seenIds = new Set<string>();
  return rawOps.map((item: Record<string, unknown>, idx: number) => {
    const seq = Number(item?.sequence);
    if (!Number.isInteger(seq) || seq < 1) {
      throw new ApiError(400, 'VALIDATION_ERROR', `第 ${idx + 1} 道工序序号须为正整数`, {
        [`operations.${idx}.sequence`]: '工序序号须为正整数',
      });
    }
    if (seenSeq.has(seq)) {
      throw new ApiError(400, 'VALIDATION_ERROR', `同一订单内工序序号 ${seq} 重复`, {
        [`operations.${idx}.sequence`]: `序号 ${seq} 重复`,
      });
    }
    seenSeq.add(seq);

    const name = requireText(item?.name, `operations.${idx}.name`, `第 ${idx + 1} 道工序名称`, 1, 100);
    const type = requireEquipmentType(item?.type, `operations.${idx}.type`, `第 ${idx + 1} 道工序设备类型`);
    const hours = normalizeDurationHours(item?.hours as string | number);
    const id = typeof item?.id === 'string' && item.id.trim() ? item.id.trim() : undefined;
    if (id) {
      if (seenIds.has(id)) {
        throw new ApiError(400, 'VALIDATION_ERROR', '工序列表包含重复的工序编号');
      }
      seenIds.add(id);
    }
    return { id, name, sequence: seq, type, hours };
  });
}
