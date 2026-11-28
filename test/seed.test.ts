// 播种器静态校验（迁自 dsh-aliyun-bailian-provider 的 seed.test.ts）：
// 1. 种子 profile 满足 llm-pi-ai 手写路由的硬性要求（api、baseURL、非空
//    models —— 缺失会提交到 Host 才被拒）；
// 2. 目标配置守卫：关键字段与用户给定的 qianwen-token-plan 目标一致；
// 3. patch 不目标 `llm-pi-ai` 行（多 bundle 覆盖问题的回归守卫）；
// 4. shouldSeed 判定：路由缺失或与种子不深度一致（任意层来源）即覆写，
//    深度一致才跳过；
// 5. apply 等 loader settle 后再注册用量路由（挂载顺序回归守卫）；
// 6. seed 对不匹配路由经 settings 服务覆写为种子（apply 级回归守卫）。
// 注：用量路由的取数行为在 qianwen.test.ts 以 execImpl stub 校验——沙箱
// 禁止派生子进程（piped stdio EPERM），apply 级测试只断言路由注册。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, name, ROUTE, seedProfile, shouldSeed } from '../src/index.ts'

const root = fileURLToPath(new URL('..', import.meta.url))

test('seed profile satisfies the hand-declared route requirements', () => {
  const profile = seedProfile()
  assert.ok(profile.api.length > 0, 'api 必填')
  assert.ok(/^https?:\/\//.test(profile.baseURL), 'baseURL 必须是 http(s) URL')
  assert.ok(profile.apiKeyEnv.length > 0, 'apiKeyEnv 必填（凭证引用名）')
  assert.ok(profile.models.length > 0, '手写路由至少一个模型，否则 Host 以 resolves no models 拒绝')
  for (const model of profile.models) {
    assert.ok(model.id.length > 0, '模型 id 必填')
    assert.ok(model.contextWindow > 0, '模型 contextWindow 必须为正')
    assert.ok(model.input.length > 0, '模型 input 非空')
    assert.ok(Object.keys(model.reasoningEfforts).length > 0, '模型需声明推理等级映射')
  }
})

test('seed profile matches the qianwen-token-plan target configuration', () => {
  const profile = seedProfile()
  assert.equal(profile.displayName, 'Qianwen Token Plan')
  assert.equal(profile.apiKeyEnv, 'QIANWEN_API_KEY')
  assert.equal(profile.api, 'openai-completions')
  assert.equal(profile.baseURL, 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1')
  assert.equal(profile.reasoning, 'high')
  // compat 段沿用百炼种子（同为 OpenAI 兼容端点）
  assert.deepEqual(profile.compat, { supportsDeveloperRole: false, maxTokensField: 'max_tokens' })
  assert.deepEqual(
    profile.models.map((m) => m.id),
    ['qwen4-max', 'deepseek-v4.1-flash-1017', 'deepseek-v4-pro-0813', 'glm-5.3'],
  )
  const byId = new Map(profile.models.map((m) => [m.id, m]))
  // qwen 系列沿用同一推理等级映射（off: null = 等级存在、线上不发送）
  const qwen = byId.get('qwen4-max')!
  assert.equal(qwen.name, 'Qwen-4-Max')
  assert.equal(qwen.contextWindow, 1000000)
  assert.deepEqual(qwen.reasoningEfforts, { off: null, low: 'low', high: 'medium', max: 'xhigh' })
  assert.deepEqual(qwen.input, ['text', 'image'])
  // deepseek-v4.1-flash-1017 规格沿用百炼 deepseek-v4.1-flash
  const flash = byId.get('deepseek-v4.1-flash-1017')!
  assert.deepEqual(flash.reasoningEfforts, { off: null, low: 'low', high: 'high', max: 'max' })
  assert.deepEqual(flash.input, ['text', 'image'])
  assert.deepEqual(byId.get('deepseek-v4-pro-0813')!.input, ['text'])
  // glm 模型不声明 off/low（与百炼基准一致）
  assert.deepEqual(byId.get('glm-5.3')!.reasoningEfforts, { high: 'high', max: 'max' })
})

test('patch inserts own row and never targets the llm-pi-ai row', () => {
  const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
  assert.ok(patch.includes('- id: dsh-qianwen-provider'), 'patch 应插入 dsh-qianwen-provider 自身挂载行')
  assert.ok(!/^\s*-\s+id:\s*llm-pi-ai\s*$/m.test(patch),
    'patch 不得目标 llm-pi-ai 行（整行替换会覆盖其他 bundle 的 providers）')
})

test('shouldSeed overwrites when the route is missing or does not match the seed', () => {
  // 缺失 / 其他路由 → 需要播种
  assert.equal(shouldSeed(undefined), true)
  assert.equal(shouldSeed({}), true)
  assert.equal(shouldSeed({ 'bailian-token-plan': {} }), true)
  // 与种子深度一致（无论来自哪个层）才跳过
  assert.equal(shouldSeed({ 'qianwen-token-plan': seedProfile() }), false)
  // 存在但不匹配：空对象 / 滞后快照（缺新模型）/ 用户编辑 → 覆写为种子
  assert.equal(shouldSeed({ 'qianwen-token-plan': {} }), true)
  const stale = seedProfile()
  stale.models = stale.models.slice(1)
  assert.equal(shouldSeed({ 'qianwen-token-plan': stale }), true)
  const edited = seedProfile()
  edited.displayName = 'My Qianwen'
  assert.equal(shouldSeed({ 'qianwen-token-plan': edited }), true)
})

test('seed overwrites a mismatched route through the settings service', async () => {
  // apply 级守卫：生效路由与种子不一致（如滞后快照缺新模型）时，
  // 经 settings.update 按 provider 键覆写为种子；一致时不产生写入。
  const updates: Array<[string, unknown]> = []
  const makeSettings = (mismatch: boolean) => ({
    describe: () => [
      { ns: 'llm-pi-ai', value: { providers: { 'qianwen-token-plan': mismatch ? {} : seedProfile() } } },
    ],
    update: async (ns: string, patch: unknown) => {
      updates.push([ns, patch])
    },
  })
  const makeCtx = (mismatch: boolean) => ({
    logger: { warn: () => {}, info: () => {} },
    loader: { await: async () => {} },
    get: (n: string) => (n === 'settings' ? makeSettings(mismatch) : undefined),
    interval: () => () => {},
    effect: () => {},
  })
  // 不一致 → 恰好写入一次，payload 为种子
  apply(makeCtx(true), resolvedConfig())
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(updates.length, 1, '不匹配时应恰好写入一次')
  const [ns, patch] = updates[0] as [string, { providers: Record<string, unknown> }]
  assert.equal(ns, 'llm-pi-ai')
  assert.deepEqual(patch.providers[ROUTE], seedProfile())
  // 一致 → 不再写入
  apply(makeCtx(false), resolvedConfig())
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(updates.length, 1, '与种子一致时不应写入')
})

test('apply defers usage API setup until loader settles (mount-order fix)', async () => {
  // 回归守卫：apply 期 ctx.get('connection')（strict）只返回 ACTIVE 实现，
  // 而 apply 时 connection 尚未挂载——立即取会拿到 undefined，路由不注册，
  // pill 取数 404。正确行为：等 loader settle 再取。
  const routes: string[] = []
  let settled = false
  const connection = { fetch: { register: (r: { path: string }) => { routes.push(r.path); return () => {} } } }
  const mockCtx = {
    logger: { warn: () => {}, info: () => {} },
    loader: { await: async () => { settled = true } },
    get(name: string) {
      // 仅在 loader settle 后才提供 connection（模拟挂载顺序）
      return name === 'connection' && settled ? connection : undefined
    },
    interval: () => () => {},
    effect: () => {},
  }
  apply(mockCtx, resolvedConfig())
  assert.equal(settled, true, 'loader.await 已被消费')
  // 等待微任务链（loader.await().then(...)）落定
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.ok(routes.includes('/api/qianwen-usage/usage'), 'settle 后应注册 usage 路由')
  assert.ok(routes.includes('/api/qianwen-usage/refresh'), 'settle 后应注册 refresh 路由')
  assert.equal(name, 'dsh-qianwen-provider')
})

/** apply 收到的是 schema 解析后的完整 config，测试直接给等价形状 */
function resolvedConfig(cliPath = '') {
  return {
    usage: {
      cliPath,
      pollIntervalMs: 0,
      requestTimeoutMs: 1000,
    },
  }
}
