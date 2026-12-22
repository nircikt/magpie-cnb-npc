// NPC 桥接核心：建临时 Issue → NpcStart 按角色名触发 → 轮询评论取回答 → 关 Issue。
// 1.0.0：对话预算截断、评论按 id/时间关联、会话级 Issue 复用、轮询指数退避、清理必达。
import { createHash } from "node:crypto"
import { PROMPT_CHAR_BUDGET } from "./context.mjs"
import { createIssue, npcStart, listComments, closeIssue, sleep } from "./cnb.mjs"
import { BridgeError, CODES } from "./errors.mjs"

// 服务器时间与本地时钟的允许偏差：早于「本轮开始 - 60s」的 NPC 评论一律不算本轮答案。
const CLOCK_SKEW_MS = 60_000
const MAX_POLL_MS = 8_000

export function isNpcComment(comment) {
  return comment?.author?.is_npc === true || String(comment?.author?.username ?? "").startsWith("npc/")
}

// 图片/工具等非文本 part：桥接只吃文本，必须显式拒绝而不是丢图后假装回答。
export function scanContent(messages) {
  const nonText = new Set()
  for (const message of Array.isArray(messages) ? messages : []) {
    const content = message?.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      const type = String(part?.type ?? "text")
      if (type !== "text" && type !== "input_text") nonText.add(type)
    }
  }
  return { nonText: [...nonText], hasNonText: nonText.size > 0 }
}

export function collectParts(messages) {
  const parts = []
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = String(message?.role || "user")
    let content = message?.content
    if (Array.isArray(content)) {
      content = content
        .map((part) => (typeof part === "string" ? part : (part?.type === "text" || part?.type === "input_text" ? part?.text ?? "" : "")))
        .join("")
    }
    if (typeof content !== "string") continue
    const text = content.trim()
    if (!text) continue
    parts.push({ role, block: `[${role}]\n${text}` })
  }
  return parts
}

// system 保底（最多 30% 预算），对话从最新往回填；整条装不下时截尾并记省略条数。
export function buildConversation(messages, budget = PROMPT_CHAR_BUDGET) {
  const parts = collectParts(messages)
  if (parts.length === 0) return { text: "", dropped: 0, chars: 0 }
  const max = Math.max(128, Number(budget) || PROMPT_CHAR_BUDGET)
  const system = parts.filter((p) => p.role === "system")
  const dialogue = parts.filter((p) => p.role !== "system")

  const systemBudget = Math.floor(max * 0.3)
  const keptSystem = []
  let used = 0
  for (const part of system) {
    if (used + part.block.length > systemBudget) break
    keptSystem.push(part.block)
    used += part.block.length
  }

  const remaining = max - used
  const keptDialogue = []
  let size = 0
  for (let i = dialogue.length - 1; i >= 0; i -= 1) {
    const block = dialogue[i].block
    const room = remaining - size
    if (room <= 0) break
    const take = Math.min(block.length, room)
    keptDialogue.unshift(take === block.length ? block : block.slice(block.length - take))
    size += take
    if (take < block.length) break
  }

  const dropped = dialogue.length - keptDialogue.length
  const note = dropped > 0 ? `[note] 更早的 ${dropped} 条消息因桥接预算被省略\n\n` : ""
  const text = [keptSystem.join("\n\n"), `${note}${keptDialogue.join("\n\n")}`].filter(Boolean).join("\n\n").trim()
  return { text, dropped, chars: text.length }
}

export function buildNpcPrompt(issueNumber, conversation, { model = "" } = {}) {
  return [
    `你现在只做一件事：回答下面【对话】里最后一条用户消息。`,
    `不要修改任何文件、不要创建分支或 PR、不要执行命令、不要安装依赖、不要访问网络。`,
    `把最终回答的原文作为评论发布到本仓库 issue #${issueNumber} 下：只发一条评论，评论内容就是回答本身，` +
      `不要加前后缀、不要复述这条指令、不要 @ 任何人。做不到就只发一条评论说明“无法回答”。`,
    model ? `（本轮角色：${model}）` : "",
    "",
    `【对话】`,
    conversation,
  ].filter((line) => line !== "").join("\n")
}

