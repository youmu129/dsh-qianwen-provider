// 千问用量 pill（conversation.composer.dock，与官方「会话统计 / Token 用量」、
// plan-usage 套餐 pill、各家 provider 用量 pill 同一座位链）：pill 触发按钮
// （官方时钟图标 + 配额百分比）+ 点击开 portal 面板（个人信用窗口 /
// 团队席位配额明细，含重置时间；MCP 次数额度非 Token 配额，host 侧已丢弃）。仅当前会话选用
// qianwen-token-plan provider 时渲染（座位 inject 面绑定的 useModelDirectory
// 读取会话模型目录，选择源缺失或选了别家 → 渲染 null）。交互范式迁自
// dsh-aliyun-bailian-provider 的 bar.tsx（进而复刻官方 StatsPills /
// stat-dialog 与 plan-usage）：CSS 锚点定位（触发元素 anchor-name + 面板
// position-anchor，视口钳制与翻转交给 @position-try 回退链）、
// useDismissOnOutsidePointer + Escape 关闭、样式对齐官方设计
// token（--dsw-* / --dsh-*）。组件在渲染期才取数，不在 apply 期触碰服务。
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  IconClockOutlineRegular,
  Tooltip,
  useDismissOnOutsidePointer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { api, type QuotaDto, type UsageSnapshotDto } from './api.ts'
import { PANEL_NS } from './locale.ts'
import { injectCss } from './styles.ts'

// 百炼插件 bar.tsx 的 token 化样式（类名换 qpu- 前缀，数值与官方产物一致），
// 含配额进度条（qpu-bar*）与重置时间行（qpu-reset）。
const PILL_CSS = `
.qpu-root { min-width: 0; display: inline-flex; font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px); line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px)); }
.qpu-pill { box-sizing: border-box; max-width: 100%; color: var(--dsw-alias-label-tertiary); font: inherit; font-variant-numeric: tabular-nums; line-height: inherit; white-space: nowrap; background: none; border: none; border-radius: 999px; align-items: center; gap: 6px; padding: 1px 8px; display: inline-flex; cursor: pointer; }
.qpu-pill svg { flex: none; width: 14px; height: 14px; }
.qpu-pill:hover, .qpu-pill[aria-expanded="true"] { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
.qpu-label { text-overflow: ellipsis; min-width: 0; overflow: hidden; }
.qpu-sep { color: var(--dsw-alias-separator-primary); margin: 0 6px; }
.qpu-val--muted { opacity: .55; }
.qpu-val--err { color: #d4380d; }
@media (max-width: 480px) { .qpu-label, .qpu-sep { display: none; } }
.qpu-panel { z-index: 1100; box-sizing: border-box; border-radius: var(--dsw-radius-lg); background: var(--dsw-specific-menu); width: max-content; min-width: min(300px, 100vw - 24px); max-width: min(440px, 100vw - 24px); backdrop-filter: var(--dsw-menu-backdrop-filter); --dsw-elevation-stroke-color: var(--dsw-alias-border-l1); box-shadow: var(--dsw-elevation-prominent); color: var(--dsw-alias-label-secondary); cursor: default; border: 0; padding: 16px; font-size: 12px; line-height: 18px; position: fixed; position-area: none; top: max(12px, var(--dsh-frame-overlay-top, 12px)); bottom: max(12px, calc(anchor(top) + 8px)); left: max(12px, anchor(left)); right: 12px; position-try-fallbacks: --qpu-stat-window, --qpu-stat-opposite, --qpu-stat-wide-opposite, --qpu-stat-tall, --qpu-stat-viewport; align-self: end; justify-self: start; height: fit-content; min-height: 0; margin: 0; max-height: calc(100dvh - 12px - max(12px, var(--dsh-frame-overlay-top, 12px))); overflow-x: hidden; overflow-y: auto; --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2); --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2); }
.qpu-title { color: var(--dsw-alias-label-primary); justify-content: space-between; gap: 16px; margin-bottom: 8px; font-weight: 500; display: flex; align-items: center; }
.qpu-titleLabel { align-items: center; gap: 6px; min-width: 0; display: inline-flex; }
.qpu-titleLabel svg { flex: none; width: 14px; height: 14px; }
.qpu-titleMeta { align-items: center; gap: 8px; font-variant-numeric: tabular-nums; font-weight: 400; color: var(--dsw-alias-label-tertiary); display: inline-flex; }
.qpu-titleRule { border-top: .5px solid var(--dsw-alias-border-l2); margin-bottom: 10px; }
.qpu-rows { display: flex; flex-direction: column; gap: 10px; }
.qpu-rowHead { display: flex; justify-content: space-between; gap: 16px; color: var(--dsw-alias-label-primary); }
.qpu-rowHead dd { margin: 0; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; text-align: right; }
.qpu-bar { height: 4px; border-radius: 2px; background: var(--dsw-alias-border-l2); margin-top: 4px; overflow: hidden; }
.qpu-bar--unlimited { opacity: .3; }
.qpu-barFill { height: 100%; border-radius: 2px; background: var(--dsw-alias-label-tertiary); }
.qpu-barFill--err { background: #d4380d; }
.qpu-reset { color: var(--dsw-alias-label-tertiary); font-size: 11px; margin-top: 2px; }
.qpu-hint { color: var(--dsw-alias-label-tertiary); line-height: 1.6; overflow-wrap: anywhere; }
.qpu-stale { color: #d48806; font-size: 11px; font-weight: 400; }
.qpu-refresh { background: none; border: none; color: inherit; cursor: pointer; opacity: .55; font-size: 13px; line-height: 1; padding: 2px 4px; flex: none; }
.qpu-refresh:hover:not(:disabled) { opacity: .9; }
.qpu-refresh:disabled { opacity: .25; cursor: default; }
/* 定位回退链（对齐官方 stat-dialog.module.css）：默认在触发元素上方、左对齐；
   视口放不下时依次尝试贴左窗、翻到下方、贴窗翻下方、放宽左钳制、整窗铺开 */
@position-try --qpu-stat-window { position-area: none; top: max(12px, var(--dsh-frame-overlay-top, 12px)); bottom: max(12px, calc(anchor(top) + 8px)); left: 12px; right: 12px; margin: 0; align-self: safe end; justify-self: safe end; }
@position-try --qpu-stat-opposite { top: max(12px, calc(anchor(bottom) + 8px)); bottom: 12px; align-self: start; }
@position-try --qpu-stat-wide-opposite { top: max(12px, calc(anchor(bottom) + 8px)); bottom: 12px; left: 12px; right: 12px; align-self: start; justify-self: safe end; }
@position-try --qpu-stat-tall { position-area: none; top: max(12px, var(--dsh-frame-overlay-top, 12px)); bottom: 12px; left: max(12px, anchor(left)); right: 12px; margin: 0; align-self: safe start; justify-self: start; }
@position-try --qpu-stat-viewport { position-area: none; inset: max(12px, var(--dsh-frame-overlay-top, 12px)) 12px 12px; margin: 0; align-self: safe start; justify-self: safe end; }
`

