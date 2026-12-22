import test from "node:test"
import assert from "node:assert/strict"
import { createRelay } from "../src/relay.mjs"
import { createCatalog } from "../src/catalog.mjs"
import { CnbNpcPlugin } from "../index.mjs"
import { PROVIDER, VERSION } from "../src/context.mjs"
import { cnbMock, comment } from "./helpers/cnb-mock.mjs"

const auth = { type: "api", key: "tok", metadata: { repo: "o/r", npc: "npc/WorkBuddyCode" } }
const getAuth = async () => auth
const chatBody = (extra = {}) => JSON.stringify({
  model: "deepseek-v4.1-flash",
  stream: false,
  messages: [{ role: "user", content: "你是什么模型" }],
  ...extra,
})

async function relayFor(mock, overrides = {}) {
  const catalog = createCatalog({ fetchImpl: mock.fetchImpl })
  await catalog.read({ npc: "npc/WorkBuddyCode" })
  return createRelay({ getAuth, fetchImpl: mock.fetchImpl, catalog, pollMs: 1, timeoutMs: 5_000, ...overrides })
}

test("GET /models 返回角色目录（含动态新增角色）", async () => {
  const mock = cnbMock()
  const relay = await relayFor(mock)
  const res = await relay("https://api.cnb.cool/v1/models", { method: "GET" })
  assert.equal(res.status, 200)
  const ids = (await res.json()).data.map((d) => d.id)
  assert.ok(ids.includes("deepseek-v4.1-flash"))
  assert.ok(ids.includes("qwen4-max"))
  assert.ok(ids.includes("hy4-flash"))
})

test("非流式 chat：回答 + usage 估算 + finish_reason", async () => {
  const mock = cnbMock({ answer: "我是 deepseek" })
  const relay = await relayFor(mock)
  const res = await relay("https://api.cnb.cool/v1/chat/completions", { method: "POST", body: chatBody() })
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.model, "deepseek-v4.1-flash")
  assert.equal(json.choices[0].message.content, "我是 deepseek")
  assert.equal(json.choices[0].finish_reason, "stop")
  assert.ok(json.usage.prompt_tokens > 0, "usage 不能是 0")
  assert.ok(json.usage.completion_tokens > 0)
  assert.equal(json.usage.total_tokens, json.usage.prompt_tokens + json.usage.completion_tokens)
})

test("流式 chat：先回 role 帧、等待期间发 keepalive、结尾 finish + [DONE]", async () => {
  const mock = cnbMock({ answer: "OK", commentDelayMs: 600 })
  const relay = await relayFor(mock, { keepaliveMs: 250 })
  const res = await relay("https://api.cnb.cool/v1/chat/completions", {
    method: "POST", body: chatBody({ stream: true }),
  })
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type"), /text\/event-stream/)
  const text = await res.text()
  const firstFrame = text.slice(0, text.indexOf("\n\n"))
  assert.ok(firstFrame.includes('"role":"assistant"'), `首帧应为 role 空 delta：${firstFrame}`)
  assert.ok(text.includes(": keepalive"), "等待期间必须有 keepalive 注释帧")
  assert.ok(text.includes('"content":"OK"'))
  assert.ok(text.includes('"finish_reason":"stop"'))
  assert.ok(text.trimEnd().endsWith("data: [DONE]"))
})

test("max_tokens 会截断输出并标 finish_reason=length", async () => {
  const mock = cnbMock({ answer: "abcdefghij" })
  const relay = await relayFor(mock)
  const res = await relay("https://api.cnb.cool/v1/chat/completions", {
    method: "POST", body: chatBody({ max_tokens: 1 }),
  })
  const json = await res.json()
  assert.equal(json.choices[0].message.content, "abcd")
  assert.equal(json.choices[0].finish_reason, "length")
})

