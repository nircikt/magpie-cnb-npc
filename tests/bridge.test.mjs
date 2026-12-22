import test from "node:test"
import assert from "node:assert/strict"
import { bridgeChat, createIssueRegistry, buildConversation } from "../src/bridge.mjs"
import { BridgeError, CODES } from "../src/errors.mjs"
import { cnbMock, comment, USER_AUTHOR } from "./helpers/cnb-mock.mjs"

const base = { token: "tok", repo: "o/r", npc: "npc/WorkBuddyCode", model: "deepseek-v4.1-flash" }
const msg = (text) => [{ role: "user", content: text }]

test("桥接主路径：建 Issue → 启动 NPC → 取回回答 → 关 Issue", async () => {
  const mock = cnbMock({ answer: "我是 deepseek" })
  const result = await bridgeChat({
    ...base, messages: msg("你是什么模型"),
    fetchImpl: mock.fetchImpl, pollMs: 1, timeoutMs: 5_000, reqId: "r1",
  })
  assert.equal(result.content, "我是 deepseek")
  assert.equal(result.issue, 42)
  assert.equal(result.reused, false)
  assert.equal(mock.count("POST", "/-/issues"), 1)
  assert.equal(mock.count("POST", "/-/npc/start"), 1)
  assert.equal(mock.count("PATCH", "/-/issues/42"), 1, "临时 Issue 必须关掉")
  const startBody = JSON.parse(mock.calls.find((c) => c.url.endsWith("/-/npc/start")).body)
  assert.equal(startBody.npc, "@npc/WorkBuddyCode(deepseek-v4.1-flash)")
  assert.equal("sandbox" in startBody, false, "默认不下发 sandbox：实测传 true 时 NPC 能触发却永不回帖")
  assert.equal(startBody.sync, false)
  assert.ok(startBody.userPrompt.includes("issue #42"))
})

test("sandbox 只在显式配置布尔值时下发", async () => {
  for (const value of [true, false]) {
    const mock = cnbMock({ answer: "ok" })
    await bridgeChat({
      ...base, messages: msg("hi"), fetchImpl: mock.fetchImpl, pollMs: 1, timeoutMs: 5_000, sandbox: value,
    })
    const startBody = JSON.parse(mock.calls.find((c) => c.url.endsWith("/-/npc/start")).body)
    assert.equal(startBody.sandbox, value)
  }
})

test("npcStart 返回 success:false → 立即 502 bridge_failed，不空等整轮、不轮询评论、仍关 Issue", async () => {
  const mock = cnbMock({ startBody: { sn: "sn-x", success: false, message: "NPC quota exceeded" }, commentsFor: () => [] })
  const started = Date.now()
  await assert.rejects(
    bridgeChat({ ...base, messages: msg("hi"), fetchImpl: mock.fetchImpl, pollMs: 1, timeoutMs: 60_000 }),
    (error) => error instanceof BridgeError && error.status === 502 && error.code === CODES.bridgeFailed
      && error.message.includes("NPC quota exceeded"),
  )
  assert.ok(Date.now() - started < 2_000, "不能等到 timeoutMs")
  assert.equal(mock.commentReads, 0, "触发失败不该再轮询评论")
  assert.equal(mock.count("POST", "/-/npc/start"), 1, "触发失败不自动重发")
  assert.equal(mock.count("PATCH", "/-/issues/42"), 1, "临时 Issue 仍然要关")
})

test("POST 失败不自动重试（否则重复 Issue + 重复流水线）", async () => {
  const mock = cnbMock({ startStatus: 500 })
  await assert.rejects(
    bridgeChat({ ...base, messages: msg("hi"), fetchImpl: mock.fetchImpl, pollMs: 1, timeoutMs: 2_000 }),
    (error) => error instanceof BridgeError && error.status === 502,
  )
  assert.equal(mock.count("POST", "/-/npc/start"), 1, "npcStart 只能发一次")
  assert.equal(mock.count("POST", "/-/issues"), 1)
})

test("403 映射为账号级 429（不搁置模型、不标账号过期）", async () => {
  const mock = cnbMock({ startStatus: 403 })
  await assert.rejects(
    bridgeChat({ ...base, messages: msg("hi"), fetchImpl: mock.fetchImpl, pollMs: 1, timeoutMs: 2_000 }),
    (error) => error.status === 429 && error.code === CODES.scopeDenied && error.retryAfter > 0 && !error.signIn,
  )
})

