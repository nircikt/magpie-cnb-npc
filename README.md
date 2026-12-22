# magpie-cnb-npc

把 **cnb.cool 的免费 NPC 模型**接进 magpie：`deepseek-v4.1-flash`、`glm-5.4`、`qwen4-max`、`minimax-m4`、`kimi-k3.1-pro`、`step-5`、`mimo-v2.6-pro`、`hy4`、`hy4-flash` 等 13 个角色。

纯 provider：只有 `config` / `auth` / `provider` 三个面，**不向宿主暴露任何 agent 工具**（没有 `magpie-cnb-npc_ask` / `_status`）。

## 为什么不是普通反代

实测：CNB 的 AI 网关 `POST /{repo}/-/ai/chat/completions` **无视 `model` 字段**——body、`?model=`、`X-Model`/`X-CNB-Model`/`X-NPC-Name` 等请求头全部无效，一律回 `hy4-flash`。

这些模型只存在于 NPC 角色里：官方 `NpcStart` 接口按角色名路由（`角色名 = 模型名`）。本插件因此走：

```
取/建 Issue（回信信箱） → NpcStart(@npc/WorkBuddyCode(角色名)) → 轮询评论取回回答 → 关 Issue
```

再以 OpenAI 兼容格式交给 magpie（`/v1/models` + `/v1/chat/completions`，支持流式与非流式）。

端点与字段以 `https://api.cnb.cool/swagger.json` 为准（`npc/start`、`issues`、`issues/{n}/comments`、`issues/{n}` 的 PATCH 均已核对）。

## 安装与登录

```bash
magpie plugin add github:nircikt/magpie-cnb-npc#<sha>
magpie provider on cnb-npc
magpie plugin login cnb-npc
```

登录需要两项：

1. **CNB 访问令牌**（cnb.cool → 设置 → 访问令牌），需要 Issue 读写 + `repo-npc-start:r` 权限；
2. **你自己的仓库 slug**（`org/repo`）——NPC 会在这个仓库里建临时 Issue 回帖，用自己的私有仓库即可。

登录只做一次只读校验（读 Issue 列表，10s 超时），令牌存 magpie 凭据库，不进对话/日志。

## 使用

登录后在 magpie 模型列表里选 `CNB NPC` 下的模型即可聊天。

可选插件 options（`plugins.json` 里该插件的 `options`）：

| 选项 | 缺省 | 说明 |
|---|---|---|
| `reuseMailbox` | `true` | 同一段对话（首条消息相同）复用同一条信箱 Issue，少 2 次 API 且不刷屏 issue 列表 |
| `sandbox` | 不传 | 默认不下发，沿用 NPC 流水线自身配置。**实测传 `true` 会让 NPC 能触发却永不回帖**（2026-12-22），只有显式配 `true`/`false` 才下发 |
| `timeoutMs` | `150000` | 单轮桥接上限（含轮询），超时回 504；实测回帖延迟 10–222s |
| `pollMs` | `2000` | 首次轮询间隔；之后按 1.5 倍退避，封顶 8s |
| `keepaliveMs` | `5000` | 流式响应等待期间的 SSE 注释帧间隔（`x-magpie-sign-in` 之外的唯一保活手段） |
| `resultTtlMs` | `60000` | 同一请求（模型+消息+参数）的结果复用窗口，防止宿主 fallback 重复开流水线 |
| `failureTtlMs` | `15000` | 超时/触发失败后的负缓存窗口：宿主 1s 后自动重发同一请求直接拿回同一错误，不再开第二条流水线 |

## 能力边界

| 能力 | 状态 | 说明 |
|---|---|---|
| 流式响应 | 半支持 | 首帧立刻回 `role`，等待期间发 `: keepalive`；正文到达后一次性给出（桥接没有增量语义） |
| `max_tokens` | 支持（截断） | 按 4 字符 ≈ 1 token 在插件侧截断，并标 `finish_reason: "length"` |
| `stop` | 支持（截断） | 命中即截断 |
| `temperature` | 不支持 | 能力位如实声明 `false`，桥接不转发 |
| `tools` / `functions` / `response_format` | 明确 400 | `unsupported_parameter`，不静默忽略 |
| 图片 / 音频 / 文件 | 明确 400 | `unsupported_content`，不丢图后假装回答 |
| `usage` | 估算 | `prompt_tokens` 用实际下发字符数估算，`completion_tokens` 用回答字符估算；不是上游账本 |
| `/v1/responses`、`/v1/embeddings` | 不支持 | 回 501 `not_implemented` |

