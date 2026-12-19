import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import {
  ROLE_DEFS, nameForRole, modelEntry, modelsForConfig, modelsForProvider, modelsForIds,
  stripModelPrefix, parseRoles, estimateTokens, PROMPT_CHAR_BUDGET, settingsUrlFor,
} from "../src/context.mjs"
import {
  buildConversation, buildNpcPrompt, pickAnswer, applyOutputLimits,
  conversationKey, scanContent, createIssueRegistry, isNpcComment,
} from "../src/bridge.mjs"
import { normalizeToken, normalizeRepo, looksLikeRepo, tokenOf, repoOf, npcOf, accountIdOf } from "../src/auth.mjs"
import { comment, NPC_AUTHOR, USER_AUTHOR } from "./helpers/cnb-mock.mjs"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const SRC = join(ROOT, "src")

test("parseRoles 只认 roles: 段内的角色名，段外同名键不收", () => {
  const yaml = [
    "npc:",
    "  roles:",
    "    - name: hy4-flash",
    "    - name: \"glm-5.4\"",
    "    - role: qwen4-max",
    "    - name: hy4-flash",
    "  labels:",
    "    - name: not-a-role",
    "",
  ].join("\n")
  assert.deepEqual(parseRoles(yaml), ["hy4-flash", "glm-5.4", "qwen4-max"])
  assert.deepEqual(parseRoles(""), [])
  assert.deepEqual(parseRoles(null), [])
})

test("parseRoles 没有 roles: 段时退回旧的全量扫（格式变化不清零）", () => {
  assert.deepEqual(parseRoles("models:\n  - name: hy4\n  - name: glm-5.4\n"), ["hy4", "glm-5.4"])
})

test("模型形状：静态 tool_call / 动态 toolcall，纯文本能力齐全，temperature 如实为 false", () => {
  const s = modelEntry({ id: "x", name: "X" }, false)
  const d = modelEntry({ id: "x", name: "X" }, true)
  assert.equal(s.tool_call, false)
  assert.equal(d.toolcall, false)
  assert.equal(s.capabilities.toolcall, false)
  assert.equal(s.capabilities.temperature, false)
  assert.equal(s.capabilities.input.text, true)
  assert.equal(s.capabilities.output.text, true)
  for (const key of ["image", "audio", "video", "pdf"]) {
    assert.equal(s.capabilities.input[key], false, `input.${key} 必须是 false`)
    assert.equal(s.capabilities.output[key], false, `output.${key} 必须是 false`)
  }
  assert.deepEqual(s.modalities.input, ["text"])
  assert.equal(s.api.id, "x")
  assert.equal(s.free, true)
})

test("目录覆盖全部静态角色，动态 id 追加且显示名可读", () => {
  const c = modelsForConfig()
  const p = modelsForProvider()
  assert.deepEqual(Object.keys(c), ROLE_DEFS.map((r) => r.id))
  assert.deepEqual(Object.keys(p), Object.keys(c))
  const extra = modelsForIds(["brand-new-role"])
  assert.equal(extra["brand-new-role"].name, "Brand New Role")
  assert.equal(nameForRole("kimi-k3.1-pro"), "Kimi K3.1 Pro")
  assert.equal(nameForRole("qwen4-max"), "Qwen4 Max")
})

test("stripModelPrefix / settingsUrlFor", () => {
  assert.equal(stripModelPrefix("cnb-npc/glm-5.4"), "glm-5.4")
  assert.equal(stripModelPrefix("cnb-npc:glm-5.4"), "glm-5.4")
  assert.equal(stripModelPrefix(null), "")
  assert.equal(settingsUrlFor("npc/WorkBuddyCode"), "https://cnb.cool/npc/WorkBuddyCode/-/git/raw/main/.cnb/settings.yml")
  assert.equal(settingsUrlFor("@npc/X"), "https://cnb.cool/npc/X/-/git/raw/main/.cnb/settings.yml")
})

test("estimateTokens 为 4 字符 ≈ 1 token", () => {
  assert.equal(estimateTokens(""), 0)
  assert.equal(estimateTokens("abcd"), 1)
  assert.equal(estimateTokens("abcde"), 2)
})

test("scanContent 识别非文本 part", () => {
  assert.equal(scanContent([{ role: "user", content: "hi" }]).hasNonText, false)
  assert.equal(scanContent([{ role: "user", content: [{ type: "text", text: "hi" }] }]).hasNonText, false)
  const scan = scanContent([{ role: "user", content: [{ type: "image_url", image_url: { url: "x" } }, { type: "text", text: "y" }] }])
  assert.equal(scan.hasNonText, true)
  assert.deepEqual(scan.nonText, ["image_url"])
})

test("buildConversation 保留 system、从最新往回填、记省略条数", () => {
  const messages = [
    { role: "system", content: "你是助手" },
    { role: "user", content: "很旧的问题" + "x".repeat(500) },
    { role: "assistant", content: "很旧的回答" + "y".repeat(500) },
    { role: "user", content: "最新的问题" },
  ]
  const full = buildConversation(messages, PROMPT_CHAR_BUDGET)
  assert.ok(full.text.includes("[system]\n你是助手"))
  assert.ok(full.text.includes("最新的问题"))
  assert.equal(full.dropped, 0)

  const tight = buildConversation(messages, 300)
  assert.ok(tight.text.includes("[system]\n你是助手"))
  assert.ok(tight.text.includes("最新的问题"), "最新一条必须保底")
  assert.ok(tight.text.length <= 340, `预算要生效，实际 ${tight.text.length}`)
  assert.ok(tight.dropped >= 1)
  assert.ok(tight.text.includes("因桥接预算被省略"))
})

