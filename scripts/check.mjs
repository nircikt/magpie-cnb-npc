// 交付自检：manifest / 图标 / 契约形状 / 铁律回归 / 编码与凭据卫生。exit 1 即不可发布。
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs"
import { join, dirname, extname } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const fail = []
const ok = (cond, msg) => { if (!cond) fail.push(msg) }

// ---------- manifest ----------
ok(pkg.type === "module", "package.json type 必须是 module")
ok(pkg.main === "./index.mjs" && pkg.exports === "./index.mjs", "main/exports 必须指向 index.mjs")
ok(pkg.magpie?.name === "CNB NPC", "magpie.name 必须是 CNB NPC")
ok(pkg.magpie?.providers?.["cnb-npc"]?.id === "cnb-npc", "provider id 必须是 cnb-npc")
ok(/^data:image\/svg\+xml;base64,/u.test(pkg.magpie?.icon ?? ""), "icon 必须是 base64 SVG")
ok(pkg.magpie?.maxConcurrency === 1, "maxConcurrency 必须是 1（桥接慢，并发只会撞 429）")
ok(pkg.repository?.url?.includes("magpie-cnb-npc"), "缺 repository 字段")
ok((pkg.files ?? []).includes("scripts"), "files 必须包含 scripts（否则 npm 发布丢掉自检脚本）")

// ---------- 入口形状 ----------
const indexSrc = readFileSync(join(root, "index.mjs"), "utf8")
const exportMatches = indexSrc.match(/^export\s+(const|function|class|default)/gmu) ?? []
ok(exportMatches.length <= 2, `入口导出过多（${exportMatches.length}），会被当多个插件`)
ok(!/^\s*tool\s*:/mu.test(indexSrc), "入口仍在声明 tool 钩子（应为纯 provider）")
ok(!/from\s+["'][^"']*tools\.mjs["']/u.test(indexSrc), "入口仍 import 已删除的 src/tools.mjs")
ok(!readdirSync(join(root, "src")).includes("tools.mjs"), "src/tools.mjs 应已删除")

// ---------- 代码卫生 ----------
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) { walk(path); continue }
    if (![".mjs", ".js", ".json", ".md", ".yml"].includes(extname(name))) continue
    const text = readFileSync(path, "utf8")
    const rel = path.slice(root.length + 1)
    ok(!/[A-Za-z]:\\Users\\/u.test(text), `${rel} 含本机绝对路径`)
    ok(!/Bearer\s+[A-Za-z0-9_-]{20,}/u.test(text), `${rel} 疑似硬编码令牌`)
    ok(!text.includes("\uFFFD"), `${rel} 含 U+FFFD 替换字符`)
  }
}
walk(join(root, "src"))
walk(join(root, "tests"))
walk(join(root, "scripts"))

// ---------- 真值断言（import 真实源码） ----------
const mod = await import(pathToFileURL(join(root, "index.mjs")).href)
ok(typeof mod.default === "function", "default 必须是插件工厂")
const plugin = await mod.default({}, {})
ok(typeof plugin.config === "function", "缺 config")
ok(plugin.auth?.provider === "cnb-npc", "auth.provider 必须是 cnb-npc")
ok(Array.isArray(plugin.auth?.methods) && plugin.auth.methods.length > 0, "缺登录方式")
ok(plugin.auth?.maxConcurrency === 1, "auth.maxConcurrency 必须是 1")
ok(typeof plugin.auth?.loader === "function", "缺 loader")
ok(typeof plugin.provider?.models === "function", "缺 provider.models")
ok(plugin.tool === undefined, "不应暴露 tool 钩子（纯 provider）")

const cfg = {}
await plugin.config(cfg)
const models = cfg.provider["cnb-npc"].models
ok(Object.keys(models).length >= 13, `静态模型不足（${Object.keys(models).length}）`)
for (const [id, model] of Object.entries(models)) {
  ok(model.api?.id === id, `${id}: api.id 必须等于模型 id`)
  ok(model.toolcall === false, `${id}: 必须显式声明 toolcall=false`)
  ok(model.capabilities?.temperature === false, `${id}: temperature 必须如实为 false`)
  for (const key of ["text", "image", "audio", "video", "pdf"]) {
    ok(typeof model.capabilities?.input?.[key] === "boolean", `${id}: capabilities.input.${key} 必须是布尔`)
    ok(typeof model.capabilities?.output?.[key] === "boolean", `${id}: capabilities.output.${key} 必须是布尔`)
  }
  ok(model.limit?.context > 0 && model.limit?.output > 0, `${id}: 缺 limit.context/output`)
}

const loader = await plugin.auth.loader(async () => null)
const unauthorized = await loader.fetch("https://api.cnb.cool/v1/chat/completions", { method: "POST", body: "{}" })
ok(unauthorized.status === 401, "未登录时 loader 必须回 401")
const usage = await plugin.auth.usage(async () => ({ key: "k", metadata: { repo: "o/r" } }))
ok(Array.isArray(usage.windows) && !("used" in (usage.windows[0] ?? {})), "usage 窗口不能编造 used")

// ---------- 纯函数铁律 ----------
const { retryPolicyFor } = await import(pathToFileURL(join(root, "src", "cnb.mjs")).href)
ok(retryPolicyFor("GET") === 3, "GET 重试策略应为 3")
ok(retryPolicyFor("POST") === 1, "POST 必须单发（重复 Issue / 重复流水线）")
const { looksLikeRepo } = await import(pathToFileURL(join(root, "src", "auth.mjs")).href)
ok(!looksLikeRepo("a/..") && !looksLikeRepo("a/b/c") && looksLikeRepo("a/b"), "repo slug 校验有洞")
const { VERSION, parseRoles, estimateTokens, nameForRole } = await import(pathToFileURL(join(root, "src", "context.mjs")).href)
ok(VERSION === pkg.version, `VERSION(${VERSION}) 与 package.json(${pkg.version}) 不一致`)
ok(!parseRoles("npc:\n  roles:\n    - name: a\n  x:\n    - name: b\n").includes("b"), "parseRoles 串段")
ok(estimateTokens("abcd") === 1, "token 估算口径变了")
ok(nameForRole("kimi-k3.1-pro") === "Kimi K3.1 Pro", "动态角色显示名不可读")
const bridge = await import(pathToFileURL(join(root, "src", "bridge.mjs")).href)
const built = bridge.buildConversation([{ role: "system", content: "s" }, { role: "user", content: "x".repeat(4000) }], 200)
ok(built.text.length <= 420, `对话预算没生效（${built.text.length}）`)
ok(bridge.applyOutputLimits("abcdefgh", { maxTokens: 1 }).truncated, "max_tokens 未截断")
ok(bridge.pickAnswer([{ id: "1", body: "【对话】x", author: { is_npc: true } }], { startedAt: 0 }).content === "", "prompt 回显未被丢弃")

// ---------- 文档 ----------
const readme = readFileSync(join(root, "README.md"), "utf8")
ok(readme.includes("## 排错"), "README 缺排错段")
ok(readme.includes("## 安全"), "README 缺安全说明")
ok(existsSync(join(root, "CHANGELOG.md")), "缺 CHANGELOG.md")
ok(existsSync(join(root, "ERROR-CODES.md")), "缺 ERROR-CODES.md")

if (fail.length) {
  console.error("✗ check 失败：\n" + fail.map((f) => "  - " + f).join("\n"))
  process.exit(1)
}
console.log(`✓ check 通过：manifest / 图标 / 契约 / 铁律 / 编码卫生 / 文档（v${pkg.version}，${Object.keys(models).length} 个静态角色）`)
