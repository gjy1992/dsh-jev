/**
 * ctx.jev：Jev 服务的**远程代理**形态。
 *
 * ## 为什么服务不能把凭证绑在 agent 作用域上
 *
 * DSH 里每个 agent 有自己的 agent.ctx（createScope → ctx.plugin(scope) → ctx.extend），
 * 而插件只装载一次。本服务的配置与凭证绑在**装载它的那个 fiber** 上，所以：
 *   - agent 作用域里 ctx.get('jev') 拿到的就是同一份配置；
 *   - 插件卸载时 cordis 自动撤销注册，不需要手写 dispose；
 *   - 凭证缓存挂在 this 上，HMR 之后不会残留旧 key。
 *
 * ## 为什么调用方拿不到端点
 *
 * ask() 只允许覆盖 model / timeoutMs / signal：端点和凭证永远取自设置。
 * 让调用方带 baseUrl 就等于让任何插件把 key 发到自己的服务器上。
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { Service } from '@deepseek-ai/cordis'
import { QUESTION_ID, askJevQuestions, buildChoiceQuestion, resolveJevApiKey } from './client.js'
import { loadSettings, saveSettings } from './settings.js'

/** 凭证缓存的有效期：改完 credentials 文件不必重启。 */
const KEY_TTL_MS = 10_000

/** Jev 服务：注册名 'jev'。 */
export class JevService extends Service {
  /**
   * @param {object} ctx - 装载它的宿主上下文。
   * @param {object} [options] - 参数。
   * @param {object} [options.loaderConfig] - 插件配置（作为设置默认值层）。
   * @param {NodeJS.ProcessEnv} [options.env] - 环境变量表，测试可注入。
   * @param {typeof fetch} [options.fetchImpl] - fetch 实现，测试可注入。
   * @param {string} [options.settingsFile] - 设置文件路径，测试可注入。
   */
  constructor(ctx, options = {}) {
    super(ctx, 'jev')
    this.loaderConfig = options.loaderConfig ?? {}
    this.env = options.env ?? process.env
    this.fetchImpl = options.fetchImpl
    this.settingsFile = options.settingsFile
    this.keyCache = { credential: undefined, at: 0 }
  }

  /**
   * 当前生效的设置（**不含 key 本身**）。
   * @returns {Promise<object>} 设置快照。
   */
  async settings() {
    const settings = await loadSettings(this.loaderConfig, this.settingsOptions())
    return {
      ...settings,
      apiKey: settings.apiKey === '' ? '' : '***',
      endpoint: settings.baseUrl.replace(/\/+$/, '') + '/systemone',
    }
  }

  /**
   * 是否有可用凭证（不发请求）。
   * @returns {Promise<boolean>} 是否可用。
   */
  async available() {
    return (await this.resolveCredential()) !== undefined
  }

  /**
   * 端点/模型/凭证来源的可观测性（绝不回显 key）。
   * @returns {Promise<object>} { configured, keyFrom, endpoint, model, enabled }。
   */
  async describe() {
    const settings = await loadSettings(this.loaderConfig, this.settingsOptions())
    const credential = await this.resolveCredential(settings)
    return {
      configured: credential !== undefined,
      keyFrom: credential === undefined ? null : credential.from,
      endpoint: settings.baseUrl.replace(/\/+$/, '') + '/systemone',
      model: settings.model,
      enabled: settings.enabled,
    }
  }

