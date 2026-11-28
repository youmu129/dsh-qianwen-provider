// 千问用量适配器与 store 行为校验：
// 1. parseQianwenUsage：CLI status JSON 的宽容解析（fixtures 按
//    @qianwenai/qianwen-cli 1.12.0 产物的 nN 序列化结构构造：tiers /
//    *Credits / harnessAllowances / team.seatSummaries）；
// 2. fetchQianwenUsage：固定子命令与参数、超时透传、错误
//    envelope 归类（AUTH_REQUIRED → unconfigured、TOKEN_EXPIRED → auth）、
//    CLI 缺失 / 超时 / 非法输出归类（execImpl stub 不派生真实子进程——
//    沙箱禁止 piped stdio 子进程）；
// 3. UsageStore：成功快照、失败保留 stale、未配置态、ensureFresh 幂等。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AdapterError, AdapterUnconfiguredError } from '../src/model.ts'
import {
  QIANWEN_STATUS_ARGS,
  fetchQianwenUsage,
  parseQianwenUsage,
  type ExecLike,
} from '../src/qianwen.ts'
import { UsageStore } from '../src/store.ts'

// ---------------------------------------------------------------------------
// fixtures（CLI 成功态 JSON 的使用子集）
// ---------------------------------------------------------------------------

const RESET_ISO = '2026-12-01T00:00:00.000Z'

/** 增强态：individual.tiers 单窗口（weekly）+ Harness 专属额度 */
const OK_TIERS = {
  individual: {
    edition: 'individual',
    status: 'active',
    name: 'Personal Pro',
    specCode: 'pro',
    tiers: [
      { tier: 'pro', windowType: 'weekly', usedPct: 36.25, remainingPct: 63.75, resetAt: RESET_ISO },
    ],
    harnessAllowances: [
      { toolName: 'DeepSeek Harness', totalQuota: '1000.5', remainingQuota: '900.25', quotaUnit: 'credits' },
    ],
  },
  team: { edition: 'team', status: 'not_subscribed' },
  product: 'Token Plan',
  diagnostics: [],
}

/** 非增强态：无 tiers，weeklyCredits / monthlyCredits 回落 */
const OK_CREDITS = {
  individual: {
    edition: 'individual',
    status: 'active',
    weeklyCredits: { usedPct: 20, remainingPct: 80, resetTime: RESET_ISO },
    monthlyCredits: { usedPct: 10.05, remainingPct: 89.95, resetTime: RESET_ISO },
  },
  diagnostics: [],
}

/** 团队态：seatSummaries 汇总 */
const OK_TEAM = {
  individual: { edition: 'individual', status: 'not_subscribed' },
  team: {
    edition: 'team',
    status: 'active',
    seatSummaries: [
      { seatType: 'pro', seatCount: 2, totalCredits: '2000', remainingCredits: '500', remainingPct: 25, resetAt: RESET_ISO },
    ],
  },
  product: 'Token Plan Team',
  diagnostics: [],
}

// ---------------------------------------------------------------------------
// parseQianwenUsage
// ---------------------------------------------------------------------------

test('parseQianwenUsage maps individual tiers (weekly) with 0.1% rounding and reset time', () => {
  const r = parseQianwenUsage(OK_TIERS)
  const weekly = r.quotas.find((q) => q.kind === 'weekly')
  assert.ok(weekly, 'tiers 的 weekly 窗口应归一为 weekly 行')
  assert.equal(weekly.label, '每周')
  assert.equal(weekly.percentUsed, 36.3) // Math.round(36.25×10)/10
  assert.equal(weekly.resetAt, RESET_ISO)
  assert.equal(r.planName, 'Personal Pro')
})

test('parseQianwenUsage maps harness allowances to other rows with decimal-string quotas', () => {
  const r = parseQianwenUsage(OK_TIERS)
  const harness = r.quotas.find((q) => q.kind === 'other')
  assert.ok(harness, 'harnessAllowances 应归一为 other 行')
  assert.equal(harness.label, 'DeepSeek Harness')
  assert.equal(harness.limit, 1000.5)
  assert.equal(harness.remaining, 900.25)
  assert.equal(harness.used, 100.25)
})

test('parseQianwenUsage falls back to weeklyCredits/monthlyCredits when tiers are absent', () => {
  const r = parseQianwenUsage(OK_CREDITS)
  assert.deepEqual(r.quotas.map((q) => q.kind), ['weekly', 'monthly'])
  assert.deepEqual(r.quotas.map((q) => q.percentUsed), [20, 10.1])
  assert.ok(r.quotas.every((q) => q.resetAt === RESET_ISO))
})