test("未知模型：先刷新目录再判 404；目录里有的新角色能直接聊", async () => {
  const yaml = ["npc:", "  roles:", "    - name: hy4-flash", "    - name: brand-new-role", ""].join("\n")
  const mock = cnbMock({ answer: "新角色回答", yaml })
  const catalog = createCatalog({ fetchImpl: mock.fetchImpl })
  const relay = createRelay({ getAuth, fetchImpl: mock.fetchImpl, catalog, pollMs: 1, timeoutMs: 5_000 })

  const ok = await relay("https://api.cnb.cool/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "brand-new-role", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(ok.status, 200, "目录刷新后上游新增角色不该被误判 404")

  const bad = await relay("https://api.cnb.cool/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "definitely-missing", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(bad.status, 404)
  assert.equal((await bad.json()).error.code, "model_unavailable")
})

test("非文本内容与工具参数显式 400，而不是丢内容后假装回答", async () => {
  const mock = cnbMock()
  const relay = await relayFor(mock)
  const image = await relay("https://api.cnb.cool/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model: "glm-5.4",
      messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://x/y.png" } }, { type: "text", text: "看图" }] }],
    }),
  })
  assert.equal(image.status, 400)
  assert.equal((await image.json()).error.code, "unsupported_content")

  const tools = await relay("https://api.cnb.cool/v1/chat/completions", {
    method: "POST", body: chatBody({ tools: [{ type: "function", function: { name: "f" } }] }),
  })
  assert.equal(tools.status, 400)
  assert.equal((await tools.json()).error.code, "unsupported_parameter")
  assert.equal(mock.count("POST", "/-/issues"), 0, "校验失败不该消耗上游")
})

test("未登录 → 401；曾经登录过却读不到 → 503 + kept", async () => {
  const mock = cnbMock()
  const catalog = createCatalog({ fetchImpl: mock.fetchImpl })
  const fresh = createRelay({ getAuth: async () => null, fetchImpl: mock.fetchImpl, catalog, hadAuth: () => false })
  const res401 = await fresh("https://api.cnb.cool/v1/chat/completions", { method: "POST", body: chatBody() })
  assert.equal(res401.status, 401)
  assert.equal((await res401.json()).error.code, "sign_in_required")

  const seen = createRelay({ getAuth: async () => null, fetchImpl: mock.fetchImpl, catalog, hadAuth: () => true })
  const res503 = await seen("https://api.cnb.cool/v1/chat/completions", { method: "POST", body: chatBody() })
  assert.equal(res503.status, 503)
  assert.equal(res503.headers.get("x-magpie-sign-in"), "kept")

  const throwing = createRelay({ getAuth: async () => { throw new Error("boom") }, fetchImpl: mock.fetchImpl, catalog })
  const resThrow = await throwing("https://api.cnb.cool/v1/chat/completions", { method: "POST", body: chatBody() })
  assert.equal(resThrow.status, 503)
  assert.equal(resThrow.headers.get("x-magpie-sign-in"), "kept")
})

test("幂等：60s 内重复的同一请求复用结果，不再建 Issue", async () => {
  const mock = cnbMock({ answer: "同一个答案" })
  const relay = await relayFor(mock)
  const first = await relay("https://api.cnb.cool/v1/chat/completions", { method: "POST", body: chatBody() })
  assert.equal(first.status, 200)
  const second = await relay("https://api.cnb.cool/v1/chat/completions", { method: "POST", body: chatBody() })
  assert.equal(second.status, 200)
  assert.equal((await second.json()).choices[0].message.content, "同一个答案")
  assert.equal(mock.count("POST", "/-/issues"), 1, "第二次应命中结果缓存")
})

test("NPC 超时 → 504；路径不支持 → 501；已取消 → 499", async () => {
  const mock = cnbMock({ commentsFor: () => [] })
  const relay = await relayFor(mock, { timeoutMs: 50, pollMs: 1 })
  const timeout = await relay("https://api.cnb.cool/v1/chat/completions", { method: "POST", body: chatBody() })
  assert.equal(timeout.status, 504)

  const other = await relay("https://api.cnb.cool/v1/embeddings", { method: "POST", body: "{}" })
  assert.equal(other.status, 501)

  const ctrl = new AbortController()
  ctrl.abort()
  const canceled = await relay("https://api.cnb.cool/v1/chat/completions", {
    method: "POST", body: chatBody(), signal: ctrl.signal,
  })
  assert.equal(canceled.status, 499)
})

test("请求体不是合法 JSON → 400 而不是 502", async () => {
  const mock = cnbMock()
  const relay = await relayFor(mock)
  const res = await relay("https://api.cnb.cool/v1/chat/completions", { method: "POST", body: "{not json" })
  assert.equal(res.status, 400)
  assert.equal((await res.json()).error.code, "invalid_request")
})