test("buildNpcPrompt 含 issue 编号、对话与硬约束", () => {
  const prompt = buildNpcPrompt(7, "[user]\n问题", { model: "glm-5.4" })
  assert.ok(prompt.includes("issue #7"))
  assert.ok(prompt.includes("[user]\n问题"))
  assert.ok(prompt.includes("不要执行命令"))
  assert.ok(prompt.includes("glm-5.4"))
})

test("pickAnswer 只认本轮之后的 NPC 评论，合并多段，丢弃回显", () => {
  const now = Date.now()
  const comments = [
    comment("old", "上一轮的答案", { at: now - 10 * 60_000 }),
    { id: "u1", body: "我只是路过", author: USER_AUTHOR, created_at: new Date(now).toISOString() },
    { id: "echo", body: "【对话】[user]\nhi", author: NPC_AUTHOR, created_at: new Date(now).toISOString() },
    comment("c1", "第一段", { at: now }),
    comment("c2", "第二段", { at: now + 10 }),
  ]
  const answer = pickAnswer(comments, { startedAt: now })
  assert.equal(answer.content, "第一段\n\n第二段")
  assert.equal(answer.lastId, "c2")

  const after = pickAnswer(comments, { startedAt: now, sinceId: "c1" })
  assert.equal(after.content, "第二段")

  assert.equal(pickAnswer([], { startedAt: now }).content, "")
  assert.equal(isNpcComment({ author: { is_npc: true } }), true)
  assert.equal(isNpcComment({ author: { username: "npc/x" } }), true)
  assert.equal(isNpcComment({ author: { username: "u" } }), false)
})

test("applyOutputLimits 落地 stop 与 max_tokens", () => {
  assert.deepEqual(applyOutputLimits("hello world", { stop: "world" }), { content: "hello", truncated: true })
  assert.deepEqual(applyOutputLimits("abcdefgh", { maxTokens: 1 }), { content: "abcd", truncated: true })
  assert.deepEqual(applyOutputLimits("short", {}), { content: "short", truncated: false })
  assert.deepEqual(applyOutputLimits(null, {}), { content: "", truncated: false })
})

test("pickAnswer：进度噪音 + 长答案时只取长答案", () => {
  const now = Date.now()
  const longAnswer = "很长的答案".repeat(50)
  const list = [comment("p", "开始执行，请稍等", { at: now }), comment("a", longAnswer, { at: now + 5 })]
  assert.equal(pickAnswer(list, { startedAt: now }).content, longAnswer)
})

test("conversationKey 同首条消息稳定、不同仓库/模型分开", () => {
  const a = conversationKey({ repo: "o/r", npc: "npc/W", messages: [{ role: "user", content: "同一句" }] })
  const b = conversationKey({ repo: "o/r", npc: "npc/W", messages: [{ role: "user", content: "同一句" }, { role: "assistant", content: "x" }, { role: "user", content: "第二问" }] })
  const c = conversationKey({ repo: "o/other", npc: "npc/W", messages: [{ role: "user", content: "同一句" }] })
  assert.equal(a, b)
  assert.notEqual(a, c)
})

test("issue registry 有 TTL 与容量上限", () => {
  const registry = createIssueRegistry({ ttlMs: 5, max: 2 })
  registry.set("k1", { number: 1, lastId: "c" })
  assert.equal(registry.get("k1").number, 1)
  registry.set("k2", { number: 2 })
  registry.set("k3", { number: 3 })
  assert.ok(registry.size <= 2)
  registry.drop("k3")
  assert.equal(registry.get("k3"), null)
})

test("normalizeToken/Repo 与 slug 校验（拒绝 .. 与多余层级）", () => {
  assert.equal(normalizeToken(" Bearer abc \n"), "abc")
  assert.equal(normalizeRepo("https://cnb.cool/o/r.git"), "o/r")
  assert.equal(normalizeRepo("git@cnb.cool:o/r.git"), "o/r")
  assert.equal(normalizeRepo("o/r/-/issues"), "o/r")
  assert.equal(normalizeRepo(" o/r "), "o/r")
  assert.ok(looksLikeRepo("o/r"))
  assert.ok(!looksLikeRepo("o"))
  assert.ok(!looksLikeRepo("o/r/extra"))
  assert.ok(!looksLikeRepo("o/.."))
  assert.ok(!looksLikeRepo("../r"))
  assert.equal(tokenOf({ key: "t" }), "t")
  assert.equal(tokenOf({ metadata: { token: "legacy" } }), "legacy")
  assert.equal(repoOf({ metadata: { repo: "o/r" } }), "o/r")
  assert.equal(npcOf({}), "npc/WorkBuddyCode")
  assert.ok(accountIdOf("t").startsWith("cnb-"))
  assert.notEqual(accountIdOf("t"), accountIdOf("u"))
})

test("1.0.0 起不带 tool 面：src/tools.mjs 不存在、入口不声明 tool 也不 import", () => {
  assert.equal(existsSync(join(SRC, "tools.mjs")), false)
  const indexSrc = readFileSync(join(ROOT, "index.mjs"), "utf8")
  assert.ok(!/from\s+["'][^"']*tools\.mjs["']/u.test(indexSrc))
  assert.ok(!/^\s*tool\s*:/mu.test(indexSrc))
})
