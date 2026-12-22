// CNB NPC 常量、角色目录与纯函数工具。本文件不碰网络，测试可直接 import。
export const PROVIDER = "cnb-npc"
export const PROVIDER_NAME = "CNB NPC"
export const PROVIDER_WEBSITE = "https://cnb.cool"
// 版本单一来源：package.json 与本常量必须一致（scripts/check.mjs 断言，UA 由它生成）。
export const VERSION = "1.0.1"

// CNB OpenAPI 根。loader 的 baseURL 用它 + /v1，relay 按 pathname 本地拦截，
// 不会真的把 chat 请求打到这个 URL（AI 网关在流水线外会 403）。
export const API_ROOT = "https://api.cnb.cool"
export const BASE = `${API_ROOT}/v1`
export const SDK = "@ai-sdk/openai-compatible"
export const USER_AGENT = `magpie-cnb-npc/${VERSION}`

// 提供角色的 NPC 仓库（公开）。角色名 = 模型名。
export const DEFAULT_NPC = "npc/WorkBuddyCode"

export function settingsUrlFor(npc = DEFAULT_NPC) {
  const slug = String(npc ?? DEFAULT_NPC).trim().replace(/^@/u, "") || DEFAULT_NPC
  return `https://cnb.cool/${slug}/-/git/raw/main/.cnb/settings.yml`
}

// 角色清单的公开 raw 地址（无需令牌即可读），用于动态目录。
export const NPC_SETTINGS_RAW = settingsUrlFor(DEFAULT_NPC)

export const ICON =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxMjggMTI4Ij48ZGVmcz48bGluZWFyR3JhZGllbnQgaWQ9ImciIHgxPSIwIiB5MT0iMCIgeDI9IjEiIHkyPSIxIj48c3RvcCBvZmZzZXQ9IjAiIHN0b3AtY29sb3I9IiMwZWE1ZTkiLz48c3RvcCBvZmZzZXQ9IjEiIHN0b3AtY29sb3I9IiM2MzY2ZjEiLz48L2xpbmVhckdyYWRpZW50PjwvZGVmcz48cmVjdCB3aWR0aD0iMTI4IiBoZWlnaHQ9IjEyOCIgcng9IjMwIiBmaWxsPSJ1cmwoI2cpIi8+PGNpcmNsZSBjeD0iNjQiIGN5PSI2NCIgcj0iNDYiIGZpbGw9IiNmZmZmZmYiIG9wYWNpdHk9IjAuMTAiLz48dGV4dCB4PSI2NCIgeT0iODIiIHRleHQtYW5jaG9yPSJtaWRkbGUiIGZvbnQtZmFtaWx5PSInU2Vnb2UgVUknLCBIZWx2ZXRpY2EsIEFyaWFsLCBzYW5zLXNlcmlmIiBmb250LXNpemU9IjQwIiBmb250LXdlaWdodD0iNzAwIiBmaWxsPSIjZmZmZmZmIj5DTkI8L3RleHQ+PC9zdmc+"