  /**
   * 一次 HTTP 往返，回答一组类型化问题。
   *
   * @param {object} spec - 调用参数。
   * @param {string} spec.state - 要评估的文本。
   * @param {Record<string, object>} spec.questions - id → 问题体。
   * @param {string} [spec.model] - 覆盖模型。
   * @param {number} [spec.timeoutMs] - 覆盖超时。
   * @param {AbortSignal} [spec.signal] - 取消信号。
   * @returns {Promise<{ answers: object, model?: string, usage?: object, keyFrom: string }>} 原始答案。
   * @throws {Error} 设置关了、没 key、HTTP 失败或响应不合形状。
   */
  async ask(spec) {
    const settings = await loadSettings(this.loaderConfig, this.settingsOptions())
    if (settings.enabled === false) throw new Error('JEV_DISABLED: dsh-jev 在设置里被关闭了')
    const credential = await this.resolveCredential(settings)
    if (credential === undefined) throw new Error('JEV_NO_KEY: 没有可用的 Jev 凭证')
    // 两种形状都接：结构化 questions 直接转发；只给 question/options 时包成单问题，
    // 并把 decision 的答案提升到顶层——与客户端 askJev() 的单问糖完全一致。
    const single = !(spec.questions && typeof spec.questions === 'object')
    const questions = single
      ? { decision: buildChoiceQuestion({ question: spec.question, options: spec.options }) }
      : spec.questions
    const out = await askJevQuestions({
      state: spec.state,
      questions,
      baseUrl: settings.baseUrl,
      model: spec.model ?? settings.model,
      timeoutMs: spec.timeoutMs ?? settings.timeoutMs,
      // **总是传已解析的 key + 注入的 env**：askJevQuestions 会再走一次凭证链，
      // 不传的话它会去读 process.env 和真实的 ~/.dsh/.credentials.yaml——
      // 于是 keyFrom 与真正发出去的 key 对不上（测试注入的 env 被本机 key 抢答）。
      apiKey: credential.key,
      env: this.env,
      ...(spec.signal === undefined ? {} : { signal: spec.signal }),
      fetchImpl: this.fetchImpl,
    })
    // keyFrom 报**凭证真实的来源**（env / credentials 文件），而不是我们这里
    // 为了绕开二次解析而传字面 key 造成的 'config'。
    const stamped = { ...out, keyFrom: credential.from }
    if (!single) return stamped
    const answer = stamped.answers && stamped.answers.decision
    return {
      ...stamped,
      choice: answer && typeof answer.choice === 'string' ? answer.choice : '',
      ...(answer && typeof answer.confidence === 'number' ? { confidence: answer.confidence } : {}),
      ...(answer && answer.probabilities && typeof answer.probabilities === 'object' ? { probabilities: answer.probabilities } : {}),
    }
  }

  /**
   * 读本服务自己的设置（**未脱敏**，仅供宿主侧的设置页读写用）。
   *
   * 路由必须走这里而不是直接 loadSettings()：服务可能带着注入的 settingsFile
   * （测试、或将来多 profile 各一套），两边读不同的文件就是两个真相来源。
   *
   * @returns {Promise<object>} 规范化设置。
   */
  async loadSettings() {
    return await loadSettings(this.loaderConfig, this.settingsOptions())
  }

  /**
   * 写本服务自己的设置。
   * @param {object} patch - 要覆盖的字段。
   * @returns {Promise<object>} 写入后的设置。
   */
  async saveSettings(patch) {
    return await saveSettings(patch, this.settingsOptions())
  }

  /**
   * 丢弃凭证缓存。设置页刚改完 key 时调用，下一次读立刻反映新值。
   * @returns {void}
   */
  refresh() {
    this.keyCache = { credential: undefined, at: 0 }
  }

  /**
   * 设置文件的读取选项。
   *
   * **必须是公开方法，不能是 `#private`**：cordis 的 Service 在作用域里可能以
   * `Object.create(instance)` 的派生视图出现（Service[symbols.extend]），而私有字段/
   * 方法会做品牌校验——在派生视图上调用会直接抛
   * `TypeError: Receiver must be an instance of class JevService`。
   * 这条路径（`ctx.get('jev').ask(...)`）正是别的插件消费本服务的唯一方式，
   * 一旦抛出，调用方只会看到"Jev 挂了"，而 jev_ask 工具（拿的是 apply 里的原实例）
   * 却一切正常——极难排查。
   */
  settingsOptions() {
    return this.settingsFile === undefined ? {} : { path: this.settingsFile }
  }

