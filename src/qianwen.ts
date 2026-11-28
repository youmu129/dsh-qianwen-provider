// 千问 Token Plan 用量适配器：派生官方 qianwen CLI 子进程取数，不走 API 直连。
//
// 命令固定为 `qianwen subscription tokenplan status --format json`
// （@qianwenai/qianwen-cli，实测基线 1.12.0）。登录态由 CLI 自行持久化，
// 插件不经手登录、不读取也不存储任何凭证文件。
//
// 成功态 stdout 为单个 JSON 对象（CLI 内部 nN 序列化产物）：
//   { individual: { edition, status, name, specCode, tiers: [{ tier,
//       windowType: 'weekly'|'monthly', usedPct, remainingPct, resetAt }],
//     weeklyCredits/monthlyCredits: { usedPct, remainingPct, resetTime },
//     harnessAllowances: [{ toolName, totalQuota, remainingQuota, quotaUnit }],
//     ... },
//     team: { status, seatSummaries: [{ seatType, seatCount, totalCredits,
//       remainingCredits, remainingPct, resetAt }], ... },
//     product, period, autoRenew, renewable, seatSummary, diagnostics }
// usedPct / remainingPct 为 0–100 百分数；totalQuota / remainingQuota /
// totalCredits 等额度字段为十进制字符串或数字。解析按"有哪些读哪些"宽容
// 处理：单字段缺失只丢该字段，全空 = 成功但无配额数据（ok + 空 quotas）。
//
// 失败态 CLI 以非零码退出，stderr 输出 {"error":{"code","message","exit_code"}}：
//   AUTH_REQUIRED（未登录）→ unconfigured；TOKEN_EXPIRED（过期）→ auth 错误
//   （「登录已过期」≠「未配置」，保留红点与重登指引）；其余按语义归类。

import { exec } from 'node:child_process'
import { promisify } from 'node:util'
import {
  AdapterError,
  AdapterUnconfiguredError,
  type QuotaEntry,
  isRecord,
  redact,
  toIsoTime,
  toNumber,
} from './model.ts'

/** 用量查询的固定子命令与参数（不含用户输入，shell 拼接无注入面） */
export const QIANWEN_STATUS_ARGS = ['subscription', 'tokenplan', 'status', '--format', 'json'] as const

/** 千问 Token Plan 用量（套餐名 + 归一化配额行） */
export interface QianwenUsage {
  planName?: string
  quotas: QuotaEntry[]
}

/** exec 的 promisify 形态（测试注入 stub，不派生真实子进程） */
export type ExecLike = (
  command: string,
  options: { timeout: number, windowsHide: boolean, maxBuffer: number },
) => Promise<{ stdout: string, stderr: string }>

const defaultExec: ExecLike = promisify(exec) as ExecLike

// windowType / credits 字段 → 统一配额语义
const WINDOW_KINDS: Record<string, QuotaEntry['kind']> = {
  'fiveHour': 'window-5h',
  '5h': 'window-5h',
  'weekly': 'weekly',
  'monthly': 'monthly',
}

const KIND_LABELS: Record<QuotaEntry['kind'], string> = {
  'window-5h': '5 小时窗口',
  'weekly': '每周',
  'monthly': '月度',
  'other': '其他',
}

/** 0–100 百分数归一（钳制 + 0.1% 精度，与百炼插件同口径） */
function toPercent(value: unknown): number | undefined {
  const n = toNumber(value)
  if (n === undefined) return undefined
  return Math.round(Math.min(Math.max(n, 0), 100) * 10) / 10
}

function kindOf(windowType: unknown): QuotaEntry['kind'] {
  return typeof windowType === 'string' ? (WINDOW_KINDS[windowType] ?? 'other') : 'other'
}

/** 一行信用窗口（tiers 条目或 *Credits 对象）→ QuotaEntry；无任何数据返回 undefined */
function windowEntry(kind: QuotaEntry['kind'], src: Record<string, unknown>): QuotaEntry | undefined {
  const percentUsed = toPercent(src.usedPct)
  const resetAt = toIsoTime(src.resetAt ?? src.resetTime)
  if (percentUsed === undefined && resetAt === undefined) return undefined
  return { kind, label: KIND_LABELS[kind], percentUsed, resetAt }
}