// 只认本轮之后的 NPC 评论：按 id 去重、按 created_at 过滤、合并多段、丢掉 prompt 回显。
export function pickAnswer(comments, { sinceId = "", startedAt = 0 } = {}) {
  const list = Array.isArray(comments) ? comments : (comments?.data ?? [])
  const accepted = []
  for (const comment of list) {
    if (!isNpcComment(comment)) continue
    const body = typeof comment?.body === "string" ? comment.body.trim() : ""
    if (!body) continue
    if (body.includes("【对话】")) continue
    const id = String(comment?.id ?? "")
    if (sinceId && id && id === sinceId) continue
    const at = Date.parse(comment?.created_at ?? "")
    if (startedAt && Number.isFinite(at) && at < startedAt - CLOCK_SKEW_MS) continue
    accepted.push({ id, body, at: Number.isFinite(at) ? at : 0 })
  }
  if (accepted.length === 0) return { content: "", lastId: sinceId }
  accepted.sort((a, b) => (a.at - b.at) || String(a.id).localeCompare(String(b.id)))
  return {
    content: mergeAnswers(accepted),
    lastId: accepted[accepted.length - 1].id || sinceId,
  }
}

// 上游常见「先发一条进度、再发长答案」或「长答案拆成多段」：
// 末条占总量 60% 以上时只取末条（进度噪音不进正文），否则按时间合并。
export function mergeAnswers(accepted) {
  if (accepted.length === 0) return ""
  if (accepted.length === 1) return accepted[0].body
  const total = accepted.reduce((sum, item) => sum + item.body.length, 0)
  const last = accepted[accepted.length - 1]
  if (last.body.length >= total * 0.6) return last.body
  return accepted.map((item) => item.body).join("\n\n").trim()
}

// max_tokens / stop 在插件侧落地（上游不认这两个参数）。
export function applyOutputLimits(content, { maxTokens, stop } = {}) {
  let text = String(content ?? "")
  let truncated = false
  const stops = Array.isArray(stop) ? stop : (typeof stop === "string" && stop ? [stop] : [])
  for (const marker of stops) {
    if (typeof marker !== "string" || !marker) continue
    const index = text.indexOf(marker)
    if (index >= 0) { text = text.slice(0, index); truncated = true }
  }
  const limit = Number(maxTokens)
  if (Number.isFinite(limit) && limit > 0) {
    const maxChars = Math.floor(limit * 4)
    if (text.length > maxChars) { text = text.slice(0, maxChars); truncated = true }
  }
  return { content: text.trim(), truncated }
}

export function conversationKey({ repo, npc, messages }) {
  const first = collectParts(messages)[0]?.block ?? ""
  return createHash("sha256").update(`${repo}\n${npc}\n${first}`).digest("hex").slice(0, 16)
}

// 会话级信箱：同一段对话的后续轮次复用同一条 Issue（少 2 次 API、不刷屏 issue 列表）。
export function createIssueRegistry({ ttlMs = 15 * 60_000, max = 200 } = {}) {
  const map = new Map()
  function prune(now) {
    for (const [key, entry] of map) if (now - entry.at > ttlMs) map.delete(key)
    while (map.size > max) map.delete(map.keys().next().value)
  }
  return {
    get(key) {
      const entry = map.get(key)
      if (!entry) return null
      if (Date.now() - entry.at > ttlMs) { map.delete(key); return null }
      return entry
    },
    set(key, entry) {
      map.set(key, { ...entry, at: Date.now() })
      prune(Date.now())
    },
    drop(key) { map.delete(key) },
    get size() { return map.size },
    clear() { map.clear() },
  }
}

