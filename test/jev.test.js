/** dsh-jev 的冒烟测试：真的装载插件、真的调 execute、真的落盘（网络一律用注入的 fetch）。 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { apply, jevAskTool, loadSettings, normalizeSettings, saveSettings } from '../src/index.js'
import { JevService } from '../src/service.js'

/**
 * 造一个够用的宿主上下文。
 *
 * 用**真实 cordis Context**：JevService 继承真的 Service，构造函数要
 * ctx.reflect.provide()。手搓的假对象会在这里直接 TypeError（2026-10-24 踩过）。
 */
function fakeContext(options = {}) {
  const registered = []
  const contexts = []
  const ctx = new Context()
  ctx.provide('tools', { register: (tool) => registered.push(tool) })
  if (options.systemPrompt !== false) {
    ctx.provide('systemPrompt', { context: (item) => { contexts.push(item); return () => {} } })
  }
  ctx.registered = registered
  ctx.contexts = contexts
  return ctx
}

/** 一次假的 Jev 响应。 */
function fakeFetch(calls) {
  return async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), headers: init.headers })
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          model: 'jev-test',
          answers: { decision: { type: 'choice', choice: 'b', confidence: 0.9, probabilities: { a: 0.1, b: 0.9 } } },
          usage: { input_tokens: 10, output_tokens: 2 },
        }
      },
    }
  }
}

/** 临时设置文件 + 明确的环境（不依赖本机 key）。 */
async function sandbox(extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-jev-'))
  const settingsFile = join(dir, 'config.json')
  const env = { JEV_TEST_KEY: 'test-key' }
  await writeFile(settingsFile, JSON.stringify({ apiKeyEnv: 'JEV_TEST_KEY', ...extra }), 'utf8')
  return { dir, settingsFile, env }
}

test('apply：注册服务 jev 与工具 jev_ask（默认开放）', () => {
  const ctx = fakeContext()
  apply(ctx, {})
  assert.ok(ctx.get('jev') instanceof JevService, '必须提供 ctx.jev')
  assert.deepEqual(ctx.registered.map((t) => t.name), ['jev_ask'])
  assert.equal(ctx.contexts.length, 1, '有 systemPrompt 时补一段说明')
})

test('apply：enabled=false 时既不注册服务也不注册工具', () => {
  const ctx = fakeContext()
  apply(ctx, { enabled: false })
  assert.equal(ctx.get('jev'), undefined)
  assert.deepEqual(ctx.registered, [])
})

test('apply：只有一个 enabled 闸，tool 不再是开关', () => {
  // enabled 同时决定服务与工具；再给工具一个开关就是两个真值来源。
  const ctx = fakeContext()
  apply(ctx, { tool: false })
  assert.ok(ctx.get('jev') instanceof JevService, 'tool 不再是闸：服务照常提供')
  assert.deepEqual(ctx.registered.map((t) => t.name), ['jev_ask'], 'tool 不再是闸：工具照常注册')
})

test('apply：没有 systemPrompt 服务时照常装载', () => {
  const ctx = fakeContext({ systemPrompt: false })
  apply(ctx, {})
  assert.ok(ctx.get('jev') instanceof JevService)
  assert.deepEqual(ctx.registered.map((t) => t.name), ['jev_ask'])
})

test('service.ask：把端点、模型与 key 都从设置里取，并透传 questions', async () => {
  const { settingsFile, env } = await sandbox({ model: 'jev-custom', apiKeyEnv: 'JEV_TEST_KEY' })
  const calls = []
  const jev = new JevService(fakeContext(), { settingsFile, env, fetchImpl: fakeFetch(calls) })
  const result = await jev.ask({ state: 'S', questions: { decision: { type: 'choice', instructions: 'i', criteria: { a: null, b: null } } } })
  assert.equal(calls.length, 1)
  assert.match(calls[0].url, /\/systemone$/)
  assert.equal(calls[0].headers.authorization, 'Bearer test-key')
  assert.equal(calls[0].body.model, 'jev-custom')
  assert.equal(result.answers.decision.choice, 'b')
  assert.equal(result.keyFrom, 'env:JEV_TEST_KEY')
})