// 实测（2026-12-20）npc/WorkBuddyCode 的 .cnb/settings.yml 共 13 个角色。
// 角色会增删，动态目录以 settings.yml 为准；这里只做离线兜底与显示名映射。
export const ROLE_DEFS = Object.freeze([
  { id: "hy4-flash", name: "HY4 Flash" },
  { id: "hy4", name: "HY4" },
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
  { id: "qwen4-max", name: "Qwen4 Max" },
  { id: "minimax-m4", name: "MiniMax M4" },
  { id: "glm-5.4", name: "GLM 5.4" },
  { id: "glm-5.3-flash", name: "GLM 5.3 Flash" },
  { id: "glm-5.3-flashx", name: "GLM 5.3 FlashX" },
  { id: "space-bunny", name: "Space Bunny" },
  { id: "step-5", name: "Step 5" },
  { id: "mimo-v2.6-pro", name: "MiMo v2.6 Pro" },
  { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro" },
  { id: "kimi-k3.1-pro-highspeed", name: "Kimi K3.1 Pro Highspeed" },
])

// 桥接是「拍平对话 → NPC 文本回帖」，不支持工具调用/图片/思考档，全部声明为纯文本。
export const TEXT_ONLY = Object.freeze({ text: true, image: false, audio: false, video: false, pdf: false })

// 桥接预算（不是上游真实上下文，未知就保守声明，避免 agent 塞超长对话把 NPC 撑爆）。
export const BRIDGE_CONTEXT = 32_768
export const BRIDGE_OUTPUT = 8_192
// 真正下发到 NPC 的字符预算（≈ 28K 字符 ≈ 7K token，给指令与回帖留余量）。
export const PROMPT_CHAR_BUDGET = 28_000

// 大写缩写表：只影响显示名，不影响 wire id。
const ACRONYMS = new Set(["glm", "hy", "qwen", "mimo", "kimi", "gpt", "ai", "llm", "api", "tts", "asr", "ui"])
const KNOWN_NAMES = new Map(ROLE_DEFS.map((d) => [d.id, d.name]))

export function nameForRole(id) {
  const key = String(id ?? "")
  const known = KNOWN_NAMES.get(key)
  if (known) return known
  return key
    .split(/[-_.\s]+/u)
    .filter(Boolean)
    .map((part) => {
      const low = part.toLowerCase()
      if (/^v?\d/u.test(low)) return low
      if (ACRONYMS.has(low)) return low.toUpperCase()
      return low.charAt(0).toUpperCase() + low.slice(1)
    })
    .join(" ") || key
}

export function modelEntry(def, dynamic = false) {
  const id = def.id
  const toolKey = dynamic ? "toolcall" : "tool_call"
  return {
    id,
    name: def.name || nameForRole(id),
    api: { id, url: BASE, npm: SDK },
    status: "active",
    free: true,
    limit: { context: BRIDGE_CONTEXT, output: BRIDGE_OUTPUT },
    [toolKey]: false,
    toolcall: false,
    attachment: false,
    modalities: { input: ["text"], output: ["text"] },
    capabilities: {
      // 桥接不转发 temperature/max_tokens，只有 max_tokens 在插件内做输出截断，故如实声明 false。
      temperature: false,
      reasoning: false,
      toolcall: false,
      attachment: false,
      input: { ...TEXT_ONLY },
      output: { ...TEXT_ONLY },
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  }
}

export function modelsForConfig(defs = ROLE_DEFS) {
  const out = {}
  for (const d of defs) out[d.id] = modelEntry(d, false)
  return out
}

export function modelsForProvider(defs = ROLE_DEFS) {
  const out = {}
  for (const d of defs) out[d.id] = modelEntry(d, true)
  return out
}

export function modelsForIds(ids) {
  const out = {}
  for (const id of ids) out[id] = modelEntry({ id, name: nameForRole(id) }, true)
  return out
}

export function stripModelPrefix(model) {
  const raw = String(model ?? "").trim()
  if (raw.startsWith(`${PROVIDER}/`)) return raw.slice(PROVIDER.length + 1).trim()
  if (raw.startsWith(`${PROVIDER}:`)) return raw.slice(PROVIDER.length + 1).trim()
  return raw
}

// 从 settings.yml 文本里抽角色名。优先只认 roles: 段内的 `- name:` / `- role:`，
// 段内有其它键就跑；没有 roles: 段时退回旧的全量扫（站点格式变化时不至于目录清零）。
export function parseRoles(yamlText) {
  const lines = String(yamlText ?? "").split(/\r?\n/u)
  const scoped = parseScopedRoles(lines)
  if (scoped.length > 0) return scoped
  const legacy = []
  for (const line of lines) pushRole(legacy, line)
  return legacy
}

function parseScopedRoles(lines) {
  const names = []
  let inRoles = false
  let rolesIndent = -1
  for (const raw of lines) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const indent = raw.length - raw.trimStart().length
    if (!inRoles) {
      if (/^roles\s*:\s*$/u.test(trimmed)) { inRoles = true; rolesIndent = indent }
      continue
    }
    // 列表项缩进必然 > rolesIndent；出现同级或更浅的非列表行 = 段落结束
    if (indent <= rolesIndent && !trimmed.startsWith("-")) { inRoles = false; continue }
    pushRole(names, raw)
  }
  return names
}

function pushRole(list, line) {
  const m = /^\s*-\s*(?:name|role)\s*:\s*["']?([A-Za-z0-9._-]+)["']?\s*$/u.exec(line)
  if (m && !list.includes(m[1])) list.push(m[1])
}

// token 估算是给宿主 usage 用的近似值（4 字符 ≈ 1 token），不是上游账本。
export function estimateTokens(text) {
  const chars = String(text ?? "").length
  return chars === 0 ? 0 : Math.ceil(chars / 4)
}

export function shortId(seed = Date.now().toString(36)) {
  const base = String(seed)
  const rand = Math.random().toString(36).slice(2, 8)
  return `${base}${rand}`
}