test('parseQianwenUsage maps team seatSummaries (remainingPct → percentUsed)', () => {
  const r = parseQianwenUsage(OK_TEAM)
  assert.equal(r.quotas.length, 1)
  const seat = r.quotas[0]
  assert.equal(seat.kind, 'other')
  assert.equal(seat.label, '团队 pro')
  assert.equal(seat.percentUsed, 75)
  assert.equal(seat.limit, 2000)
  assert.equal(seat.remaining, 500)
  assert.equal(seat.used, 1500)
  assert.equal(seat.resetAt, RESET_ISO)
  assert.equal(r.planName, 'Token Plan Team') // individual.name 缺失回落 product
})

test('parseQianwenUsage keeps unknown windowType as other with tier label', () => {
  const r = parseQianwenUsage({
    individual: { tiers: [{ tier: 'solo', windowType: 'daily', usedPct: 5 }] },
  })
  assert.equal(r.quotas.length, 1)
  assert.equal(r.quotas[0].kind, 'other')
  assert.equal(r.quotas[0].label, 'solo')
  assert.equal(r.quotas[0].percentUsed, 5)
})

test('parseQianwenUsage accepts empty object as ok with no quotas; rejects non-object', () => {
  assert.deepEqual(parseQianwenUsage({}).quotas, [])
  assert.deepEqual(parseQianwenUsage({ individual: { status: 'not_subscribed' } }).quotas, [])
  assert.throws(() => parseQianwenUsage('nope'), AdapterError)
  assert.throws(() => parseQianwenUsage([1, 2]), AdapterError)
})

// ---------------------------------------------------------------------------
// fetchQianwenUsage（execImpl stub 不派生真实子进程）
// ---------------------------------------------------------------------------

/** 成功态 stub：回显捕获的命令面并返回 fixture JSON */
function okExec(json: unknown, capture?: { command?: string, options?: any }): ExecLike {
  return async (command, options) => {
    if (capture) {
      capture.command = command
      capture.options = options
    }
    return { stdout: JSON.stringify(json), stderr: '' }
  }
}

/** 失败态 stub：模拟 exec 非零退出 rejection（携带 stdout/stderr） */
function failExec(fields: Record<string, unknown>): ExecLike {
  return async () => {
    throw Object.assign(new Error('Command failed'), fields)
  }
}

const AUTH_ENVELOPE = JSON.stringify({
  error: { code: 'AUTH_REQUIRED', message: 'Not authenticated. Run: qianwen login', exit_code: 2 },
})

test('fetchQianwenUsage runs the fixed status subcommand with timeout', async () => {
  const capture: { command?: string, options?: any } = {}
  const r = await fetchQianwenUsage({ timeoutMs: 12345, execImpl: okExec(OK_TIERS, capture) })
  assert.equal(capture.command, `qianwen ${QIANWEN_STATUS_ARGS.join(' ')}`)
  assert.equal(capture.command, 'qianwen subscription tokenplan status --format json')
  assert.equal(capture.options.timeout, 12345)
  assert.equal(capture.options.windowsHide, true)
  assert.ok(r.quotas.length >= 1)
})

test('fetchQianwenUsage honors custom cliPath and quotes paths with spaces', async () => {
  const capture: { command?: string } = {}
  await fetchQianwenUsage({ cliPath: 'C:\\my tools\\qianwen.cmd', timeoutMs: 1000, execImpl: okExec({}, capture) })
  assert.equal(capture.command, '"C:\\my tools\\qianwen.cmd" subscription tokenplan status --format json')
})

test('fetchQianwenUsage maps AUTH_REQUIRED envelope to unconfigured', async () => {
  await assert.rejects(
    () => fetchQianwenUsage({ timeoutMs: 1000, execImpl: failExec({ code: 2, stdout: '', stderr: AUTH_ENVELOPE }) }),
    AdapterUnconfiguredError,
  )
})

test('fetchQianwenUsage maps TOKEN_EXPIRED to auth (expired ≠ unconfigured)', async () => {
  const stderr = JSON.stringify({ error: { code: 'TOKEN_EXPIRED', message: 'Token expired. Run: qianwen login', exit_code: 2 } })
  try {
    await fetchQianwenUsage({ timeoutMs: 1000, execImpl: failExec({ code: 2, stdout: '', stderr }) })
    assert.fail('应抛 AdapterError')
  } catch (e) {
    assert.ok(e instanceof AdapterError)
    assert.equal(e.kind, 'auth')
    assert.ok(!(e instanceof AdapterUnconfiguredError), '过期不得折叠为 unconfigured（否则 UI 无差异淡点）')
    assert.ok(e.message.includes('qianwen login'), '错误信息保留重登指引')
  }
})