test("plugin 工厂：config 补齐缺失模型、provider.models 跟随 npc、无 tool 面", async () => {
  const mock = cnbMock()
  const plugin = await CnbNpcPlugin({}, { fetch: mock.fetchImpl })

  const cfg = { provider: { [PROVIDER]: { api: "custom", models: { "glm-5.4": { id: "glm-5.4" } } } } }
  await plugin.config(cfg)
  const provider = cfg.provider[PROVIDER]
  assert.equal(provider.api, "custom", "用户既有配置不被覆盖")
  assert.ok(provider.models["glm-5.4"])
  assert.ok(provider.models["hy4-flash"], "缺失的静态角色要补齐")
  assert.equal(provider.name, "CNB NPC")
  assert.equal(VERSION, "1.0.1")

  const models = await plugin.provider.models({}, { auth })
  assert.ok(models["qwen4-max"], "provider.models 走动态目录")
  assert.equal(models["qwen4-max"].toolcall, false)
  assert.equal(plugin.tool, undefined)
  assert.equal(plugin.auth.maxConcurrency, 1)

  const loader = await plugin.auth.loader(async () => null)
  const res = await loader.fetch("https://api.cnb.cool/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 401)
})

test("usage 不给 used（0 会被宿主当耗尽），窗口只是说明", async () => {
  const mock = cnbMock()
  const plugin = await CnbNpcPlugin({}, { fetch: mock.fetchImpl })
  const usage = await plugin.auth.usage(async () => auth)
  assert.equal(usage.windows.length, 1)
  assert.equal("used" in usage.windows[0], false)
  assert.equal(usage.windows[0].aside, true)
})

test("超时失败后立即重发同一请求：命中负缓存，不再建第二条 Issue / 不再烧第二轮流水线", async () => {
  const mock = cnbMock({ commentsFor: () => [] })
  const relay = await relayFor(mock, { timeoutMs: 50, pollMs: 1, failureTtlMs: 10_000 })
  const first = await relay("https://api.cnb.cool/v1/chat/completions", { method: "POST", body: chatBody() })
  assert.equal(first.status, 504)
  const again = await relay("https://api.cnb.cool/v1/chat/completions", { method: "POST", body: chatBody() })
  assert.equal(again.status, 504)
  assert.equal((await again.json()).error.code, "bridge_timeout")
  assert.equal(mock.count("POST", "/-/issues"), 1, "重发不能开第二条流水线")
  assert.equal(mock.count("POST", "/-/npc/start"), 1)
})

test("流式请求超时：错误帧带真实 status；重发时首字节前直接回 504 JSON", async () => {
  const mock = cnbMock({ commentsFor: () => [] })
  const relay = await relayFor(mock, { timeoutMs: 50, pollMs: 1 })
  const first = await relay("https://api.cnb.cool/v1/chat/completions", { method: "POST", body: chatBody({ stream: true }) })
  assert.equal(first.status, 200)
  const text = await first.text()
  assert.ok(text.includes('"code":"bridge_timeout"'), `错误帧应带业务码：${text.slice(-300)}`)
  assert.ok(text.includes('"status":504'), "错误帧应带真实状态码")
  assert.ok(text.trimEnd().endsWith("data: [DONE]"))
  const again = await relay("https://api.cnb.cool/v1/chat/completions", { method: "POST", body: chatBody({ stream: true }) })
  assert.equal(again.status, 504, "负缓存命中时首字节前就给真实 HTTP 状态")
  assert.match(again.headers.get("content-type"), /application\/json/)
  assert.equal(mock.count("POST", "/-/issues"), 1)
})

test("负缓存会过期：上游恢复后同一请求重新开流水线并成功", async () => {
  let healthy = false
  const mock = cnbMock({ commentsFor: () => (healthy ? [comment("ok", "恢复后的答案")] : []) })
  const relay = await relayFor(mock, { timeoutMs: 50, pollMs: 1, failureTtlMs: 40 })
  const first = await relay("https://api.cnb.cool/v1/chat/completions", { method: "POST", body: chatBody() })
  assert.equal(first.status, 504)
  healthy = true
  await new Promise((resolve) => setTimeout(resolve, 90))
  const second = await relay("https://api.cnb.cool/v1/chat/completions", { method: "POST", body: chatBody() })
  assert.equal(second.status, 200)
  assert.equal((await second.json()).choices[0].message.content, "恢复后的答案")
  assert.equal(mock.count("POST", "/-/issues"), 2, "负缓存过期后允许重开")
})

test("pickAnswer 门：本轮之后 + 非回显（经 relay 端到端）", async () => {
  const mock = cnbMock({
    commentsFor: () => [
      comment("old", "旧答案", { at: Date.now() - 30 * 60_000 }),
      { id: "e", body: "【对话】[user]\n你是什么模型", author: { is_npc: true, username: "npc/x" }, created_at: new Date().toISOString() },
      comment("now", "新答案"),
    ],
  })
  const relay = await relayFor(mock)
  const res = await relay("https://api.cnb.cool/v1/chat/completions", { method: "POST", body: chatBody() })
  const json = await res.json()
  assert.equal(json.choices[0].message.content, "新答案")
})