type Translate = (key: string, params?: Record<string, string | number>) => string

// ---------------------------------------------------------------------------
// 会话模型选择（官方 ui-model-selection 服务的使用子集，类型本地镜像；
// 与 primitives.d.ts 同理：DSH 内部包无可安装类型，运行时对象由宿主供给）
// ---------------------------------------------------------------------------

/** 模型选择（镜像官方 ModelSelection 的使用子集） */
interface ModelSelectionLike {
  provider: string
  model: string
}

/** 会话模型目录快照（镜像官方 ModelDirectoryState 的使用子集） */
interface ModelDirectorySnapshotLike {
  current: ModelSelectionLike | null
}

/** 可观察快照源（官方 HostObservable 的使用子集：getSnapshot + subscribe） */
export interface SnapshotSourceLike {
  getSnapshot(): ModelDirectorySnapshotLike | undefined
  subscribe(fn: () => void): () => void
}

/** 座位机制绑定后的选择器 hook（hooks.modelDirectory → useModelDirectory prop） */
export type UseModelDirectory = <S>(selector: (s: ModelDirectorySnapshotLike | undefined) => S) => S

/** 选择源缺失时的降级源：snapshot 恒 undefined（pill 据此隐藏） */
export const ABSENT_MODEL_SOURCE: SnapshotSourceLike = {
  getSnapshot: () => undefined,
  subscribe: () => () => {},
}

/** 播种的 provider 路由 id（cordis 路由与 pill 显隐判定共用） */
const QIANWEN_PROVIDER = 'qianwen-token-plan'