/**
 * 解析 qianwen CLI status 的成功态 JSON。
 * 个人信用窗口优先取 tiers（CLI 增强态），缺失时回落 weeklyCredits /
 * monthlyCredits / fiveHourCredits；Harness 专属额度与团队席位汇总归入
 * other 行（UI 直接显示 label）。
 */
export function parseQianwenUsage(json: unknown): QianwenUsage {
  if (!isRecord(json)) throw new AdapterError('parse', 'qianwen CLI 输出不是 JSON 对象')
  const individual = isRecord(json.individual) ? json.individual : undefined
  const team = isRecord(json.team) ? json.team : undefined
  const quotas: QuotaEntry[] = []

  // --- 个人信用窗口：tiers 优先，*Credits 回落 ---
  const tiers = Array.isArray(individual?.tiers) ? individual!.tiers : []
  for (const t of tiers) {
    if (!isRecord(t)) continue
    const kind = kindOf(t.windowType)
    const entry = windowEntry(kind, t)
    if (entry) {
      if (kind === 'other') entry.label = typeof t.tier === 'string' ? t.tier : String(t.windowType ?? '其他')
      quotas.push(entry)
    }
  }
  if (quotas.length === 0 && individual) {
    const credits: Array<[string, QuotaEntry['kind']]> = [
      ['fiveHourCredits', 'window-5h'],
      ['weeklyCredits', 'weekly'],
      ['monthlyCredits', 'monthly'],
    ]
    for (const [field, kind] of credits) {
      const src = individual[field]
      if (!isRecord(src)) continue
      const entry = windowEntry(kind, src)
      if (entry) quotas.push(entry)
    }
  }

  // --- Harness 专属额度（toolName + 总量/剩余，十进制字符串兼容） ---
  const allowances = Array.isArray(individual?.harnessAllowances) ? individual!.harnessAllowances : []
  for (const a of allowances) {
    if (!isRecord(a)) continue
    const limit = toNumber(a.totalQuota)
    const remaining = toNumber(a.remainingQuota)
    if (limit === undefined && remaining === undefined) continue
    const used =
      limit !== undefined && remaining !== undefined ? Math.max(limit - remaining, 0) : undefined
    quotas.push({
      kind: 'other',
      label: typeof a.toolName === 'string' && a.toolName.trim() !== '' ? a.toolName : 'Harness 额度',
      limit,
      used,
      remaining,
    })
  }

  // --- 团队席位汇总（remainingPct → percentUsed） ---
  const seats = Array.isArray(team?.seatSummaries) ? team!.seatSummaries : []
  for (const s of seats) {
    if (!isRecord(s)) continue
    const remainingPct = toPercent(s.remainingPct)
    const limit = toNumber(s.totalCredits)
    const remaining = toNumber(s.remainingCredits)
    const resetAt = toIsoTime(s.resetAt)
    if (remainingPct === undefined && limit === undefined && resetAt === undefined) continue
    quotas.push({
      kind: 'other',
      label: `团队 ${typeof s.seatType === 'string' ? s.seatType : '席位'}`,
      limit,
      used: limit !== undefined && remaining !== undefined ? Math.max(limit - remaining, 0) : undefined,
      remaining,
      percentUsed: remainingPct !== undefined ? Math.round((100 - remainingPct) * 10) / 10 : undefined,
      resetAt,
    })
  }

  const planName =
    typeof individual?.name === 'string' && individual.name.trim() !== ''
      ? individual.name
      : typeof json.product === 'string' && json.product.trim() !== ''
        ? json.product
        : undefined
  return { planName, quotas }
}

export interface FetchQianwenOptions {
  /** qianwen CLI 可执行名/路径（默认 PATH 上的 qianwen；测试注入） */
  cliPath?: string
  timeoutMs: number
  execImpl?: ExecLike
}

/** CLI 错误 envelope（非零退出时 stderr 的 JSON）→ 归类错误 */
function mapCliErrorEnvelope(envelope: Record<string, unknown>): AdapterError | AdapterUnconfiguredError | undefined {
  const error = isRecord(envelope.error) ? envelope.error : undefined
  if (!error) return undefined
  const code = typeof error.code === 'string' ? error.code : ''
  const message = typeof error.message === 'string' ? error.message : ''
  if (code === 'AUTH_REQUIRED') {
    return new AdapterUnconfiguredError('千问 CLI 未登录：请先执行 qianwen login（登录态由 CLI 持久化）')
  }
  if (code === 'TOKEN_EXPIRED') {
    return new AdapterError('auth', '千问 CLI 登录已过期：请重新执行 qianwen login')
  }
  if (code === 'NETWORK_ERROR') {
    return new AdapterError('network', `qianwen CLI 网络请求失败：${redact(message, [])}`)
  }
  if (code !== '') {
    return new AdapterError('unknown', `qianwen CLI 查询失败（${code}）：${redact(message, [])}`)
  }
  return undefined
}

