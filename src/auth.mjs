// 登录态：CNB 访问令牌（静态）+ 用户自己的仓库 slug。
// 记录形状：{ type:"api", key:<token>, access:<展示标识>, accountId:<指纹>, metadata:{ repo, npc, savedAt } }
import { createHash } from "node:crypto"
import { API_ROOT, DEFAULT_NPC } from "./context.mjs"

const LOGIN_TIMEOUT_MS = 10_000

export function normalizeToken(raw) {
  return String(raw ?? "").trim().replace(/^Bearer\s+/iu, "").trim()
}

export function normalizeRepo(raw) {
  let s = String(raw ?? "").trim()
  s = s.replace(/^git@cnb\.cool:/iu, "").replace(/\.git$/iu, "")
  s = s.replace(/^https?:\/\/cnb\.cool\//iu, "")
  s = s.replace(/\/-\/.*$/u, "")
  return s.replace(/^\/+|\/+$/gu, "")
}

// 只接受 org/repo 两段；拒绝 . 与 ..（否则 a/.. 会把请求拼到别的 API 路径上）。
export function looksLikeRepo(s) {
  const clean = String(s ?? "")
  if (!clean || clean.length > 200) return false
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(clean)) return false
  return clean.split("/").every((seg) => seg !== "." && seg !== ".." && seg.length > 0)
}

export function tokenOf(auth) {
  const direct = normalizeToken(auth?.key)
  if (direct) return direct
  return normalizeToken(auth?.metadata?.token)
}

export function repoOf(auth) {
  return normalizeRepo(auth?.metadata?.repo)
}

export function npcOf(auth) {
  return String(auth?.metadata?.npc ?? DEFAULT_NPC).trim() || DEFAULT_NPC
}

export function accountIdOf(token) {
  return `cnb-${createHash("sha256").update(String(token ?? "")).digest("hex").slice(0, 10)}`
}

// 校验令牌 + 仓库：读一次 Issue 列表（桥接需要 Issue 读写权限）。
// 有超时——`authorize` 里挂住会让登录弹窗一直转圈。
export async function validateLogin({ token, repo, fetchImpl = globalThis.fetch, timeoutMs = LOGIN_TIMEOUT_MS } = {}) {
  const clean = normalizeToken(token)
  const slug = normalizeRepo(repo)
  if (!clean) return { type: "failed", error: "CNB 访问令牌为空" }
  if (!looksLikeRepo(slug)) return { type: "failed", error: "仓库 slug 应形如 org/repo（例如 your-org/your-repo）" }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), Math.max(1000, Number(timeoutMs) || LOGIN_TIMEOUT_MS))
  timer.unref?.()
  let res
  try {
    res = await fetchImpl(`${API_ROOT}/${slug}/-/issues?page=1&page_size=1`, {
      headers: { authorization: `Bearer ${clean}`, accept: "application/vnd.cnb.api+json" },
      signal: ctrl.signal,
    })
  } catch (error) {
    const timedOut = ctrl.signal.aborted
    return { type: "failed", error: timedOut ? "CNB 在 10s 内没有响应，稍后重试" : `连不上 CNB：${error?.message ?? error}` }
  } finally {
    clearTimeout(timer)
  }
  if (res.status === 401) {
    return { type: "failed", error: "令牌无效（HTTP 401），请重新生成 CNB 访问令牌" }
  }
  if (res.status === 403) {
    return { type: "failed", error: `令牌没有 ${slug} 的权限（HTTP 403）。需要 Issue 读写 + repo-npc-start:r` }
  }
  if (res.status === 404) {
    return { type: "failed", error: `仓库 ${slug} 不存在或不可见` }
  }
  if (!res.ok) {
    return { type: "failed", error: `CNB 返回 HTTP ${res.status}，稍后重试` }
  }
  return {
    type: "success",
    key: clean,
    access: `cnb:${slug}`,
    accountId: accountIdOf(clean),
    metadata: { repo: slug, npc: DEFAULT_NPC, savedAt: new Date().toISOString() },
  }
}

export function cnbAuthMethods({ fetchImpl = globalThis.fetch } = {}) {
  return [
    {
      type: "api",
      label: "CNB 访问令牌 + 仓库（免费 NPC 模型）",
      get prompts() {
        return [
          {
            type: "password",
            key: "token",
            message: "CNB 访问令牌（cnb.cool → 设置 → 访问令牌；需 Issue 读写 + repo-npc-start:r 权限）",
            placeholder: "粘贴令牌原文",
            validate: (v) => (normalizeToken(v) ? undefined : "令牌为空"),
          },
          {
            type: "text",
            key: "repo",
            message: "你的 CNB 仓库 slug（org/repo，NPC 会在这个仓库里建临时 Issue 回帖；用自己的私有仓库即可）",
            placeholder: "your-org/your-repo",
            validate: (v) => (looksLikeRepo(normalizeRepo(v)) ? undefined : "应形如 org/repo"),
          },
        ]
      },
      async authorize(inputs) {
        const obj = Array.isArray(inputs) ? { token: inputs[0], repo: inputs[1] } : (inputs ?? {})
        return validateLogin({ token: obj.token, repo: obj.repo, fetchImpl })
      },
    },
  ]
}
