# CHANGELOG

## 1.0.2 — 2026-12-22

运行时代码与 1.0.1 相同；只修发布门脚本 `scripts/verify-release.mjs` 在 Windows 上的两处误报（1.0.1 首次真跑发布门时暴露）：

1. 全部改用 `execFileSync(cmd, args)` 参数数组，不再拼 shell 字符串——Windows `cmd` 会把 `git ls-remote --tags origin v1.0.1^{}` 里的 `^` 当转义符吃掉导致远端 tag 恒为空；`git ls-remote` 网络抖动重试 3 次，仍失败退回 `gh api repos/<slug>/commits/<tag>`。
2. 装机副本改按 `plugins/node_modules/<包名>/package.json` 定位并用 `readdirSync` 兜底，不再调用 Unix `ls`（Windows 报 `'ls' is not recognized`）。

### 验证

- `npm test` 44/44、`node scripts/check.mjs` 通过。
- `node scripts/verify-release.mjs v1.0.2 magpie-cnb-npc#<sha>` exit 0（七项门）。

## 1.0.1 — 2026-12-22

实机验收 `provider test` 25s 超时后追查出的三处运行时缺陷（1.0.0 只跑了单测与静态检查，未做真机对话）。

### 修复

1. **`sandbox` 默认不再下发**（P0，根因）：1.0.0 默认传 `sandbox: true`，实测 NPC 能触发（`success:true`、拿到 `sn`）却**从不回帖**——4 次运行（#200–#203）300s 内零评论。不传该字段（沿用流水线自身配置）后同角色 10s 回帖。现在只有显式配置布尔值才下发 `sandbox`。
2. **`npcStart` 的 `success:false` 不再被忽略**：上游明确拒绝触发时立即 502 `bridge_failed`（带上游 `message`），不再空等整轮超时；日志补记 `buildLogUrl`。
3. **超时/触发失败加 15s 负缓存**（`failureTtlMs`）：实测宿主对失败请求 1s 后自动重发，1.0.0 会因此建第二条 Issue、再烧一轮 NPC 流水线（#201 超时 → 1s 后 #202）。现在重发直接拿回同一错误（流式请求在首字节前返回真实 504 JSON），不再重复消耗。
4. SSE 错误帧补 `status` 字段；流式/非流式错误映射收敛到同一个 `failureResponse()`。
5. `timeoutMs` 默认 90s → 150s：实测回帖延迟 10–222s（37/40/59/222/45s 样本 + 本次 10s）。

### 验证

- `npm test`：44/44 通过（新增：sandbox 默认不下发/显式下发、`success:false` 立即失败且仍关 Issue、超时重发命中负缓存不开第二条流水线、流式错误帧带 status、负缓存过期后可恢复）。
- `node scripts/check.mjs` 通过。
- 真机：经 magpie 网关 `POST /v1/chat/completions`（stream）拿到 NPC 实际回帖；`magpie providers` 显示 CNB NPC 已登录且模型可用。

## 1.0.0 — 2026-12-20

按 0.1.0 审计出的 35 条问题全量重写（P0 11 条 / P1 12 条 / P2 12 条）。

### 破坏性变更

- **移除 tool 面**：删除 `tool` 钩子与 `src/tools.mjs`，不再暴露 `magpie-cnb-npc_ask` / `_status`。插件变为纯 provider。
- `maxConcurrency` 2 → 1（桥接单轮一条流水线，并发只会更快撞 429）。
- `capabilities.temperature` 从 `true` 改为 `false`（桥接不转发该参数，不能虚报）。

### 修复（P0）

