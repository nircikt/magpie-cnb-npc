// magpie-cnb-npc —— 把 cnb.cool 的免费 NPC 模型接进 magpie。
//
// 事实：CNB 的 AI 网关 /-/ai/chat/completions 无视 model 字段，永远回 hy4-flash。
// 其余模型只存在于 NPC 角色里（角色名=模型名）。本插件走官方 NpcStart 接口按角色名
// 触发 NPC，从临时 Issue 的评论取回回答，再以 OpenAI 兼容格式交给 magpie。
//
// 纯 provider：只有 config / auth / provider 三个面，不向宿主暴露任何 agent 工具。
import {
  PROVIDER, PROVIDER_NAME, PROVIDER_WEBSITE, BASE, SDK, ICON, VERSION,
  modelsForConfig, modelsForProvider,
} from "./src/context.mjs"
import { cnbAuthMethods, tokenOf, repoOf, npcOf } from "./src/auth.mjs"
import { createCatalog } from "./src/catalog.mjs"
import { createRelay } from "./src/relay.mjs"
import {
  createIssueRegistry, buildConversation, pickAnswer, applyOutputLimits,
  buildNpcPrompt, conversationKey, scanContent,
} from "./src/bridge.mjs"
import { errorResponse, CODES } from "./src/errors.mjs"

const positive = (value, fallback) => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export const CnbNpcPlugin = async (input = {}, options = {}) => {
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : globalThis.fetch
  const catalog = createCatalog({ fetchImpl })
  const registry = createIssueRegistry()
  // 宿主 loader 会被反复调用，缓存/单飞表与登录态记忆必须留在工厂作用域
  const state = { resultCache: new Map(), inflight: new Map(), authed: false }
  const logger = (message, level = "info") => {
    // 日志只是旁路：通道不在或抛错都不能影响请求
    try { input?.client?.app?.log?.({ service: "cnb-npc-" + VERSION, level, message }) } catch { /* 无日志通道就算了 */ }
  }

  const relayOptions = {
    fetchImpl, catalog, onEvent: logger, registry, state,
    hadAuth: () => state.authed,
    onAuth: () => { state.authed = true },
    reuseMailbox: options?.reuseMailbox !== false,
    // 默认不传 sandbox：实测传 true 会让 NPC 不回帖；只有显式布尔配置才下发。
    sandbox: typeof options?.sandbox === "boolean" ? options.sandbox : undefined,
    timeoutMs: positive(options?.timeoutMs, 150_000),
    pollMs: positive(options?.pollMs, 2_000),
    keepaliveMs: positive(options?.keepaliveMs, 5_000),
    resultTtlMs: positive(options?.resultTtlMs, 60_000),
    failureTtlMs: positive(options?.failureTtlMs, 15_000),
  }

  return {
    config: async (cfg) => {
      if (cfg == null || typeof cfg !== "object") return
      cfg.provider ??= {}
      const provider = (cfg.provider[PROVIDER] ??= {})
      provider.name ??= PROVIDER_NAME
      provider.npm ??= SDK
      provider.api ??= BASE
      provider.website ??= PROVIDER_WEBSITE
      provider.searches ??= false
      provider.models ??= {}
      // 旧配置缺新角色时按键补齐，而不是整块跳过（??= 会让新增模型永远不出现）
      for (const [id, entry] of Object.entries(modelsForConfig())) {
        if (!provider.models[id]) provider.models[id] = entry
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      // 桥接一次一轮流水线：并发 2 只会让免费额度更快撞 429，串行反而更稳
      maxConcurrency: 1,
      methods: cnbAuthMethods({ fetchImpl }),

      async loader(getAuth) {
        const base = { baseURL: BASE, apiKey: "cnb-npc", headers: { "user-agent": `magpie-cnb-npc/${VERSION}` } }
        let auth = null
        try { auth = await getAuth() } catch { auth = null }
        if (!tokenOf(auth) || !repoOf(auth)) {
          return {
            ...base,
            fetch: () => errorResponse(401, CODES.signInRequired, "还没有登录 CNB NPC：粘贴 CNB 访问令牌 + 你的仓库 slug（org/repo）"),
          }
        }
        state.authed = true
        const relay = createRelay({ ...relayOptions, getAuth })
        catalog.read({ npc: npcOf(auth) }).catch(() => {})
        return { ...base, fetch: relay }
      },

      async usage(getAuth) {
        let auth = null
        try { auth = await getAuth() } catch { return { error: "读取登录态失败", windows: [] } }
        if (!tokenOf(auth) || !repoOf(auth)) return { error: "未登录 CNB NPC", windows: [] }
        // CNB 没有面向 NPC 的额度查询接口：不编造 used（used=0 会被宿主当成已耗尽），
        // 只给说明性窗口；这条窗口不参与路由。
        return {
          plan: "CNB 免费 NPC（按构建核时计费，不参与路由）",
          signIn: "kept",
          windows: [{ name: "NPC 桥接", display: "按构建核时 + NPC 额度计费，本窗口不参与路由", aside: true }],
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(_fallback, ctx = {}) {
        const npc = npcOf(ctx?.auth)
        try {
          const models = await catalog.read({ npc })
          if (models && Object.keys(models).length > 0) return models
        } catch { /* 回退静态 */ }
        return modelsForProvider()
      },
    },

    _internal: {
      PROVIDER, BASE, VERSION,
      modelsForConfig, modelsForProvider,
      buildConversation, pickAnswer, applyOutputLimits, buildNpcPrompt, conversationKey, scanContent,
    },
  }
}

export default CnbNpcPlugin
