// CNB OpenAPI 薄客户端：按方法分档重试、每请求超时、有界读取、状态码分层。
// 端点形状以 https://api.cnb.cool/swagger.json 为准（2026-12-20 核对）。
import { API_ROOT, USER_AGENT, settingsUrlFor } from "./context.mjs"
import { BridgeError, CODES } from "./errors.mjs"

const MAX_BODY = 64 * 1024
const DEFAULT_TIMEOUT = 20_000
const RETRYABLE_STATUS = new Set([500, 502, 503, 504])

// 只有幂等只读方法允许自动重试；createIssue / npcStart 是有副作用的 POST，
// 重发 = 重复 Issue + 重复 NPC 流水线（双倍消耗），一律单发。
export function retryPolicyFor(method) {
  const m = String(method ?? "GET").toUpperCase()
  if (m === "GET" || m === "HEAD") return 3
  if (m === "PATCH" || m === "PUT" || m === "DELETE") return 2
  return 1
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new BridgeError("已取消", { status: 499, code: CODES.clientCanceled }))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(new BridgeError("已取消", { status: 499, code: CODES.clientCanceled }))
    }
    const timer = setTimeout(() => {
      // 监听器必须摘除：120s / 2s 的轮询里每枚都留一个会线性泄漏
      signal?.removeEventListener?.("abort", onAbort)
      resolve()
    }, Math.max(0, Number(ms) || 0))
    signal?.addEventListener?.("abort", onAbort, { once: true })
  })
}

function timeoutSignal(ms) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => {
    ctrl.abort(new BridgeError(`请求超时（${Math.round(ms / 1000)}s）`, { status: 504, code: CODES.bridgeTimeout }))
  }, Math.max(1, Number(ms) || DEFAULT_TIMEOUT))
  timer.unref?.()
  return { signal: ctrl.signal, clear: () => clearTimeout(timer) }
}

export function combineSignals(signals) {
  const list = (signals ?? []).filter((s) => s && typeof s.addEventListener === "function")
  if (list.length === 0) return undefined
  if (list.length === 1) return list[0]
  if (typeof AbortSignal.any === "function") return AbortSignal.any(list)
  const ctrl = new AbortController()
  const trip = () => ctrl.abort(list.find((s) => s.aborted)?.reason)
  for (const s of list) {
    if (s.aborted) { trip(); break }
    s.addEventListener("abort", trip, { once: true })
  }
  return ctrl.signal
}

// 错误体/正常体都要有上限：HTML 错误页可能几百 KB，直接 res.text() 会吃满内存。
export async function readCapped(res, limit = MAX_BODY) {
  if (!res) return ""
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await res.text().catch(() => "")
    return String(text).slice(0, limit)
  }
  const reader = res.body.getReader()
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const buf = value instanceof Uint8Array ? value : new Uint8Array(value)
      chunks.push(buf)
      size += buf.byteLength
      if (size >= limit) { await reader.cancel().catch(() => {}); break }
    }
  } finally {
    if (size < limit) reader.releaseLock?.()
  }
  const out = new Uint8Array(Math.min(size, limit))
  let off = 0
  for (const c of chunks) {
    const take = Math.min(c.byteLength, out.byteLength - off)
    if (take <= 0) break
    out.set(c.subarray(0, take), off)
    off += take
    if (off >= out.byteLength) break
  }
  return new TextDecoder().decode(out)
}