  /**
   * 取凭证，带 TTL 缓存（只缓存元数据，不缓存 HTTP 结果）。
   *
   * 同 settingsOptions：**公开方法**，不能是 `#private`（派生视图上会品牌校验失败）。
   * @param {object} [settings] - 已读好的设置，省略时现读。
   * @param {object} [options] - 解析选项。
   * @param {boolean} [options.fresh] - 跳过缓存**读写**：设置页的「测试」会用未保存的
   *   草稿值解析，写进缓存的话下一次真实调用会被草稿 key 顶掉 10 秒。
   * @returns {Promise<{ key: string, from: string }|undefined>} 凭证。
   */
  async resolveCredential(settings, options = {}) {
    const fresh = options.fresh === true
    const now = Date.now()
    if (!fresh && this.keyCache.credential !== undefined && now - this.keyCache.at < KEY_TTL_MS) return this.keyCache.credential
    const resolved = settings ?? await loadSettings(this.loaderConfig, this.settingsOptions())
    const credential = resolveJevApiKey({
      apiKey: resolved.apiKey,
      apiKeyEnv: resolved.apiKeyEnv,
      // 缺省 credentialsPath 指向一个**不存在的**文件：测试注入的 env 不该被本机
      // ~/.dsh/.credentials.yaml 里那把真实的 key 抢答。
      credentialsPath: resolved.credentialsPath === '' ? join(homedir(), '.dsh', '.credentials.yaml') : resolved.credentialsPath,
      env: this.env,
    })
    if (!fresh) this.keyCache = { credential, at: now }
    return credential
  }

  /**
   * 用（可覆盖的）当前设置真的发一次请求，给设置页的「测试」按钮用。
   *
   * 与 ask() 的差别只有两点，都是为了「测试」这个用途：
   *   - 不看 enabled：关掉插件也照样验证端点 / 模型 / 凭证能不能用；
   *   - 接受 overrides：界面上的草稿（可能还没保存）也能测，且**不落盘**。
   *     凭证用 fresh 解析，不污染 keyCache。
   *
   * @param {object} [overrides] - 只在本次测试生效的设置覆盖。
   * @param {string} [overrides.baseUrl] - 端点。
   * @param {string} [overrides.model] - 模型。
   * @param {string} [overrides.apiKeyEnv] - 凭证环境变量名。
   * @param {number} [overrides.timeoutMs] - 超时。
   * @param {string} [overrides.apiKey] - 直接给 key（设置页输入框里的值）。
   * @returns {Promise<{ ok: true, ms: number, endpoint: string, model: string, keyFrom: string, choice: string }>} 测试结果。
   * @throws {Error} 没有凭证、HTTP 失败或响应不合形状时抛出（带可读原因）。
   */
  async test(overrides = {}) {
    const settings = { ...await loadSettings(this.loaderConfig, this.settingsOptions()) }
    for (const key of ['baseUrl', 'model', 'apiKeyEnv']) {
      const value = overrides[key]
      if (typeof value === 'string' && value.trim() !== '') settings[key] = value.trim()
    }
    if (Number.isInteger(overrides.timeoutMs) && overrides.timeoutMs > 0) settings.timeoutMs = overrides.timeoutMs
    if (typeof overrides.apiKey === 'string' && overrides.apiKey.trim() !== '') settings.apiKey = overrides.apiKey.trim()

    const credential = await this.resolveCredential(settings, { fresh: true })
    if (credential === undefined) {
      throw new Error('JEV_NO_KEY: 没有可用的 Jev 凭证。请填 API Key，或配置环境变量 '
        + settings.apiKeyEnv + ' / ~/.dsh/.credentials.yaml 的 refs。')
    }

    const startedAt = Date.now()
    const out = await askJevQuestions({
      state: 'connectivity test',
      // 用统一的 QUESTION_ID：假响应、summarizeJevResponse 都按这个键读。
      questions: {
        [QUESTION_ID]: {
          type: 'choice',
          instructions: '这是一个连通性测试。随便选一个即可。',
          criteria: { ok: null, fail: null },
        },
      },
      baseUrl: settings.baseUrl,
      model: settings.model,
      timeoutMs: settings.timeoutMs,
      // 与 ask() 同样显式传已解析的 key：不让 askJevQuestions 二次解析到别的来源。
      apiKey: credential.key,
      env: this.env,
      fetchImpl: this.fetchImpl,
    })
    const answer = out.answers[QUESTION_ID]
    return {
      ok: true,
      ms: Date.now() - startedAt,
      endpoint: settings.baseUrl.replace(/\/+$/, '') + '/systemone',
      model: out.model ?? settings.model,
      keyFrom: credential.from,
      choice: answer && typeof answer.choice === 'string' ? answer.choice : '',
    }
  }
}