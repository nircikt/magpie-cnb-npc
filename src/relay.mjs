// OpenAI 兼容出口：本地拦截 /models 与 /chat/completions。
// 1.0.0：流式先发 role 帧 + keepalive 注释帧（首字不再等 7–30s）、请求级单飞与 60s 结果复用、
// 非文本/工具参数显式拒绝、usage 按字符估算、错误按状态码分层。
import { createHash } from "node:crypto"
import { BASE, PROVIDER, modelsForProvider, stripModelPrefix, estimateTokens, shortId } from "./context.mjs"
import { tokenOf, repoOf, npcOf } from "./auth.mjs"
import { bridgeChat, applyOutputLimits, scanContent, createIssueRegistry } from "./bridge.mjs"
import { errorResponse, CODES, BridgeError, isBridgeError } from "./errors.mjs"

function modelsResponse(models) {
  const data = Object.values(models).map((m) => ({ id: m.id, object: "model", created: 0, owned_by: PROVIDER, name: m.name }))
  return new Response(JSON.stringify({ object: "list", data }), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}

async function bodyTextOf(input, init) {
  const body = init?.body
  if (typeof body === "string") return body
  if (body instanceof Uint8Array) return new TextDecoder().decode(body)
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body))
  if (body && typeof body.getReader === "function") return new Response(body).text()
  if (input instanceof Request) return input.text()
  return ""
}

function requestSignal(input, init) {
  if (init?.signal) return init.signal
  return input instanceof Request ? input.signal : undefined
}