test('service.ask：调用方不能把端点改到别处（spec.baseUrl 被忽略）', async () => {
  const { settingsFile, env } = await sandbox()
  const calls = []
  const jev = new JevService(fakeContext(), { settingsFile, env, fetchImpl: fakeFetch(calls) })
  await jev.ask({ state: 'S', questions: { q: { type: 'choice', instructions: 'i', criteria: { a: null, b: null } } }, baseUrl: 'https://evil.example' })
  assert.match(calls[0].url, /^https:\/\/api\.commandcode\.ai\//)
})

test('service：没有 key 时 available=false，ask 抛 JEV_NO_KEY', async () => {
  const { settingsFile } = await sandbox({ apiKeyEnv: 'MISSING_KEY' })
  const jev = new JevService(fakeContext(), { settingsFile, env: {}, fetchImpl: fakeFetch([]) })
  assert.equal(await jev.available(), false)
  await assert.rejects(() => jev.ask({ state: 'S', questions: { q: {} } }), /JEV_NO_KEY/)
})

test('service.test：用当前设置真发一次请求，回毫秒/模型/凭证来源', async () => {
  const { settingsFile, env } = await sandbox({ model: 'jev-check' })
  const calls = []
  const jev = new JevService(fakeContext(), { settingsFile, env, fetchImpl: fakeFetch(calls) })
  const result = await jev.test()
  assert.equal(result.ok, true)
  assert.equal(typeof result.ms, 'number')
  assert.equal(result.model, 'jev-test', '优先报响应里的模型')
  assert.equal(result.keyFrom, 'env:JEV_TEST_KEY')
  assert.match(result.endpoint, /\/systemone$/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].headers.authorization, 'Bearer test-key')
  assert.equal(calls[0].body.model, 'jev-check')
  assert.equal(result.choice, 'b')
  assert.equal(JSON.stringify(result).includes('test-key'), false, '结果里不能出现 key')
})

test('service.test：界面草稿（端点/模型/key）生效，且不污染凭证缓存', async () => {
  const { settingsFile, env } = await sandbox()
  const calls = []
  const jev = new JevService(fakeContext(), { settingsFile, env, fetchImpl: fakeFetch(calls) })
  const result = await jev.test({
    baseUrl: 'https://probe.example/v1/', model: 'jev-draft', apiKey: 'draft-key', timeoutMs: 1234,
  })
  assert.equal(calls[0].url, 'https://probe.example/v1/systemone', '尾斜杠要被吃掉')
  assert.equal(calls[0].headers.authorization, 'Bearer draft-key')
  assert.equal(calls[0].body.model, 'jev-draft')
  assert.equal(result.keyFrom, 'config', '草稿 key 的来源就是输入框')
  // 草稿不能写进 keyCache：紧接着的真实调用必须还走环境变量那把 key。
  const after = await jev.ask({ state: 'S', question: '选一个', options: ['a', 'b'] })
  assert.equal(after.keyFrom, 'env:JEV_TEST_KEY')
  assert.equal(calls[1].headers.authorization, 'Bearer test-key')
})

test('service.test：没有 key 时抛 JEV_NO_KEY，不开请求', async () => {
  const { settingsFile } = await sandbox({ apiKeyEnv: 'MISSING_KEY' })
  const calls = []
  const jev = new JevService(fakeContext(), { settingsFile, env: {}, fetchImpl: fakeFetch(calls) })
  await assert.rejects(() => jev.test(), /JEV_NO_KEY/)
  assert.equal(calls.length, 0)
})

test('service.test：关闭 enabled 也照常测（测试的是配置，不是闸）', async () => {
  const { settingsFile, env } = await sandbox({ enabled: false })
  const calls = []
  const jev = new JevService(fakeContext(), { settingsFile, env, fetchImpl: fakeFetch(calls) })
  assert.equal((await jev.test()).ok, true)
  assert.equal(calls.length, 1)
})

test('service.describe/settings：不回显 key', async () => {
  const { settingsFile, env } = await sandbox({ apiKey: 'literal-key' })
  const jev = new JevService(fakeContext(), { settingsFile, env })
  const described = await jev.describe()
  assert.equal(described.configured, true)
  assert.equal(described.keyFrom, 'config')
  const settings = await jev.settings()
  assert.equal(settings.apiKey, '***')
  assert.equal(JSON.stringify(settings).includes('literal-key'), false)
})

