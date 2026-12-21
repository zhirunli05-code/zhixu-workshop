'use client';

import { useEffect, useRef, useState, type FormEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { useRouter } from 'next/navigation';

type Locale = 'zh' | 'en';

const PATTERN_WORDS = Array.from({ length: 40 }, (_, index) =>
  ['ORDER', 'PLAN', 'SCHEDULE', 'REVIEW'][index % 4]
);

const copy = {
  zh: {
    account: '加入我们',
    language: '切换语言',
    workspace: '登录工作台',
    workspaceCopy: '使用管理员分配的岗位账号进入对应权限区域。',
    accountGuide: '账号说明',
    accountGuideCopy: '系统设管理员、计划员与生产负责人三类固定角色，管理员可管理账号、设备并完成排程和审核。',
    boundary: '单车间协同边界',
    boundaryCopy: '订单表单录入 · EDD 最早完工排程 · 固定版本单级审核。',
    drawerKicker: 'SECURE ACCESS',
    drawerTitle: '登录智序工坊',
    drawerCopy: '使用你的岗位账号进入工作台。系统按角色开放功能，所有写操作均受事务与权限保护。',
    close: '关闭登录面板',
    identifier: '账号名',
    identifierPlaceholder: '请输入账号名',
    password: '密码',
    passwordPlaceholder: '请输入密码（8—64位）',
    show: '显示',
    hide: '隐藏',
    submit: '登录工作台',
    loading: '正在验证…',
    security: '安全会话 · 连续 5 次密码错误将自动锁定 15 分钟',
    connected: 'PostgreSQL 数据库已连接',
    disconnected: '数据库连接异常',
    protected: 'HttpOnly 会话加密保护',
    footer: '确定性约束排程 · 固定版本留痕 · 人工审核确认执行',
    features: [
      {
        number: '01',
        eyebrow: 'ORDER & EQUIPMENT',
        title: '订单工序与设备台账',
        description: '计划员按表单维护订单交期与有序工序，管理员统一维护规范设备类型与启停状态。',
        tags: ['订单工序', '设备类型规范', '逻辑移除留痕'],
        visual: 'order' as const,
      },
      {
        number: '02',
        eyebrow: 'EDD + EFT ENGINE',
        title: '确定性约束排程',
        description: '按交期优先排序并贪心分配最早完工设备，毫秒级精确校验先后序、类型匹配与不重叠约束。',
        tags: ['EDD 交期优先', '最早完工分配', '同源甘特图'],
        visual: 'schedule' as const,
      },
      {
        number: '03',
        eyebrow: 'VERSION REVIEW',
        title: '草案快照与单级审核',
        description: '保存时固化输入快照与全部任务，支持关键数据变化复核、同组版本演进与一次性人工审核。',
        tags: ['输入快照只读', '一致性复核', '单级审核闭环'],
        visual: 'memory' as const,
      },
    ],
  },
  en: {
    account: 'Sign in',
    language: 'Switch language',
    workspace: 'Open workspace',
    workspaceCopy: 'Sign in with your assigned workshop role account.',
    accountGuide: 'Role model',
    accountGuideCopy: 'Fixed roles for Administrator, Planner, and Production Manager.',
    boundary: 'Workshop scope',
    boundaryCopy: 'Structured orders · Deterministic EDD+EFT scheduling · Single-stage review.',
    drawerKicker: 'SECURE ACCESS',
    drawerTitle: 'Sign in to Zhixu',
    drawerCopy: 'Enter your assigned account. Access is enforced per role on every request.',
    close: 'Close sign-in panel',
    identifier: 'Username',
    identifierPlaceholder: 'Enter your username',
    password: 'Password',
    passwordPlaceholder: 'Enter password (8–64 chars)',
    show: 'Show',
    hide: 'Hide',
    submit: 'Sign in to workbench',
    loading: 'Verifying…',
    security: 'Protected session · 5 consecutive failures lock login for 15 minutes',
    connected: 'PostgreSQL connected',
    disconnected: 'Database unavailable',
    protected: 'HttpOnly session cookie',
    footer: 'Deterministic scheduling · Immutable draft snapshots · Human-verified approval',
    features: [
      {
        number: '01',
        eyebrow: 'ORDER & EQUIPMENT',
        title: 'Orders & Equipment',
        description: 'Maintain structured orders, ordered operations, normalized equipment types and enabled states.',
        tags: ['Orders', 'Operations', 'Equipment'],
        visual: 'order' as const,
      },
      {
        number: '02',
        eyebrow: 'EDD + EFT ENGINE',
        title: 'Constraint Scheduling',
        description: 'Deterministic EDD ordering with earliest-finish allocation and exact millisecond checks.',
        tags: ['EDD', 'Earliest Finish', 'Gantt Chart'],
        visual: 'schedule' as const,
      },
      {
        number: '03',
        eyebrow: 'VERSION REVIEW',
        title: 'Snapshot & Review',
        description: 'Freeze inputs and tasks into versioned drafts with stale-data detection and atomic sign-off.',
        tags: ['Snapshot', 'Stale Check', 'Single Review'],
        visual: 'memory' as const,
      },
    ],
  },
} as const;

function FeatureVisual({ kind }: { kind: 'order' | 'schedule' | 'memory' }) {
  if (kind === 'order') {
    return (
      <div className="login-feature-visual order-visual" aria-hidden="true">
        <i />
        <i />
        <i />
        <b>OPS</b>
      </div>
    );
  }
  if (kind === 'schedule') {
    return (
      <div className="login-feature-visual schedule-visual" aria-hidden="true">
        <i />
        <i />
        <i />
        <i />
      </div>
    );
  }
  return (
    <div className="login-feature-visual memory-visual" aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
      <span />
    </div>
  );
}

export function LoginExperience({ databaseConnected }: { databaseConnected: boolean }) {
  const router = useRouter();
  const [locale, setLocale] = useState<Locale>('zh');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const heroRef = useRef<HTMLElement>(null);
  const loginButtonRef = useRef<HTMLButtonElement>(null);
  const pointerFrameRef = useRef<number | null>(null);
  const pendingPointerRef = useRef({ x: 0, y: 0 });
  const text = copy[locale];

  useEffect(() => {
    window.addEventListener('blur', resetPointer);
    window.addEventListener('scroll', resetPointer, { passive: true });
    window.addEventListener('resize', resetPointer);
    return () => {
      window.removeEventListener('blur', resetPointer);
      window.removeEventListener('scroll', resetPointer);
      window.removeEventListener('resize', resetPointer);
      if (pointerFrameRef.current !== null) cancelAnimationFrame(pointerFrameRef.current);
    };
  }, []);

  useEffect(() => {
    if (!drawerOpen) return;
    const prevOverflow = document.body.style.overflow;
    const triggerButton = loginButtonRef.current;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDrawerOpen(false);
    };
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
      triggerButton?.focus();
    };
  }, [drawerOpen]);

  function paintPointer() {
    pointerFrameRef.current = null;
    const node = heroRef.current;
    if (!node) return;
    node.style.setProperty('--lens-x', `${pendingPointerRef.current.x}px`);
    node.style.setProperty('--lens-y', `${pendingPointerRef.current.y}px`);
    node.classList.add('is-pointer-active');
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLElement>) {
    if (event.pointerType === 'touch') return;
    const rect = event.currentTarget.getBoundingClientRect();
    pendingPointerRef.current = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    if (pointerFrameRef.current === null) {
      pointerFrameRef.current = requestAnimationFrame(paintPointer);
    }
  }

  function resetPointer() {
    const node = heroRef.current;
    if (!node) return;
    if (pointerFrameRef.current !== null) {
      cancelAnimationFrame(pointerFrameRef.current);
      pointerFrameRef.current = null;
    }
    node.classList.remove('is-pointer-active');
    node.style.setProperty('--lens-x', '-999px');
    node.style.setProperty('--lens-y', '-999px');
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoading(true);
    setError('');
    const form = new FormData(event.currentTarget);
    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: form.get('username'),
          password: form.get('password'),
          demo: form.has('demo'),
        }),
      });
      const result = (await response.json()) as { message?: string };
      if (!response.ok) {
        setError(result.message ?? '账号或密码错误，或账号已停用/锁定');
        return;
      }
      router.replace('/');
      router.refresh();
    } catch {
      setError('暂时无法连接登录服务，请稍后重试');
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="login-landing" lang={locale === 'zh' ? 'zh-CN' : 'en'}>
      <header className="login-nav">
        <div className="login-logo">zhixu-workshop</div>
        <div className="login-nav-actions">
          <div className="login-nav-menu login-account-menu">
            <button
              ref={loginButtonRef}
              className="login-nav-trigger"
              type="button"
              aria-haspopup="menu"
              onClick={() => setDrawerOpen(true)}
            >
              {text.account}
            </button>
            <div className="login-nav-dropdown" role="menu">
              <button
                className="login-menu-action"
                type="button"
                onClick={() => setDrawerOpen(true)}
              >
                <span>
                  <strong>{text.workspace}</strong>
                  <small>{text.workspaceCopy}</small>
                </span>
                <b aria-hidden="true">→</b>
              </button>
              <div className="login-menu-copy">
                <strong>{text.accountGuide}</strong>
                <small>{text.accountGuideCopy}</small>
              </div>
              <div className="login-menu-copy">
                <strong>{text.boundary}</strong>
                <small>{text.boundaryCopy}</small>
              </div>
            </div>
          </div>

          <div className="login-nav-menu login-language-menu">
            <button
              className="login-nav-trigger login-language-trigger"
              type="button"
              aria-haspopup="menu"
              aria-label={text.language}
            >
              <span className="login-language-glyph" aria-hidden="true">
                <b>文</b>
                <i>A</i>
              </span>
              <span className="login-nav-chevron" aria-hidden="true">
                ⌄
              </span>
            </button>
            <div className="login-nav-dropdown login-language-dropdown" role="group" aria-label="Language">
              <button
                type="button"
                className={locale === 'en' ? 'active' : ''}
                aria-pressed={locale === 'en'}
                onClick={() => setLocale('en')}
              >
                English
              </button>
              <button
                type="button"
                className={locale === 'zh' ? 'active' : ''}
                aria-pressed={locale === 'zh'}
                onClick={() => setLocale('zh')}
              >
                简体中文
              </button>
            </div>
          </div>
        </div>
      </header>

      <section
        ref={heroRef}
        className="login-hero"
        onPointerMove={handlePointerMove}
        onPointerLeave={resetPointer}
        onPointerCancel={resetPointer}
      >
        <div className="login-hero-base" aria-hidden="true">
          <div className="login-word-pattern">
            {PATTERN_WORDS.map((word, index) => (
              <span key={`${word}-${index}`}>{word}</span>
            ))}
          </div>
        </div>
        <div className="login-hero-title">
          <h1 className="login-phrase-grid">
            <span>你好，</span>
            <span>我是</span>
            <span>zhixu</span>
          </h1>
        </div>
        <div className="login-hero-reveal" aria-hidden="true">
          <div className="blueprint-grid" />
          <span className="blueprint-label label-a">RULE / EDD_EFT_V1</span>
          <span className="blueprint-label label-b">MACHINE / M-01</span>
          <span className="blueprint-label label-c">SNAPSHOT / READONLY</span>
          <div className="blueprint-flow flow-a">
            <i />
            <b />
            <i />
            <b />
            <i />
          </div>
          <div className="blueprint-flow flow-b">
            <i />
            <b />
            <i />
          </div>
          <div className="login-hero-reveal-copy">
            <h1 className="login-phrase-grid">
              <span>HELLO,</span>
              <span>I&apos;M</span>
              <span>zhixu</span>
            </h1>
          </div>
        </div>
      </section>

      <section
        className="login-features"
        aria-label={locale === 'zh' ? '系统核心能力' : 'Core capabilities'}
      >
        {text.features.map((feature) => (
          <article className="login-feature-card" key={feature.number}>
            <div className="login-feature-top">
              <span>{feature.number}</span>
              <b>{feature.eyebrow}</b>
              <i aria-hidden="true">↗</i>
            </div>
            <FeatureVisual kind={feature.visual} />
            <h2>{feature.title}</h2>
            <p>{feature.description}</p>
            <div className="login-feature-tags">
              {feature.tags.map((tag) => (
                <span key={tag}>{tag}</span>
              ))}
            </div>
          </article>
        ))}
      </section>

      <footer className="login-page-footer">
        <span>ZHIXU WORKSHOP © 2026</span>
        <p>{text.footer}</p>
      </footer>

      {drawerOpen ? (
        <div
          className="login-drawer-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setDrawerOpen(false);
          }}
        >
          <aside
            className="login-drawer"
            role="dialog"
            aria-modal="true"
            aria-labelledby="login-drawer-title"
          >
            <button
              className="login-drawer-close"
              type="button"
              aria-label={text.close}
              onClick={() => setDrawerOpen(false)}
            >
              ×
            </button>
            <div className="login-drawer-brand">
              <span>序</span>
              <small>ZHIXU WORKSHOP</small>
            </div>
            <p className="login-drawer-kicker">{text.drawerKicker}</p>
            <h2 id="login-drawer-title">{text.drawerTitle}</h2>
            <p className="login-drawer-copy">{text.drawerCopy}</p>

            <form className="auth-form login-form" onSubmit={handleSubmit}>
              <label>
                <span>{text.identifier}</span>
                <input
                  name="username"
                  autoComplete="username"
                  required
                  autoFocus
                  disabled={loading}
                  placeholder={text.identifierPlaceholder}
                />
              </label>
              <label>
                <span>{text.password}</span>
                <div className="login-password-control">
                  <input
                    name="password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    required
                    maxLength={64}
                    disabled={loading}
                    placeholder={text.passwordPlaceholder}
                  />
                  <button
                    type="button"
                    aria-label={showPassword ? text.hide : text.show}
                    onClick={() => setShowPassword((value) => !value)}
                  >
                    {showPassword ? text.hide : text.show}
                  </button>
                </div>
              </label>
              <label style={{display:'flex',alignItems:'center',gap:8,fontSize:13}}>
                <input type="checkbox" name="demo" defaultChecked style={{width:16,height:16,margin:0}} />
                {locale === 'zh' ? '演示模式（退出后复原，取消勾选将永久保存）' : 'Demo mode · resets on logout. Uncheck to save permanently.'}
              </label>
              <p className="login-security-note">
                <i />
                {text.security}
              </p>
              {error ? (
                <p className="auth-error" role="alert" aria-live="polite">
                  {error}
                </p>
              ) : null}
              <button className="login-submit" disabled={loading}>
                {loading ? text.loading : text.submit}
                <span aria-hidden="true">→</span>
              </button>
            </form>

            <div className={`login-connection ${databaseConnected ? 'connected' : ''}`}>
              <span>
                <i />
                {databaseConnected ? text.connected : text.disconnected}
              </span>
              <b>{text.protected}</b>
            </div>
          </aside>
        </div>
      ) : null}
    </main>
  );
}