const FILL_THRESHOLD = 90

/** pill 摘要最多取的配额段数（防溢出） */
const MAX_SEGMENTS = 2

/** 配额 kind 的展示优先级（pill 摘要与面板排序共用） */
const KIND_ORDER: Array<QuotaDto['kind']> = ['window-5h', 'weekly', 'monthly', 'other']

function fmtTokens(n: number): string {
  return n.toLocaleString('en-US')
}

function kindRank(kind: QuotaDto['kind']): number {
  const i = KIND_ORDER.indexOf(kind)
  return i === -1 ? KIND_ORDER.length : i
}

/** 面板行视图：百分比优先取上游 percentUsed，缺省按 used/limit 推导 */
interface QuotaView {
  key: string
  kind: QuotaDto['kind']
  label: string
  used?: number
  limit?: number
  remaining?: number
  /** 0–100；无法推导时为 null（不渲染进度条） */
  pct: number | null
  over: boolean
  resetAt?: string
}

/** kind → 本地化标签；other 回退 host 侧固定 label */
function labelFor(q: QuotaDto, t: Translate): string {
  if (q.kind === 'window-5h') return t('quota.window5h')
  if (q.kind === 'weekly') return t('quota.weekly')
  if (q.kind === 'monthly') return t('quota.monthly')
  return q.label
}

function toView(q: QuotaDto, idx: number, t: Translate): QuotaView {
  const pct =
    q.percentUsed ??
    (q.limit != null && q.limit > 0 && q.used != null ? Math.round((q.used / q.limit) * 1000) / 10 : null)
  return {
    key: `${q.kind}-${idx}`,
    kind: q.kind,
    label: labelFor(q, t),
    used: q.used,
    limit: q.limit,
    remaining: q.remaining,
    pct,
    over: pct !== null && pct >= FILL_THRESHOLD,
    resetAt: q.resetAt,
  }
}

function buildQuotas(quotas: QuotaDto[], t: Translate): QuotaView[] {
  return quotas
    .map((q, i) => toView(q, i, t))
    .sort((a, b) => kindRank(a.kind) - kindRank(b.kind))
}

/** 配额右侧数值文案：已用/总量 · 百分比；无总量时退化为已用 / 仅剩 */
function quotaText(q: QuotaView, t: Translate): string {
  if (q.limit != null && q.limit > 0 && q.used != null) {
    const base = t('used.of', { used: fmtTokens(q.used), limit: fmtTokens(q.limit) })
    return q.pct != null ? `${base} · ${q.pct}%` : base
  }
  const parts: string[] = []
  if (q.used != null) parts.push(t('used.only', { used: fmtTokens(q.used) }))
  if (q.remaining != null) parts.push(t('remaining', { value: fmtTokens(q.remaining) }))
  if (q.pct != null && parts.length === 0) parts.push(`${q.pct}%`)
  return parts.length > 0 ? parts.join(' · ') : '—'
}

/** pill 短文案：仅 Token 配额窗口（5h/周/月），按 kind 优先级取前两段百分比；
 *  无百分比的行与 other 行（团队席位等）不进 pill——胶囊不出现「其他」段 */
function pillSegments(quotas: QuotaDto[]): Array<{ key: string; text: string; over?: boolean }> {
  return quotas
    .map((q, i) => toView(q, i, (key) => key)) // 标签不进 pill，Translate 仅占位
    .filter((v) => v.pct !== null && v.kind !== 'other')
    .sort((a, b) => kindRank(a.kind) - kindRank(b.kind))
    .slice(0, MAX_SEGMENTS)
    .map((v) => ({ key: v.kind, text: `${v.pct}%`, over: v.over }))
}

/** 错误行文案键：按 error.kind 映射，未知 kind 回退通用文案 */
function errorTextKey(kind: string | undefined): string {
  return kind === 'network' || kind === 'auth' || kind === 'rate-limit' || kind === 'parse'
    ? `error.${kind}`
    : 'error.unknown'
}