1. `api()` 按方法分档重试：GET 3 / PATCH 2 / **POST 1** —— 不再重复建 Issue、不再重复触发 NPC 流水线。
2. 流式首字节：立即回 `role` 空 delta，等待期间每 5s 发 `: keepalive` SSE 注释帧；正文到达后给 `content` + `finish_reason` + `[DONE]`。
3. `usage` 不再恒 0：`prompt_tokens` 用实际下发字符数估算、`completion_tokens` 用回答字符数估算。
4. 未知模型判定：目录 miss 时先 `catalog.read()` 再判 404，冷启动不再误杀上游新增角色。
5. 目录改**并集**（动态 ∪ 静态）：上游抖动/解析失败不再抹掉已装角色。
6. 空登录态分层：从没登录 → 401；曾经登录过却读不到（重载窗口）→ 503 + `x-magpie-sign-in: kept`。
7. 403（scope/仓库只读）映射为账号级 429 + `retry-after: 30` + `scope_denied`，不再让宿主搁置模型。
8. 每个 HTTP 调用都有单请求超时（默认 20s，`AbortSignal` 合并），`listComments` 挂死不再拖死整轮。
9. 对话按 28K 字符预算截断：system 保底 30%、对话从最新往回填、记省略条数。
10. NPC 评论关联：只认本轮之后（60s 时钟偏差）且 id 变化、非 prompt 回显的 NPC 评论，多段合并。
11. repo slug 校验拒绝 `.` / `..` / 多层级；登录校验加 10s 超时与可重试文案。

### 改进（P1）

12. `reqId` 加随机后缀，Issue 标题带模型与 run id 并限长 120。
13. **会话级信箱复用**：同一段对话（首条消息哈希）复用同一条 Issue，省 2 次 API 且不刷屏。
14. 轮询指数退避 2s → 1.5×，封顶 8s；评论请求带 `sort=-created&page_size=50`。
15. `sleep()` 在 resolve 时摘除 abort 监听器，长轮询不再线性泄漏。
16. 所有响应体读取走 64KB 上限的 `readCapped()`。
17. `max_tokens` / `stop` 在插件侧真正生效（截断 + `finish_reason: length`）。
18. 图片/音频/文件 part、`tools`/`functions`/`response_format` 显式 400，不再静默丢弃。
19. `config()` 按键补齐缺失模型，老配置也能吃到新增角色。
20. 目录按 `metadata.npc` 派生 settings.yml 地址，与 `npcOf(auth)` 一致。
21. `parseRoles` 只认 `roles:` 段（支持引号与 `- role:`），无该段时退回全量扫。
22. 内部 FIFO 由宿主 `maxConcurrency: 1` 承担；不再自建账号池。
23. 请求级单飞 + 60s 结果复用，宿主 fallback 重发同一请求不再重复开流水线。

### 工程（P2）

24. 仓库上 GitHub，走 `github:nircikt/magpie-cnb-npc#<sha>` spec + annotated tag + Release。
25. 新增 `CHANGELOG.md` / `ERROR-CODES.md` / `.github/workflows/plugin-check.yml`（node 22/24 matrix）。
26. 测试 16 → 38 项：POST 不重试、403/401 分层、评论关联、信箱复用、预算截断、流式保活、幂等、取消、目录刷新。
27. `package.json` 补 `repository` / `author` / `homepage` / `bugs`，`files` 带上 `scripts`。
28. README 重写：能力边界表、排错表、选项表、安全说明。
29. prompt 硬约束（不改文件/不执行命令/只发一条评论）+ 默认 `sandbox: true` + 建议专用信箱仓库。
30. 多账号：每个账号独立 `repo`/`npc`，桥接状态按账号隔离（`conversationKey` 含 repo）。
31. `closeIssue` 用 swagger 核实的 `PATCH /issues/{n}` + `state/state_reason`；失败记 `warn` 不吞掉。
32. `usage()` 只给说明性窗口（无 `used`），文案注明“不参与路由”。
33. 日志走 `input.client.app.log`，全程 try/guard，无通道时零影响。
34. README 明示只支持 `/chat/completions` 与 `/models`，其它端点 501。
35. 动态角色显示名可读（`kimi-k3.1-pro` → `Kimi K3.1 Pro`），未知 id 走标题化。

### 验证

- `npm test`：38/38 通过。
- `node scripts/check.mjs`：manifest / 图标 / 契约 / 铁律 / 编码卫生 / 文档全过。
- `magpie plugin list`：`cnb-npc (CNB NPC, 13 models) signed in`，无 `tools` 行。

## 0.1.0 — 2026-12-16

首个可用版本：NPC 桥接 + OpenAI 兼容出口 + `status` / `ask` 两个 agent 工具。