/** 从 CLI 输出（stderr 优先）提取错误 envelope；无则 undefined */
function extractErrorEnvelope(stdout: unknown, stderr: unknown): Record<string, unknown> | undefined {
  for (const text of [stderr, stdout]) {
    if (typeof text !== 'string' || text.trim() === '') continue
    try {
      const parsed: unknown = JSON.parse(text)
      if (isRecord(parsed) && isRecord(parsed.error)) return parsed
    } catch {
      // 非 JSON 输出（如 shell 的「不是内部或外部命令」），继续看下一来源
    }
  }
  return undefined
}

function mapExecError(err: unknown, cli: string): AdapterError | AdapterUnconfiguredError {
  const e = err as NodeJS.ErrnoException & { stdout?: string, stderr?: string, killed?: boolean, signal?: string }
  if (e?.code === 'ENOENT') {
    return new AdapterUnconfiguredError(
      '未找到 qianwen CLI：请安装 npm i -g @qianwenai/qianwen-cli 并执行 qianwen login',
    )
  }
  // Windows shell 模式下 CLI 缺失表现为 cmd 的「不是内部或外部命令」而非 ENOENT
  const stderr = typeof e?.stderr === 'string' ? e.stderr : ''
  if (/not recognized|不是内部或外部命令|command not found/i.test(stderr)) {
    return new AdapterUnconfiguredError(
      '未找到 qianwen CLI：请安装 npm i -g @qianwenai/qianwen-cli 并执行 qianwen login',
    )
  }
  if (e?.killed === true || e?.signal === 'SIGTERM') {
    return new AdapterError('network', `qianwen CLI 查询超时（${cli}）`)
  }
  const envelope = extractErrorEnvelope(e?.stdout, e?.stderr)
  if (envelope) {
    const mapped = mapCliErrorEnvelope(envelope)
    if (mapped) return mapped
  }
  const detail = redact(stderr || (typeof e?.message === 'string' ? e.message : String(err)), [])
  return new AdapterError('unknown', `qianwen CLI 执行失败：${detail}`)
}

/** shell 模式下含空格的路径需加引号（默认 qianwen 无此问题） */
function shellCommand(cliPath: string): string {
  return cliPath.includes(' ') && !cliPath.startsWith('"') ? `"${cliPath}"` : cliPath
}

export async function fetchQianwenUsage(opts: FetchQianwenOptions): Promise<QianwenUsage> {
  const cli = opts.cliPath?.trim() || 'qianwen'
  const exec = opts.execImpl ?? defaultExec
  let stdout: string
  let stderr: string
  try {
    // exec 经 shell 派生 —— Windows 上 npm 全局 shim 是 qianwen.cmd/.ps1，
    // 直派生无法解析。命令串 = 受信 cliPath（含空格加引号）+ 固定常量子命令，
    // 无用户输入拼接，无注入面；用 exec 而非 execFile(args,{shell:true}) 以
    // 避开后者「参数不转义」的 DEP0190 告警。
    const command = `${shellCommand(cli)} ${QIANWEN_STATUS_ARGS.join(' ')}`
    const result = await exec(command, {
      timeout: opts.timeoutMs,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    })
    stdout = result.stdout
    stderr = result.stderr
  } catch (err) {
    throw mapExecError(err, cli)
  }

  let json: unknown
  try {
    json = JSON.parse(stdout)
  } catch {
    // 退出码 0 但 stdout 非 JSON：可能混入了告警文本，尝试错误 envelope 归类
    const envelope = extractErrorEnvelope(stdout, stderr)
    if (envelope) {
      const mapped = mapCliErrorEnvelope(envelope)
      if (mapped) throw mapped
    }
    throw new AdapterError('parse', 'qianwen CLI 输出不是合法 JSON')
  }
  if (isRecord(json) && isRecord(json.error)) {
    const mapped = mapCliErrorEnvelope(json)
    if (mapped) throw mapped
  }
  return parseQianwenUsage(json)
}