function fmtReset(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function createUsagePill(ctx: any) {
  const t: Translate = (key, params) => ctx.locale.bind(PANEL_NS)(key, params)

  function UsagePill({ useModelDirectory }: { useModelDirectory?: UseModelDirectory }) {
    const [snapshot, setSnapshot] = useState<UsageSnapshotDto | undefined>(undefined)
    // 与「从未请求成功」区分：true 表示至少拿到过一次 host 响应（含错误快照）
    const [loaded, setLoaded] = useState(false)
    // 请求级失败（host 路由缺失 / 网络断开）：与「暂无数据」区分呈现
    const [loadError, setLoadError] = useState(false)
    const [refreshing, setRefreshing] = useState(false)
    const [open, setOpen] = useState(false)
    const rootRef = useRef<HTMLSpanElement | null>(null)
    const panelRef = useRef<HTMLDivElement | null>(null)
    // 复刻官方 useStatDialog：CSS 锚点定位（触发元素命名 anchor-name，portal
    // 面板经 position-anchor 引用同名锚点，钳制与翻转由 CSS 回退链完成）
    const anchorName = `--qpu-stat-${useId().replaceAll(':', '')}`
    useDismissOnOutsidePointer(rootRef, open, setOpen, panelRef)
    useEffect(() => {
      if (!open) return
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') setOpen(false)
      }
      // 键盘激活相邻 pill 只触发 click 不触发 pointerdown：捕获期外点 click
      // 先收起本面板，再让相邻触发器开自己的（与官方 useStatDialog 一致）
      const onClick = (e: MouseEvent) => {
        if (e.target instanceof Node
          && rootRef.current?.contains(e.target) !== true
          && panelRef.current?.contains(e.target) !== true) {
          setOpen(false)
        }
      }
      document.addEventListener('keydown', onKeyDown)
      document.addEventListener('click', onClick, true)
      return () => {
        document.removeEventListener('keydown', onKeyDown)
        document.removeEventListener('click', onClick, true)
      }
    }, [open])

    const load = useCallback(async () => {
      try {
        const data = await api.usage()
        setSnapshot(data.snapshot)
      } catch {
        setLoadError(true)
      } finally {
        setLoaded(true)
      }
    }, [])

    const refresh = useCallback(async () => {
      setRefreshing(true)
      try {
        const data = await api.refresh()
        setSnapshot(data.snapshot)
        setLoaded(true)
      } catch {
        /* 保留现状 */
      } finally {
        setRefreshing(false)
      }
    }, [])

    useEffect(() => {
      injectCss('pill', PILL_CSS)
      void load().catch(() => setLoaded(true))
      const timer = setInterval(() => void refresh(), 60_000)
      return () => clearInterval(timer)
    }, [load, refresh])

    // 显隐判定：仅当前会话选用 qianwen-token-plan provider 时显示。注：座位
    // inject 面按（entry × 会话绑定）缓存，useModelDirectory 在一次挂载内恒
    // 存在或恒缺失，条件调用不破坏 hook 调用序稳定性；选择源缺失时 selection
    // 恒 null，pill 隐藏而非退化常显。
    const hasSelectionSource = typeof useModelDirectory === 'function'
    const selection = hasSelectionSource
      ? useModelDirectory((s: ModelDirectorySnapshotLike | undefined) => s?.current ?? null)
      : null

    // 非千问会话（或选择未就绪 / 选择源缺失）不渲染 pill；组件仍保持挂载，
    // 取数副作用照常运行（数据保温），切到千问时 pill 即刻有数据。
    if (selection?.provider !== QIANWEN_PROVIDER) return null

    const status = snapshot?.status
    const quotas = snapshot?.quotas ? buildQuotas(snapshot.quotas, t) : []
    const segments = snapshot?.quotas ? pillSegments(snapshot.quotas) : []

    // pill 摘要（平台名风格，对齐 plan-usage 的 "Kimi 45%"）：
    // 单段配额 → 「千问 2.1%」；多段 → 「千问 周 36% · 月 12%」（短标签防歧义）
    const summary =
      segments.length === 1
        ? `${t('bar.brand')} ${segments[0].text}`
        : segments.length > 1
          ? `${t('bar.brand')} ${segments.map((s) => `${t(`short.${s.key}`)} ${s.text}`).join(' · ')}`
          : t('panel.title')

    // pill 文案：加载中 → 请求失败/错误/未登录/千问摘要
    const label = !loaded
      ? t('loading')
      : loadError && status === undefined
        ? t('state.error')
        : status === 'error'
          ? t('state.error')
          : status === 'unconfigured'
            ? t('state.unconfigured')
            : summary

    return (
      <span className="qpu-root" ref={rootRef} style={{ anchorName }}>
        <button
          type="button"
          className="qpu-pill"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={label}
          onClick={() => setOpen(!open)}
        >
          <IconClockOutlineRegular />
          <span className="qpu-label">
            {!loaded ? null : loadError && status === undefined ? (
              <span className="qpu-val qpu-val--err">{t('state.error')}</span>
            ) : status === 'error' ? (
              <span className="qpu-val qpu-val--err">{t('state.error')}</span>
            ) : status === 'unconfigured' ? (
              <span className="qpu-val qpu-val--muted">{t('state.unconfigured')}</span>
            ) : segments.length > 0 ? (
              <span>
                <span>{t('bar.brand')} </span>
                {segments.map((s, i) => (
                  <span key={s.key}>
                    {segments.length > 1 && (
                      <span>
                        {i > 0 && (
                          <span className="qpu-sep" aria-hidden="true">
                            ·
                          </span>
                        )}
                        {t(`short.${s.key}`)}{' '}
                      </span>
                    )}
                    <span
                      className={
                        s.over ? 'qpu-val qpu-val--err' : snapshot?.stale ? 'qpu-val qpu-val--muted' : 'qpu-val'
                      }
                    >
                      {s.text}
                    </span>
                  </span>
                ))}
              </span>
            ) : (
              <span className="qpu-val qpu-val--muted">{t('panel.title')}</span>
            )}
          </span>
        </button>
        {open &&
          createPortal(
            <div
              ref={panelRef}
              className="qpu-panel"
              role="dialog"
              aria-label={t('panel.title')}
              style={{ positionAnchor: anchorName }}
            >
              <div className="qpu-title">
                <span className="qpu-titleLabel">
                  <IconClockOutlineRegular />
                  {t('panel.title')}
                </span>
                <span className="qpu-titleMeta">
                  {snapshot?.planName && <span>{snapshot.planName}</span>}
                  {status === 'ok' && snapshot?.stale && <span className="qpu-stale">{t('stale.badge')}</span>}
                  {snapshot?.fetchedAt && (
                    <span>{t('updated.at', { time: new Date(snapshot.fetchedAt).toLocaleTimeString() })}</span>
                  )}
                  <Tooltip label={refreshing ? t('refreshing') : t('refresh')} side="top" delayMs={300}>
                    <button
                      type="button"
                      className="qpu-refresh"
                      aria-label={t('refresh')}
                      disabled={refreshing}
                      onClick={refresh}
                    >
                      ⟳
                    </button>
                  </Tooltip>
                </span>
              </div>
              <div className="qpu-titleRule" aria-hidden="true" />
              {!loaded && <div>{t('loading')}</div>}
              {loaded && loadError && status === undefined && (
                <div className="qpu-hint">{t('error.route')}</div>
              )}
              {loaded && !loadError && status === undefined && <div>{t('empty')}</div>}
              {loaded && status === 'unconfigured' && <div className="qpu-hint">{t('hint.unconfigured')}</div>}
              {loaded && status === 'error' && (
                <div className="qpu-hint">
                  {t(errorTextKey(snapshot?.error?.kind))}
                  {snapshot?.error?.message ? `：${snapshot.error.message}` : ''}
                </div>
              )}
              {status === 'ok' && (
                <div className="qpu-rows">
                  {quotas.map((q) => (
                    <div key={q.key}>
                      <dl className="qpu-rowHead">
                        <dt>{q.label}</dt>
                        <dd>{quotaText(q, t)}</dd>
                      </dl>
                      {/* 无百分比（pct===null）也渲染进度条，整条置灰（qpu-bar--unlimited）无填充 */}
                      <div className={q.pct === null ? 'qpu-bar qpu-bar--unlimited' : 'qpu-bar'} aria-hidden="true">
                        {q.pct !== null && (
                          <div
                            className={q.over ? 'qpu-barFill qpu-barFill--err' : 'qpu-barFill'}
                            style={{ width: `${Math.min(q.pct, 100)}%` }}
                          />
                        )}
                      </div>
                      {q.resetAt && <div className="qpu-reset">{t('reset.at', { time: fmtReset(q.resetAt) })}</div>}
                    </div>
                  ))}
                </div>
              )}
            </div>,
            document.body,
          )}
      </span>
    )
  }

  return UsagePill
}