export async function bridgeChat({
  token, repo, npc, model, messages,
  fetchImpl = globalThis.fetch, signal,
  timeoutMs = 150_000, pollMs = 2_000, reqId = "",
  // sandbox 默认不传：2026-12-22 实测传 true 时 NPC 能触发（success:true）却从不回帖，
  // 不传则沿用 NPC 流水线自身配置、10–60s 正常回帖。只有用户显式配置布尔值才下发。
  onEvent = null, sandbox = undefined, reuse = true, registry = null,
} = {}) {
  const note = (message, level = "info") => { try { onEvent?.(message, level) } catch { /* 日志通道异常不影响桥接 */ } }
  const conversation = buildConversation(messages)
  if (!conversation.text) throw new BridgeError("对话为空", { status: 400, code: CODES.invalidRequest })
  const startedAt = Date.now()
  const startedIso = startedAt

  let issueNumber = null
  let lastId = ""
  let reused = false
  const key = registry && reuse ? conversationKey({ repo, npc, messages }) : null
  const cached = key ? registry.get(key) : null
  if (cached && cached.repo === repo && cached.npc === npc) {
    issueNumber = cached.number
    lastId = cached.lastId ?? ""
    reused = true
    note(`bridge reuse issue #${issueNumber} (${model})`)
  }

  if (!issueNumber) {
    const issue = await createIssue({
      token, repo, fetchImpl, signal,
      title: `npc-bridge ${reqId || model}`.slice(0, 120),
      body: `CNB NPC 桥接临时 Issue（模型 ${model}，run ${reqId || "-"}）。回答写在评论里。`,
    })
    issueNumber = Number(issue?.number ?? issue?.id ?? 0) || null
    if (!issueNumber) throw new BridgeError("创建 Issue 失败：未返回编号", { status: 502, code: CODES.bridgeFailed })
    note(`bridge issue #${issueNumber} (${model})`)
  }

  try {
    const started = await npcStart({
      token, repo, npc: `@${npc}(${model})`,
      userPrompt: buildNpcPrompt(issueNumber, conversation.text, { model }),
      title: `npc-bridge ${reqId || model}`.slice(0, 120),
      sandbox, fetchImpl, signal,
    })
    // success:false = 上游明确拒绝触发（额度/权限/参数），不必空等整轮超时。
    if (started?.success === false) {
      throw new BridgeError(`NPC 触发失败：${started?.message || "上游未接受本次运行"}`, {
        status: 502, code: CODES.bridgeFailed, model,
      })
    }
    note(`npc started sn=${started?.sn ?? ""}${started?.buildLogUrl ? ` log=${started.buildLogUrl}` : ""}`)

    const deadline = startedAt + Math.max(5_000, Number(timeoutMs) || 150_000)
    let attempt = 0
    for (;;) {
      const wait = Math.min(Math.max(Number(pollMs) || 2_000, 1) * (1 + attempt * 0.5), MAX_POLL_MS)
      await sleep(wait, signal)
      attempt += 1
      if (Date.now() > deadline) {
        throw new BridgeError(`NPC ${Math.round((Number(timeoutMs) || 150_000) / 1000)}s 内未回帖（模型 ${model}）`, {
          status: 504, code: CODES.bridgeTimeout, model,
        })
      }
      const comments = await listComments({ token, repo, number: issueNumber, fetchImpl, signal })
      const answer = pickAnswer(comments, { sinceId: lastId, startedAt: startedIso })
      if (answer.content) {
        if (key) registry.set(key, { repo, npc, number: issueNumber, lastId: answer.lastId })
        note(`bridge answered #${issueNumber} chars=${answer.content.length} ms=${Date.now() - startedAt}`)
        return {
          content: answer.content,
          model,
          issue: issueNumber,
          ms: Date.now() - startedAt,
          lastId: answer.lastId,
          reused,
          promptChars: conversation.text.length,
          dropped: conversation.dropped,
        }
      }
    }
  } catch (error) {
    if (key) registry.drop(key)
    throw error
  } finally {
    // 每轮专属的 Issue 要关掉（否则仓库里堆垃圾）；复用的信箱保持 open。
    // 清理不挂调用方 signal——客户端取消也要把 Issue 关掉，且必须 await。
    if (!reused) await closeIssue({ token, repo, number: issueNumber, fetchImpl }).catch((error) => {
      note(`close issue #${issueNumber} failed: ${error?.message ?? error}`, "warn")
    })
  }
}
