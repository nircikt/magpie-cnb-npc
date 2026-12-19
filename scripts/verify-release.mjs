// 发布门：七项断言，exit 0 才允许对外宣称「已发布并装机」。
// 用法：node scripts/verify-release.mjs <tag> [spec 子串]
import { execSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { homedir } from "node:os"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const tag = process.argv[2]
const specHint = process.argv[3] ?? "magpie-cnb-npc"
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const fail = []
const ok = (cond, msg) => { if (!cond) fail.push(msg) }
const sh = (cmd) => execSync(cmd, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()

ok(Boolean(tag), "用法：node scripts/verify-release.mjs <tag> [spec 子串]")
if (!tag) { console.error("✗ " + fail.join("\n✗ ")); process.exit(1) }

// 1. 工作树干净
let status = ""
try { status = sh("git status --porcelain") } catch (error) { fail.push(`git status 失败：${error.message}`) }
ok(status === "", `工作树不干净：\n${status}`)

// 2. HEAD == tag commit
let head = ""
let tagCommit = ""
try {
  head = sh("git rev-parse HEAD")
  tagCommit = sh(`git rev-list -n 1 ${tag}`)
} catch (error) { fail.push(`读 HEAD/tag 失败：${error.message}`) }
ok(head && tagCommit && head === tagCommit, `HEAD(${head.slice(0, 8)}) != ${tag}(${tagCommit.slice(0, 8)})`)

// 3. 版本一致
const tagVersion = String(tag).replace(/^v/, "")
ok(tagVersion === pkg.version, `tag(${tag}) 与 package.json(${pkg.version}) 不一致`)
const ctxSrc = readFileSync(join(root, "src", "context.mjs"), "utf8")
ok(ctxSrc.includes(`VERSION = "${pkg.version}"`), "src/context.mjs 的 VERSION 与 package.json 不一致")

// 4. Release 存在且非 draft
let release = ""
try {
  release = sh(`gh release view ${tag} --json isDraft,isPrerelease,tagName,url`)
} catch (error) { fail.push(`gh release view 失败：${error.message}`) }
if (release) {
  const info = JSON.parse(release)
  ok(info.isDraft === false, "Release 仍是 draft")
  ok(info.tagName === tag, `Release tag 不匹配：${info.tagName}`)
}

// 5. 远端 tag commit == HEAD
let remoteTag = ""
try { remoteTag = sh(`git ls-remote --tags origin ${tag}^{}`).split(/\s+/)[0] ?? "" } catch (error) { fail.push(`ls-remote 失败：${error.message}`) }
ok(remoteTag === head && head !== "", `远端 tag(${remoteTag.slice(0, 8)}) != HEAD(${head.slice(0, 8)})`)

// 6. magpie 注册且 on
let list = ""
try { list = sh("magpie plugin list") } catch (error) { fail.push(`magpie plugin list 失败：${error.message}`) }
const line = list.split(/\r?\n/u).find((l) => l.includes(specHint)) ?? ""
ok(Boolean(line), `magpie 没注册 ${specHint}`)
ok(/\bon\b/u.test(line), `插件未启用：${line}`)

// 7. 装机版本 == 发布版本
let installedVersion = ""
try {
  const home = process.env.MAGPIE_CONFIG || join(homedir(), ".config", "magpie")
  const pluginsRoot = join(home, "plugins")
  if (existsSync(pluginsRoot)) {
    for (const name of sh(`ls "${pluginsRoot}"`).split(/\s+/u).filter(Boolean)) {
      const manifest = join(pluginsRoot, name, "package.json")
      if (existsSync(manifest) && name.includes(specHint)) installedVersion = JSON.parse(readFileSync(manifest, "utf8")).version
    }
  }
  if (!installedVersion) {
    const cfg = readFileSync(join(home, "plugin-loaded.json"), "utf8")
    const idx = cfg.indexOf(specHint)
    ok(idx >= 0, "plugin-loaded.json 里找不到该插件")
  }
} catch (error) { fail.push(`读取装机版本失败：${error.message}`) }
if (installedVersion) ok(installedVersion === pkg.version, `装机版本(${installedVersion}) != 发布版本(${pkg.version})`)

if (fail.length) {
  console.error("✗ 发布门失败：\n" + fail.map((f) => "  - " + f).join("\n"))
  process.exit(1)
}
console.log(`✓ 发布门通过：${tag}（v${pkg.version}）工作树干净 / HEAD==tag / Release 非 draft / 远端 tag 对齐 / magpie 已装并 on`)
