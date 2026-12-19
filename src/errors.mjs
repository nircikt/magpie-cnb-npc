// 错误出口：真实 HTTP 状态码 + 业务码，绝不把错误吞成 200 正文。
export const CODES = Object.freeze({
  signInRequired: "sign_in_required",
  signInExpired: "sign_in_expired",
  invalidRequest: "invalid_request",
  unsupportedContent: "unsupported_content",
  unsupportedParameter: "unsupported_parameter",
  notImplemented: "not_implemented",
  upstreamUnavailable: "upstream_unavailable",
  upstreamError: "upstream_error",
  rateLimited: "rate_limited",
  scopeDenied: "scope_denied",
  bridgeTimeout: "bridge_timeout",
  bridgeFailed: "bridge_failed",
  modelUnavailable: "model_unavailable",
  clientCanceled: "client_canceled",
})

export function jsonResponse(status, payload, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  })
}

// extra 里只有 retry_after / signIn 会落到响应头，其余字段留在 body（如 model、retries）。
export function errorResponse(status, code, message, extra = {}) {
  const headers = {}
  const ra = Number(extra?.retry_after)
  if (Number.isFinite(ra) && ra > 0) headers["retry-after"] = String(Math.ceil(ra))
  else if (status === 429 || status === 503) headers["retry-after"] = "5"
  if (extra?.signIn) headers["x-magpie-sign-in"] = String(extra.signIn)
  const body = { error: { message, type: "cnb_npc_error", code } }
  for (const [k, v] of Object.entries(extra ?? {})) {
    if (k === "retry_after" || k === "signIn") continue
    if (v !== undefined) body.error[k] = v
  }
  return jsonResponse(status, body, headers)
}

export class BridgeError extends Error {
  constructor(message, { status = 502, code = CODES.bridgeFailed, signIn, retryAfter, model } = {}) {
    super(message)
    this.name = "BridgeError"
    this.status = status
    this.code = code
    this.signIn = signIn
    this.retryAfter = retryAfter
    this.model = model
  }
}

export function isBridgeError(error) {
  return error instanceof BridgeError
}
