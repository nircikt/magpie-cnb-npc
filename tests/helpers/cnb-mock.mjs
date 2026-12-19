// 共享的 CNB OpenAPI 假服务：形状按 https://api.cnb.cool/swagger.json 核对。
export const YAML = [
  "npc:",
  "  roles:",
  "    - name: hy4-flash",
  "    - name: deepseek-v4.1-flash",
  "    - name: qwen4-max",
  "    - name: glm-5.4",
  "  other:",
  "    - name: not-a-role",
  "",
].join("\n")

export const NPC_AUTHOR = { is_npc: true, username: "npc/WorkBuddyCode(deepseek-v4.1-flash)" }
export const USER_AUTHOR = { is_npc: false, username: "someone" }

export function comment(id, body, { author = NPC_AUTHOR, at = Date.now() } = {}) {
  return { id, body, author, created_at: new Date(at).toISOString() }
}

export function cnbMock({
  answer = "答案",
  yaml = YAML,
  validateStatus = 200,
  issueNumber = 42,
  startStatus = 200,
  startBody = { sn: "sn-1" },
  commentsFor = null,
  commentDelayMs = 0,
  onCall = null,
} = {}) {
  const calls = []
  let commentReads = 0
  const fetchImpl = async (url, init = {}) => {
    const u = String(url)
    const method = String(init.method ?? "GET").toUpperCase()
    calls.push({ url: u, method, body: init.body })
    try { onCall?.(u, method, calls.length) } catch { /* ignore */ }
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })

    if (u.includes("/-/git/raw/") && u.endsWith("settings.yml")) return new Response(yaml, { status: 200 })
    if (/\/-\/issues\?/u.test(u) && method === "GET") return json([], validateStatus)
    if (/\/-\/issues$/u.test(u) && method === "POST") return json({ number: issueNumber })
    if (u.endsWith("/-/npc/start") && method === "POST") {
      if (startStatus >= 400) return json({ message: "npc start failed" }, startStatus)
      return json(startBody)
    }
    if (u.includes(`/-/issues/${issueNumber}/comments`) && method === "GET") {
      commentReads += 1
      if (commentDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, commentDelayMs))
      if (commentsFor) return json(commentsFor(commentReads, calls) ?? [])
      if (commentReads < 2) return json([])
      return json([comment(`c-${commentReads}`, answer)])
    }
    if (u.includes(`/-/issues/${issueNumber}`) && method === "PATCH") return json({ number: issueNumber, state: "closed" })
    return json({ message: `unmocked ${method} ${u}` }, 404)
  }
  return {
    fetchImpl,
    calls,
    get commentReads() { return commentReads },
    count: (method, fragment = "") => calls.filter((c) => c.method === method && c.url.includes(fragment)).length,
  }
}