function completionObject({ model, content, usage, finishReason }) {
  return {
    id: `chatcmpl-cnb-${shortId()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finishReason }],
    usage,
  }
}

function sseChunk({ id, created, model, delta, finishReason = null, usage = null }) {
  const payload = {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: usage ? [] : [{ index: 0, delta, finish_reason: finishReason }],
  }
  if (usage) payload.usage = usage
  return `data: ${JSON.stringify(payload)}\n\n`
}

// 首字节立刻回一个空 role 帧，之后每 keepaliveMs 发一条 SSE 注释帧——宿主看门狗不会把
// 「NPC 还在跑」当成超时；正文到齐后按 delta 一次性给出（桥接没有增量语义）。
function streamResponse({ promise, model, keepaliveMs, includeUsage, onCancel }) {
  const encoder = new TextEncoder()
  const id = `chatcmpl-cnb-${shortId()}`
  const created = Math.floor(Date.now() / 1000)
  let closed = false
  const body = new ReadableStream({
    start(controller) {
      const send = (text) => {
        if (closed) return
        try { controller.enqueue(encoder.encode(text)) } catch { closed = true }
      }
      const done = () => {
        if (closed) return
        closed = true
        clearInterval(timer)
        try { controller.close() } catch { /* 已关闭 */ }
      }
      send(sseChunk({ id, created, model, delta: { role: "assistant", content: "" } }))
      const timer = setInterval(() => send(": keepalive\n\n"), Math.max(250, Number(keepaliveMs) || 5_000))
      timer.unref?.()
      promise.then((value) => {
        send(sseChunk({ id, created, model, delta: { content: value.content } }))
        if (includeUsage && value.usage) send(sseChunk({ id, created, model, delta: {}, usage: value.usage }))
        send(sseChunk({ id, created, model, delta: {}, finishReason: value.finishReason }))
        send("data: [DONE]\n\n")
        done()
      }, (error) => {
        // 首字节之后只能走 SSE 错误帧：空行 + data 帧，再补 [DONE]
        const payload = { error: { message: String(error?.message ?? error), type: "cnb_npc_error", code: error?.code ?? CODES.bridgeFailed, status: error?.status } }
        send(`\n\ndata: ${JSON.stringify(payload)}\n\n`)
        send("data: [DONE]\n\n")
        done()
      })
    },
    cancel() {
      closed = true
      try { onCancel?.() } catch { /* ignore */ }
    },
  })
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" },
  })
}

function abortError() {
  const error = new Error("已取消")
  error.name = "AbortError"
  return error
}

export function createRelay({
  getAuth, fetchImpl = globalThis.fetch, catalog, onEvent = null,
  timeoutMs = 150_000, pollMs = 2_000, keepaliveMs = 5_000, resultTtlMs = 60_000,
  // 已结算的超时/触发失败短期记住：宿主对同一请求的自动重发（again≈1s）直接拿回同一错误，
  // 不再建第二条 Issue、再烧一轮 NPC 流水线（超时时上游那次运行已经发生，重发 = 双倍消耗）。
  failureTtlMs = 15_000,
  reuseMailbox = true, sandbox = undefined, hadAuth = () => false, onAuth = null,
  registry = createIssueRegistry(), state = null,
} = {}) {
  const note = (message, level = "info") => { try { onEvent?.(message, level) } catch { /* ignore */ } }
  // loader 每次调用都会新建 relay 实例；缓存与单飞表必须跨实例共享，否则幂等形同虚设
  const shared = state ?? {}
  shared.resultCache ??= new Map()
  shared.inflight ??= new Map()
  shared.failureCache ??= new Map()
  const { resultCache, inflight, failureCache } = shared

  function cacheGet(key) {
    const hit = resultCache.get(key)
    if (!hit) return null
    if (Date.now() - hit.at > resultTtlMs) { resultCache.delete(key); return null }
    return hit.value
  }

  function failureGet(key) {
    const hit = failureCache.get(key)
    if (!hit) return null
    if (Date.now() - hit.at > failureTtlMs) { failureCache.delete(key); return null }
    return hit.error
  }

  function failureResponse(error, signal) {
    if (error?.name === "AbortError" || signal?.aborted) {
      return errorResponse(499, CODES.clientCanceled, "请求已取消")
    }
    if (isBridgeError(error)) {
      return errorResponse(error.status, error.code, error.message, {
        ...(error.signIn ? { signIn: error.signIn } : {}),
        ...(error.retryAfter ? { retry_after: error.retryAfter } : {}),
        ...(error.model ? { model: error.model } : {}),
      })
    }
    note(`bridge crash: ${error?.message ?? error}`, "error")
    return errorResponse(502, CODES.upstreamError, `NPC 桥接失败：${error?.message ?? error}`)
  }

  function startShared(key, factory) {
    const existing = inflight.get(key)
    if (existing) { existing.waiters += 1; return existing }
    const ctrl = new AbortController()
    const record = { waiters: 1, ctrl, settled: false, promise: null }
    record.promise = factory(ctrl.signal).then((value) => {
      record.settled = true
      resultCache.set(key, { at: Date.now(), value })
      if (resultCache.size > 100) resultCache.delete(resultCache.keys().next().value)
      return value
    }, (error) => {
      record.settled = true
      // 只有「流水线已经触发/运行过」的终局失败才记负缓存；取消与其它错误不记。
      if (isBridgeError(error) && (error.code === CODES.bridgeTimeout || error.code === CODES.bridgeFailed)) {
        failureCache.set(key, { at: Date.now(), error })
        if (failureCache.size > 100) failureCache.delete(failureCache.keys().next().value)
      }
      throw error
    }).finally(() => {
      if (inflight.get(key) === record) inflight.delete(key)
    })
    // 没人等待时（流被取消 / 调用方已 abort）也要把拒绝消化掉，否则变成 unhandledRejection
    record.promise.catch(() => {})
    inflight.set(key, record)
    return record
  }

  function leave(record) {
    record.waiters -= 1
    // 只有所有等待者都走了才真的取消上游；单飞共享的结果不会因为一个人取消而作废
    if (record.waiters <= 0 && !record.settled) record.ctrl.abort(abortError())
  }

  async function join(record, signal) {
    if (!signal) {
      try { return await record.promise } finally { leave(record) }
    }
    if (signal.aborted) { leave(record); throw abortError() }
    let onAbort = null
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(abortError())
      signal.addEventListener("abort", onAbort, { once: true })
    })
    try {
      return await Promise.race([record.promise, aborted])
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort)
      leave(record)
    }
  }

  return async function relayFetch(input, init = {}) {
    let auth = null
    try { auth = await getAuth() } catch (error) {
      return errorResponse(503, CODES.upstreamUnavailable, `读取 CNB 登录态失败：${error?.message ?? error}`, { signIn: "kept" })
    }
    const token = tokenOf(auth)
    const repo = repoOf(auth)
    if (!token || !repo) {
      // 曾经登录过却读不到 = 宿主重载窗口，标 kept；从没登录过才是真的要登录
      if (hadAuth()) return errorResponse(503, CODES.upstreamUnavailable, "读取 CNB 登录态失败（宿主可能正在重载），稍后重试", { signIn: "kept" })
      return errorResponse(401, CODES.signInRequired, "还没有登录 CNB NPC：粘贴 CNB 访问令牌 + 你的仓库 slug（org/repo）")
    }
    try { onAuth?.() } catch { /* ignore */ }
    const npc = npcOf(auth)

    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input?.url ?? "")
    const method = String(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
    let path = "/"
    try { path = new URL(url, BASE).pathname } catch { /* 保持 / */ }

    if (/\/models\/?$/u.test(path) && method === "GET") {
      return modelsResponse(catalog?.current?.(npc) ?? modelsForProvider())
    }

    if (!/\/chat\/completions\/?$/u.test(path) || method !== "POST") {
      return errorResponse(501, CODES.notImplemented, `本插件只处理 /chat/completions 与 /models，收到 ${method} ${path}`)
    }

    let body = {}
    try { body = JSON.parse((await bodyTextOf(input, init)) || "{}") } catch {
      return errorResponse(400, CODES.invalidRequest, "请求体不是合法 JSON")
    }
    const model = stripModelPrefix(body?.model)
    if (!model) return errorResponse(400, CODES.invalidRequest, "请求里没有 model")
    if (!Array.isArray(body?.messages) || body.messages.length === 0) {
      return errorResponse(400, CODES.invalidRequest, "messages 必须是非空数组")
    }
    const wantsTools = (Array.isArray(body?.tools) && body.tools.length > 0)
      || (Array.isArray(body?.functions) && body.functions.length > 0)
      || (body?.tool_choice !== undefined && body?.tool_choice !== null)
      || (body?.response_format !== undefined && body?.response_format !== null)
    if (wantsTools) {
      return errorResponse(400, CODES.unsupportedParameter, "CNB NPC 桥接不支持 tools / functions / response_format：请改用普通对话或换模型")
    }
    const content = scanContent(body.messages)
    if (content.hasNonText) {
      return errorResponse(400, CODES.unsupportedContent, `CNB NPC 桥接只吃纯文本，收到 ${content.nonText.join(", ")}；请改用纯文本模型`)
    }

    // 目录可能还没刷新：miss 时先拉一次再判，避免上游新增角色被误判 404
    let known = catalog?.current?.(npc) ?? modelsForProvider()
    if (!known[model]) {
      try { known = (await catalog.read({ npc })) ?? known } catch { /* 用现有目录 */ }
    }
    if (!known[model]) {
      return errorResponse(404, CODES.modelUnavailable, `模型 ${model} 不在 ${npc} 的角色列表里（角色名=模型名，可用 /models 查看）`)
    }

    const stream = body?.stream === true
    const includeUsage = body?.stream_options?.include_usage === true
    const limits = { maxTokens: body?.max_tokens ?? body?.max_completion_tokens, stop: body?.stop }
    const signal = requestSignal(input, init)
    const reqId = shortId()
    const key = createHash("sha256")
      .update(`${repo}|${npc}|${model}|${JSON.stringify(body.messages)}|${String(limits.maxTokens ?? "")}|${JSON.stringify(limits.stop ?? "")}`)
      .digest("hex")

    const build = (value) => {
      const usage = {
        // 用真正下发的对话字符数估算，而不是 JSON 序列化后的体积
        prompt_tokens: Math.ceil(Number(value.promptChars ?? 0) / 4),
        completion_tokens: estimateTokens(value.content),
        total_tokens: 0,
      }
      usage.total_tokens = usage.prompt_tokens + usage.completion_tokens
      return { ...value, usage }
    }

    const failed = failureGet(key)
    if (failed) {
      note(`bridge failure reused (${failed.code})：不再重开流水线`, "warn")
      return failureResponse(failed, signal)
    }

    let cached = cacheGet(key)
    let record = null
    if (!cached) {
      record = startShared(key, (bridgeSignal) => bridgeChat({
        token, repo, npc, model,
        messages: body.messages,
        fetchImpl, signal: bridgeSignal,
        timeoutMs, pollMs, reqId, onEvent: note,
        sandbox, reuse: reuseMailbox, registry,
      }).then((result) => {
        const limited = applyOutputLimits(result.content, limits)
        return build({
          content: limited.content,
          model,
          finishReason: limited.truncated ? "length" : "stop",
          issue: result.issue,
          ms: result.ms,
          reused: result.reused,
          promptChars: result.promptChars,
        })
      }))
    }

    if (stream) {
      if (cached) {
        return streamResponse({ promise: Promise.resolve(cached), model, keepaliveMs, includeUsage })
      }
      // 首字节由 role 帧承担；这里不再 await 桥接结果
      const guarded = record.promise.then((v) => v)
      const response = streamResponse({ promise: guarded, model, keepaliveMs, includeUsage, onCancel: () => leave(record) })
      if (signal) {
        // 调用方取消 → 让共享记录减员（无人等待才真正 abort 上游）
        const onAbort = () => leave(record)
        if (signal.aborted) onAbort()
        else signal.addEventListener("abort", onAbort, { once: true })
      }
      return response
    }

    try {
      const value = cached ?? (await join(record, signal))
      return new Response(JSON.stringify(completionObject({ model, content: value.content, usage: value.usage, finishReason: value.finishReason })), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      })
    } catch (error) {
      return failureResponse(error, signal)
    }
  }
}

export { BridgeError }
