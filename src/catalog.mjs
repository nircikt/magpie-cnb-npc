// 动态模型目录：按 NPC 拉 settings.yml 的角色名，TTL + inflight 去重 + 静态并集兜底。
// 并集的意义：上游抖动/解析失败时不会把已装好的角色一起抹掉；上游真下线的角色
// 会在 npcStart 阶段拿到 404 → 宿主只搁置该模型，不影响其它模型。
import { DEFAULT_NPC, ROLE_DEFS, modelsForIds, parseRoles, settingsUrlFor } from "./context.mjs"
import { fetchRoles } from "./cnb.mjs"

const OK_TTL = 10 * 60_000
const FAIL_TTL = 30_000

export function createCatalog({ fetchImpl = globalThis.fetch, ttlMs = OK_TTL, failTtlMs = FAIL_TTL, staticDefs = ROLE_DEFS } = {}) {
  const entries = new Map() // npc -> { at, ok, ids: string[] }
  const inflight = new Map()

  async function load(npc) {
    const yaml = await fetchRoles({ fetchImpl, url: settingsUrlFor(npc) })
    const names = yaml ? parseRoles(yaml) : []
    const ok = names.length > 0
    entries.set(npc, { at: Date.now(), ok, ids: ok ? names : [] })
    return ok ? names : []
  }

  function idsFor(npc) {
    const entry = entries.get(npc)
    const dynamic = entry?.ok ? entry.ids : []
    const out = [...dynamic]
    for (const def of staticDefs) if (!out.includes(def.id)) out.push(def.id)
    return out
  }

  function modelsFor(npc) {
    return modelsForIds(idsFor(npc))
  }

  return {
    current(npc = DEFAULT_NPC) { return modelsFor(npc) },
    ids(npc = DEFAULT_NPC) { return idsFor(npc) },
    has(npc, model) { return Boolean(modelsFor(npc)[model]) },
    async read({ npc = DEFAULT_NPC, force = false } = {}) {
      const key = String(npc || DEFAULT_NPC)
      const entry = entries.get(key)
      const ttl = entry?.ok ? ttlMs : failTtlMs
      if (!force && entry && Date.now() - entry.at < ttl) return modelsFor(key)
      if (inflight.has(key)) {
        await inflight.get(key).catch(() => {})
        return modelsFor(key)
      }
      const task = load(key).finally(() => inflight.delete(key))
      inflight.set(key, task)
      try { await task } catch { /* 保持静态兜底 */ }
      return modelsFor(key)
    },
  }
}