test('fetchQianwenUsage maps NETWORK_ERROR envelope to network error', async () => {
  const stderr = JSON.stringify({ error: { code: 'NETWORK_ERROR', message: 'API unreachable. Check your network connection.', exit_code: 3 } })
  await assert.rejects(
    () => fetchQianwenUsage({ timeoutMs: 1000, execImpl: failExec({ code: 3, stdout: '', stderr }) }),
    (e: unknown) => e instanceof AdapterError && e.kind === 'network',
  )
})

test('fetchQianwenUsage maps missing CLI (ENOENT / shell not-recognized) to unconfigured', async () => {
  await assert.rejects(
    () => fetchQianwenUsage({ timeoutMs: 1000, execImpl: failExec({ code: 'ENOENT' }) }),
    AdapterUnconfiguredError,
  )
  await assert.rejects(
    () => fetchQianwenUsage({
      timeoutMs: 1000,
      execImpl: failExec({ code: 1, stderr: "'qianwen' is not recognized as an internal or external command" }),
    }),
    AdapterUnconfiguredError,
  )
})

test('fetchQianwenUsage maps killed child (timeout) to network error', async () => {
  await assert.rejects(
    () => fetchQianwenUsage({ timeoutMs: 1000, execImpl: failExec({ killed: true, signal: 'SIGTERM' }) }),
    (e: unknown) => e instanceof AdapterError && e.kind === 'network',
  )
})

test('fetchQianwenUsage maps malformed stdout to parse error', async () => {
  const badJson: ExecLike = async () => ({ stdout: 'not json', stderr: '' })
  await assert.rejects(
    () => fetchQianwenUsage({ timeoutMs: 1000, execImpl: badJson }),
    (e: unknown) => e instanceof AdapterError && e.kind === 'parse',
  )
})

test('fetchQianwenUsage maps error envelope even on zero exit (defensive)', async () => {
  const envelopeExit0: ExecLike = async () => ({ stdout: AUTH_ENVELOPE, stderr: '' })
  await assert.rejects(
    () => fetchQianwenUsage({ timeoutMs: 1000, execImpl: envelopeExit0 }),
    AdapterUnconfiguredError,
  )
})

// ---------------------------------------------------------------------------
// UsageStore
// ---------------------------------------------------------------------------

test('UsageStore keeps ok snapshot with quotas', async () => {
  const store = new UsageStore(async () => parseQianwenUsage(OK_TIERS))
  await store.refresh()
  const snap = store.snapshot()
  assert.equal(snap?.status, 'ok')
  assert.ok(snap!.quotas.length >= 1)
  assert.equal(snap?.planName, 'Personal Pro')
  assert.ok(snap?.fetchedAt)
})

test('UsageStore keeps ok snapshot with empty quotas (not-subscribed form)', async () => {
  const store = new UsageStore(async () => parseQianwenUsage({}))
  await store.refresh()
  const snap = store.snapshot()
  assert.equal(snap?.status, 'ok')
  assert.deepEqual(snap?.quotas, [])
})

test('UsageStore preserves last ok data with stale flag on later failure', async () => {
  let fail = false
  const store = new UsageStore(async () => {
    if (fail) throw new AdapterError('network', 'qianwen CLI 查询超时')
    return parseQianwenUsage(OK_TIERS)
  })
  await store.refresh()
  fail = true
  await store.refresh()
  const snap = store.snapshot()
  assert.equal(snap?.status, 'error')
  assert.equal(snap?.stale, true)
  assert.ok(snap!.quotas.length >= 1)
  assert.equal(snap?.error?.kind, 'network')
})

test('UsageStore maps unconfigured error without error field', async () => {
  const store = new UsageStore(async () => {
    throw new AdapterUnconfiguredError('千问 CLI 未登录')
  })
  await store.refresh()
  const snap = store.snapshot()
  assert.equal(snap?.status, 'unconfigured')
  assert.equal(snap?.error, undefined)
})

test('UsageStore ensureFresh only refreshes once when a snapshot exists', async () => {
  let calls = 0
  const store = new UsageStore(async () => {
    calls += 1
    return parseQianwenUsage(OK_TIERS)
  })
  await store.ensureFresh()
  await store.ensureFresh()
  assert.equal(calls, 1)
  assert.equal(store.snapshot()?.status, 'ok')
})

test('UsageStore ensureFresh surfaces error snapshot from a failing adapter', async () => {
  const store = new UsageStore(async () => {
    throw new AdapterError('parse', 'qianwen CLI 输出不是合法 JSON')
  })
  await store.ensureFresh()
  assert.equal(store.snapshot()?.status, 'error')
  assert.equal(store.snapshot()?.error?.kind, 'parse')
})