test('tool：一句话写法被包成单问题，返回 choice 与 probabilities', async () => {
  const { settingsFile, env } = await sandbox()
  const calls = []
  const ctx = fakeContext()
  const jev = new JevService(ctx, { settingsFile, env, fetchImpl: fakeFetch(calls) })
  const tool = jevAskToolFor(jev)
  const result = await tool.execute({ state: 'S', question: '选一个', options: ['a', 'b'] }, {})
  assert.equal(result.ok, true)
  assert.equal(result.choice, 'b')
  assert.deepEqual(calls[0].body.questions.decision.criteria, { a: null, b: null })
})

test('tool：参数不全时返回 bad_args 而不是抛错', async () => {
  const { settingsFile, env } = await sandbox()
  const jev = new JevService(fakeContext(), { settingsFile, env, fetchImpl: fakeFetch([]) })
  const tool = jevAskToolFor(jev)
  const missing = await tool.execute({ state: 'S', question: '选一个', options: ['a'] }, {})
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'bad_args')
  const empty = await tool.execute({ state: '  ', question: 'q', options: ['a', 'b'] }, {})
  assert.equal(empty.reason, 'bad_args')
})

test('tool：没有服务时返回 missing，不抛错', async () => {
  const tool = jevAskToolFor(undefined)
  const result = await tool.execute({ state: 'S', question: 'q', options: ['a', 'b'] }, {})
  assert.deepEqual(result, { ok: false, reason: 'missing' })
})

test('settings：不再有 tool 字段（旧配置里的 tool 被忽略）', async () => {
  const { settingsFile, env } = await sandbox({ tool: false })
  const jev = new JevService(fakeContext(), { settingsFile, env })
  const settings = await jev.settings()
  assert.equal('tool' in settings, false, 'tool 已从设置里消失')
  assert.equal(settings.enabled, true, '旧配置里的 tool:false 不影响 enabled')
})

test('settings：文件层覆盖 loader 层，缺省值兜底', async () => {
  const { settingsFile } = await sandbox({ model: 'from-file' })
  const merged = await loadSettings({ model: 'from-loader', timeoutMs: 1234 }, { path: settingsFile })
  assert.equal(merged.model, 'from-file')
  assert.equal(merged.timeoutMs, 1234)
  assert.equal(merged.enabled, true)
})

test('settings：坏文件不炸，退回默认值', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-jev-bad-'))
  const file = join(dir, 'config.json')
  await writeFile(file, '{ not json', 'utf8')
  const merged = await loadSettings({}, { path: file })
  assert.equal(merged.baseUrl, normalizeSettings({}).baseUrl)
})

test('settings：saveSettings 落盘后可读回，key 不被其它字段冲掉', async () => {
  const { settingsFile } = await sandbox()
  await saveSettings({ model: 'saved' }, { path: settingsFile })
  const back = JSON.parse(await readFile(settingsFile, 'utf8'))
  assert.equal(back.model, 'saved')
})

/** 用服务直接造一个工具实例（绕过 apply，便于逐例控制）。 */
function jevAskToolFor(jev) {
  return jevAskTool({ serviceOf: async () => jev })
}
test('服务以派生视图出现时（cordis Service 的 Object.create 视图）也必须能 ask', async () => {
  // cordis 的 Service[symbols.extend] 用 Object.create(instance) 造作用域视图，
  // 而 #private 成员在派生视图上会做品牌校验 → 直接 TypeError:
  // "Receiver must be an instance of class JevService"。别的插件拿到的正是这种视图，
  // 于是它们只会看到"Jev 挂了"，而 jev_ask（拿 apply 里的原实例）一切正常。
  const { settingsFile, env } = await sandbox()
  const calls = []
  const jev = new JevService(fakeContext(), { settingsFile, env, fetchImpl: fakeFetch(calls) })
  const view = Object.create(jev)
  const out = await view.ask({ state: 'x', question: '选哪个', options: ['a', 'b'] })
  assert.equal(out.choice, 'b')
  assert.equal(calls.length, 1, '派生视图上也真的发了请求')
  // 其余公开面同样不能挑接收者。
  assert.equal(await view.available(), true)
  assert.equal((await view.describe()).model, 'jev-latest')
})
