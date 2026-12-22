# 错误码

所有错误都是真实 HTTP 状态 + `{"error":{"type":"cnb_npc_error","code":"...","message":"..."}}`，
绝不把错误吞成 200 正文。流式请求在首字节之后出错时，错误以 SSE `data:` 帧给出（再补 `[DONE]`）。

| code | HTTP | 触发条件 | 宿主行为 | 处理 |
|---|---|---|---|---|
| `sign_in_required` | 401 | 没有令牌，或没有仓库 slug | 提示登录 | `magpie plugin login cnb-npc` |
| `sign_in_expired` | 401 | CNB 对带 Bearer 的接口回终局 401 | 标记账号过期、换号 | 重新生成令牌后重登 |
| `scope_denied` | 429 | 403：令牌缺 Issue 读写 / `repo-npc-start`，或仓库只读 | 账号级短休（`retry-after: 30`），**不搁置模型** | 补权限 |
| `rate_limited` | 429 | 上游 429 | 换号/退避（`retry-after: 10`） | 降低并发 |
| `model_unavailable` | 404 | 角色不在该 NPC 的 `settings.yml` 里，或 `npcStart` 回 404 | 只搁置该模型 | 看 `/v1/models` |
| `bridge_timeout` | 504 | 单轮桥接超过 `timeoutMs`（默认 150s） | 宿主 1s 后自动重发时命中 15s 负缓存拿回同一错误，**不会**再开第二条流水线 | 稍后手动重试；若 `sn` 有值却永不回帖，确认没配 `sandbox: true` |
| `bridge_failed` | 502 | `npc/start` 返回 `success:false`（额度/权限/参数被上游拒绝），或建 Issue 未返回编号 | 立即失败，不空等；同请求短时重发命中负缓存 | 看 `message` |
| `upstream_unavailable` | 502/503 | 网络失败、DNS、连接被重置 | 可重试 | 本轮重试 |
| `upstream_error` | 502 | CNB 5xx、响应非预期 | 可重试 | 本轮重试 |
| `invalid_request` | 400 | 请求体不是 JSON、缺 `model`、`messages` 为空 | 不重试 | 修请求 |
| `unsupported_parameter` | 400 | 传了 `tools` / `functions` / `tool_choice` / `response_format` | 不重试 | 换模型或去掉参数 |
| `unsupported_content` | 400 | 多模态 part（图片/音频/文件） | 不重试 | 改用纯文本模型 |
| `not_implemented` | 501 | 请求了 `/chat/completions`、`/models` 之外的路径 | 不重试 | 换端点 |
| `client_canceled` | 499 | 调用方取消（AbortSignal） | 不计失败 | — |

补充约定：

- 429/503 恒带 `retry-after`；`scope_denied` 带 `retry-after: 30`。
- `503` 且带 `x-magpie-sign-in: kept` = 宿主重载窗口读不到登录态，**不是账号坏了**。
- 清理临时 Issue 失败只记 `warn`，不影响本轮结果。