function retryAfterOf(res) {
  const raw = res?.headers?.get?.("retry-after")
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

function errorFromStatus(status, message, { model } = {}) {
  // 401 是 key 端点终局拒绝 → 账号过期；403 是权限/scope（账号级短休，别搁置模型）；
  // 429 原样透传让宿主换号；5xx 让调用方决定是否重试。
  if (status === 401) return new BridgeError(`CNB ${status}: ${message}`, { status: 401, code: CODES.signInExpired, signIn: "expired" })
  if (status === 403) {
    return new BridgeError(`CNB 403: ${message}（令牌缺 Issue 读写 / repo-npc-start 权限）`, {
      status: 429, code: CODES.scopeDenied, retryAfter: 30, model,
    })
  }
  if (status === 429) return new BridgeError(`CNB 429: ${message}`, { status: 429, code: CODES.rateLimited, retryAfter: 10, model })
  if (status === 404) return new BridgeError(`CNB 404: ${message}`, { status: 404, code: CODES.modelUnavailable, model })
  return new BridgeError(`CNB ${status}: ${message}`, { status: 502, code: CODES.upstreamError, model })
}

function mergeQuery(path, query) {
  if (!query) return path
  const entries = Object.entries(query).filter(([, v]) => v !== undefined && v !== null)
  if (entries.length === 0) return path
  return `${path}?${new URLSearchParams(entries.map(([k, v]) => [k, String(v)])).toString()}`
}

async function api(path, {
  token, method = "GET", query, body, fetchImpl = globalThis.fetch,
  signal, timeoutMs = DEFAULT_TIMEOUT, retries,
} = {}) {
  const attempts = Math.max(1, Number(retries ?? retryPolicyFor(method)))
  let lastError = null
  for (let i = 0; i < attempts; i += 1) {
    if (signal?.aborted) throw new BridgeError("已取消", { status: 499, code: CODES.clientCanceled })
    const timer = timeoutSignal(timeoutMs)
    const requestSignal = combineSignals([signal, timer.signal])
    let res
    let text
    try {
      res = await fetchImpl(`${API_ROOT}${mergeQuery(path, query)}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/vnd.cnb.api+json",
          "user-agent": USER_AGENT,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: requestSignal,
      })
      // 响应头到手不等于 body 到手：读取也在同一枚超时里，避免「发了头再挂住」
      text = await readCapped(res)
    } catch (error) {
      if (signal?.aborted) throw new BridgeError("已取消", { status: 499, code: CODES.clientCanceled })
      const reason = timer.signal.aborted ? timer.signal.reason : error
      lastError = reason instanceof BridgeError
        ? reason
        : new BridgeError(`CNB 请求失败：${reason?.message ?? reason}`, { status: 502, code: CODES.upstreamUnavailable })
      // attempts 已编码方法策略（POST=1 不重试），这里只按剩余次数决定
      if (i < attempts - 1) {
        await sleep(600 * (i + 1), signal)
        continue
      }
      throw lastError
    } finally {
      timer.clear()
    }

    let json = null
    try { json = text ? JSON.parse(text) : null } catch { json = null }

    if (res.ok) return json

    const message = json?.errmsg || json?.error?.message || json?.message || text.slice(0, 200) || `HTTP ${res.status}`
    if (RETRYABLE_STATUS.has(res.status) && i < attempts - 1) {
      lastError = errorFromStatus(res.status, message)
      await sleep(600 * (i + 1), signal)
      continue
    }
    if (res.status >= 500) lastError = new BridgeError(`CNB ${res.status}: ${message}`, { status: 502, code: CODES.upstreamError })
    throw lastError ?? errorFromStatus(res.status, message)
  }
  throw lastError ?? new BridgeError("CNB 重试耗尽", { status: 502, code: CODES.upstreamUnavailable })
}

export function createIssue({ token, repo, title, body, fetchImpl, signal, timeoutMs }) {
  return api(`/${repo}/-/issues`, { token, method: "POST", body: { title, body }, fetchImpl, signal, timeoutMs })
}

// sandbox 无默认值：undefined 时请求体不带该字段（实测传 true 时 NPC 不回帖）。
export function npcStart({ token, repo, npc, userPrompt, title, sandbox, fetchImpl, signal, timeoutMs }) {
  return api(`/${repo}/-/npc/start`, {
    token,
    method: "POST",
    body: { npc, userPrompt, sync: false, title, ...(sandbox === undefined ? {} : { sandbox: Boolean(sandbox) }) },
    fetchImpl,
    signal,
    timeoutMs,
  })
}

export function listComments({ token, repo, number, fetchImpl, signal, timeoutMs, pageSize = 50 }) {
  return api(`/${repo}/-/issues/${number}/comments`, {
    token,
    method: "GET",
    query: { sort: "-created", page: 1, page_size: pageSize },
    fetchImpl,
    signal,
    timeoutMs,
  })
}

export function closeIssue({ token, repo, number, fetchImpl, signal, timeoutMs }) {
  return api(`/${repo}/-/issues/${number}`, {
    token,
    method: "PATCH",
    body: { state: "closed", state_reason: "completed" },
    fetchImpl,
    signal,
    timeoutMs,
    retries: 2,
  })
}

// 角色清单（公开 raw，无需令牌）。失败返回 null，调用方回退静态表。
export async function fetchRoles({ fetchImpl = globalThis.fetch, signal, url = settingsUrlFor(), timeoutMs = 15_000 } = {}) {
  const timer = timeoutSignal(timeoutMs)
  try {
    const res = await fetchImpl(url, {
      headers: { accept: "text/plain", "user-agent": USER_AGENT },
      signal: combineSignals([signal, timer.signal]),
    })
    if (!res?.ok) return null
    return await readCapped(res)
  } catch {
    return null
  } finally {
    timer.clear()
  }
}

export { api as _api }