## 排错

| 现象 | 原因 | 处理 |
|---|---|---|
| 401 `sign_in_required` | 没有令牌或没有仓库 slug | `magpie plugin login cnb-npc` 重登 |
| 401 `sign_in_expired` | 令牌被吊销 | 重新生成令牌后重登 |
| 429 `scope_denied` | 令牌缺 Issue 读写 / `repo-npc-start`；或仓库只读 | 补权限后等 30s（响应带 `retry-after`） |
| 404 `model_unavailable` | 角色不在该 NPC 的 `settings.yml` 里 | 看 `/v1/models`；角色名=模型名 |
| 504 `bridge_timeout` | NPC 150s 内没回帖（排队/额度/角色忙） | 稍后重试；看临时 Issue 里 NPC 是否报错；若日志里 `sn` 有值但永不回帖，先确认没配 `sandbox: true` |
| 502 `bridge_failed` | `npc/start` 返回 `success:false`（额度/权限/参数被上游拒绝） | 看错误文案里的 `message`；不再空等整轮超时 |
| 200 流式只有 `: keepalive` 后无正文 | 上游 NPC 未回帖，桥接在超时后发 SSE 错误帧 | 同 504 |
| 502 `upstream_error` | CNB 5xx、网络抖动 | 已按方法分档重试（GET 3 次、POST 单发），仍失败就重试本轮 |
| Issue 没被关闭 | 清理请求失败（会被记 `warn`） | 手动关掉；不会影响下一次请求 |
| 回答里带“我无法访问…” | NPC 执行了仓库上下文而不是纯回答 | 换角色重试；这是上游行为 |

## 安全

- 这条通路会在**你自己的仓库里**触发 NPC 流水线，NPC 对仓库有写权限。插件已做三件事：prompt 里硬约束“不要改文件/不要执行命令/只发一条评论”、每次回答只认 NPC 作者的评论、`sandbox` 默认不下发（沿用流水线自身配置；传 `true` 实测导致不回帖，故不默认开启）。
- 仍然建议：**用一条专用的信箱仓库**（只有 Issue、没有源码/密钥），不要在放生产代码或凭据的仓库上登录。
- 令牌只存 magpie 凭据库；插件不打印令牌（`accountId` 是令牌的 sha256 前缀，仅用于多账号区分）。
- 桥接会把对话原文写进 Issue 正文的 prompt 里——**等于把对话内容发到 CNB 服务端**，涉及敏感内容时请勿使用。

## 限制

- **慢**：每次请求起一条流水线，约 **7–30 秒**；流式只是保活，不是逐字流。适合低频/后台调用。
- **计费**：消耗 CNB 构建核时 + NPC 额度，不是 AI 网关额度；模型声明为 `free` / `cost:0`。
- **纯文本**：不支持工具调用 / 图片 / 思考档（能力位已如实关闭）。
- **角色会变**：目录每 10 分钟从 `npc/WorkBuddyCode/.cnb/settings.yml` 刷新并**与静态表取并集**；上游真下线的角色会在触发时拿到 404，宿主只搁置该模型。
- 上下文按桥接预算保守声明为 32K / 输出 8K（不是上游真实上限），实际下发字符预算 28K。

## 自检

```bash
npm test                        # 38 项：目录解析、预算截断、评论关联、信箱复用、错误分层、流式保活、幂等
npm run check                   # manifest / 图标 / 契约 / 铁律 / 编码卫生 / 文档
node scripts/verify-release.mjs v1.0.0   # 发布后七项门（工作树/HEAD/Release/远端 tag/装机版本）
```

## 变更

见 [CHANGELOG.md](CHANGELOG.md)。错误码见 [ERROR-CODES.md](ERROR-CODES.md)。