test("401 才标 sign_in_expired", async () => {
  const mock = cnbMock({ startStatus: 401 })
  await assert.rejects(
    bridgeChat({ ...base, messages: msg("hi"), fetchImpl: mock.fetchImpl, pollMs: 1, timeoutMs: 2_000 }),
    (error) => error.status === 401 && error.signIn === "expired",
  )
})

test("NPC 不回帖 → 504，且临时 Issue 仍然被关闭", async () => {
  const mock = cnbMock({ commentsFor: () => [] })
  await assert.rejects(
    bridgeChat({ ...base, messages: msg("hi"), fetchImpl: mock.fetchImpl, pollMs: 1, timeoutMs: 60 }),
    (error) => error.status === 504 && error.code === CODES.bridgeTimeout,
  )
  assert.equal(mock.count("PATCH", "/-/issues/42"), 1)
})

test("评论关联：上一轮的 NPC 回帖与用户评论都不算本轮答案", async () => {
  const old = comment("old", "上一轮答案", { at: Date.now() - 5 * 60_000 })
  const mine = { id: "u", body: "路人评论", author: USER_AUTHOR, created_at: new Date().toISOString() }
  const mock = cnbMock({
    commentsFor: (read) => (read < 3 ? [old, mine] : [old, mine, comment("new", "本轮答案")]),
  })
  const result = await bridgeChat({
    ...base, messages: msg("新问题"), fetchImpl: mock.fetchImpl, pollMs: 1, timeoutMs: 5_000,
  })
  assert.equal(result.content, "本轮答案")
  assert.equal(result.lastId, "new")
})

test("会话级复用：同首条消息的第二轮不再建 Issue，也不关信箱", async () => {
  const registry = createIssueRegistry()
  const mock = cnbMock({
    commentsFor: (read) => [comment(`c-${read}`, `答案 ${read}`)],
  })
  const first = await bridgeChat({
    ...base, messages: msg("同一个对话"), fetchImpl: mock.fetchImpl, pollMs: 1, timeoutMs: 5_000, registry,
  })
  assert.equal(first.reused, false)
  const second = await bridgeChat({
    ...base,
    messages: [...msg("同一个对话"), { role: "assistant", content: first.content }, { role: "user", content: "追问" }],
    fetchImpl: mock.fetchImpl, pollMs: 1, timeoutMs: 5_000, registry,
  })
  assert.equal(second.reused, true)
  assert.equal(mock.count("POST", "/-/issues"), 1, "复用后不再建 Issue")
  assert.equal(mock.count("PATCH", "/-/issues/42"), 1, "信箱 Issue 保持 open")
})

test("对话超预算时被截断而不是整段丢给 NPC", async () => {
  const mock = cnbMock()
  const huge = [
    { role: "system", content: "你是助手" },
    { role: "user", content: "x".repeat(40_000) },
    { role: "assistant", content: "y".repeat(40_000) },
    { role: "user", content: "最后的问题" },
  ]
  const result = await bridgeChat({
    ...base, messages: huge, fetchImpl: mock.fetchImpl, pollMs: 1, timeoutMs: 5_000,
  })
  assert.ok(result.promptChars <= 28_100, `下发字符数 ${result.promptChars}`)
  const startBody = JSON.parse(mock.calls.find((c) => c.url.endsWith("/-/npc/start")).body)
  assert.ok(startBody.userPrompt.length < 29_000)
  assert.ok(startBody.userPrompt.includes("最后的问题"))
})

test("空对话直接 400，不发任何请求", async () => {
  const mock = cnbMock()
  await assert.rejects(
    bridgeChat({ ...base, messages: [{ role: "user", content: "   " }], fetchImpl: mock.fetchImpl }),
    (error) => error.status === 400 && error.code === CODES.invalidRequest,
  )
  assert.equal(mock.calls.length, 0)
})

test("buildConversation 空输入", () => {
  assert.deepEqual(buildConversation([]), { text: "", dropped: 0, chars: 0 })
  assert.deepEqual(buildConversation(null), { text: "", dropped: 0, chars: 0 })
})
