// Per-provider and per-API-key Codex identity derivation plus optional
// loopback transport for multi-key Responses providers. Zero external deps.
import { createHmac, randomBytes, randomUUID } from "node:crypto"

export const CODEX_PREFIX = "/_ua_codex/"
export const CODEX_BODY_LIMIT = 64 * 1024 * 1024
export const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
export const CODEX_CLIENT_METADATA_KEYS = ["x-codex-installation-id", "session_id", "thread_id", "x-codex-window-id"]

const TOKEN_RE = /^[0-9a-f]{48}$/
const CODEX_UA_RE = /^codex_cli_rs\//i
const REASONING_INSPECT_LIMIT = 16384
const HOP_HEADERS = ["host", "connection", "content-length", "transfer-encoding", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "upgrade"]

export function newCodexSessionId() {
  try {
    return randomUUID()
  } catch {
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0
      return (c === "x" ? r : (r & 0x3) | 0x8).toString(16)
    })
  }
}

export function hmacUuidV4(seed, label) {
  const bytes = createHmac("sha256", String(seed)).update(String(label)).digest()
  const b = Uint8Array.from(bytes.subarray(0, 16))
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const hex = Buffer.from(b).toString("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function deriveCodexIds(seed, scope) {
  return {
    installationId: hmacUuidV4(seed, "ua-switcher/codex/installation/v1\0" + scope),
    sessionId: hmacUuidV4(seed, "ua-switcher/codex/session/v1\0" + scope),
  }
}

export function codexScopeForProvider(p) {
  if (typeof p?.key === "string" && p.key.trim()) return "key:" + p.key.trim()
  return "provider:" + String(p?.id ?? "")
}

export function extractRequestCredential(headers) {
  const auth = headers.get("authorization")
  if (typeof auth === "string" && auth.trim()) {
    const stripped = auth.replace(/^Bearer\s+/i, "").trim()
    if (stripped) return stripped
  }
  const apiKey = headers.get("x-api-key")
  if (typeof apiKey === "string" && apiKey.trim()) return apiKey.trim()
  return ""
}

export function buildCodexClientMetadata(sessionId, installId) {
  return {
    "x-codex-installation-id": installId,
    session_id: sessionId,
    thread_id: sessionId,
    "x-codex-window-id": `${sessionId}:0`,
  }
}

export function isOurCodexClientMetadata(v, { installId = null, knownInstallIds = [], sessionId = null, recordedInLedger = false } = {}) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false
  const keys = Object.keys(v)
  if (keys.length !== CODEX_CLIENT_METADATA_KEYS.length) return false
  for (const k of CODEX_CLIENT_METADATA_KEYS) {
    if (!Object.hasOwn(v, k) || typeof v[k] !== "string") return false
  }
  if (!UUID_V4_RE.test(v["x-codex-installation-id"]) || !UUID_V4_RE.test(v.session_id)) return false
  if (v.thread_id !== v.session_id || v["x-codex-window-id"] !== `${v.session_id}:0`) return false

  const candidates = new Set()
  for (const id of Array.isArray(knownInstallIds) ? knownInstallIds : []) {
    if (typeof id === "string" && id) candidates.add(id.toLowerCase())
  }
  if (typeof installId === "string" && installId) candidates.add(installId.toLowerCase())
  if (candidates.size > 0) return candidates.has(v["x-codex-installation-id"].toLowerCase())
  return Boolean(recordedInLedger && sessionId && v.session_id.toLowerCase() === sessionId.toLowerCase())
}

export function validCodexTarget(value) {
  try {
    const u = new URL(value)
    return (
      ["http:", "https:"].includes(u.protocol) &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      !u.pathname.includes(CODEX_PREFIX) &&
      !u.pathname.includes("/_ua_claude/")
    )
  } catch {
    return false
  }
}

export function extractCodexToken(value) {
  if (typeof value !== "string" || !value.trim()) return null
  try {
    const u = new URL(value.trim())
    if (!["http:", "https:"].includes(u.protocol)) return null
    const host = u.hostname.toLowerCase()
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") return null
    const m = /^\/_ua_codex\/([0-9a-f]{48})(?:\/(?:v1(?:\/responses)?|responses))?\/?$/i.exec(u.pathname)
    return m ? m[1].toLowerCase() : null
  } catch {
    return null
  }
}

function withoutHopHeaders(input) {
  const h = new Headers(input)
  for (const name of (h.get("connection") ?? "").split(",")) if (name.trim()) h.delete(name.trim())
  for (const name of HOP_HEADERS) h.delete(name)
  return h
}

function isPlainObject(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

export function buildCodexReasoningFallback(body) {
  if (!isPlainObject(body)) return null
  const hasNestedMax =
    isPlainObject(body.reasoning) &&
    typeof body.reasoning.effort === "string" &&
    body.reasoning.effort.trim().toLowerCase() === "max"
  const hasTopMax =
    typeof body.reasoning_effort === "string" &&
    body.reasoning_effort.trim().toLowerCase() === "max"
  if (!hasNestedMax && !hasTopMax) return null
  const next = { ...body }
  if (hasNestedMax) next.reasoning = { ...body.reasoning, effort: "xhigh" }
  if (hasTopMax) next.reasoning_effort = "xhigh"
  return JSON.stringify(next)
}

export function isMaxReasoningRefusal(status, parsedError) {
  if (status !== 503 && status !== 400 && status !== 422) return false
  if (!parsedError || typeof parsedError !== "object") return false
  const code = String(parsedError?.error?.code ?? parsedError?.code ?? "").trim().toLowerCase()
  const message = String(parsedError?.error?.message ?? parsedError?.message ?? "")
  const param = String(parsedError?.error?.param ?? parsedError?.param ?? "").trim().toLowerCase()
  if (code === "codex_model_price_not_configured") return true
  if (/codex\s+model\s+price\s+is\s+temporarily\s+unavailable/i.test(message)) return true
  if (status === 503 && /-max\b/i.test(message) && /price|unavailable|not[_\s-]?configured/i.test(message)) return true
  if (
    (status === 400 || status === 422) &&
    (param === "reasoning.effort" || param === "reasoning_effort" || /reasoning[._\s]?effort/i.test(message)) &&
    /\bmax\b/i.test(message) &&
    /unsupported|not\s+supported|invalid|unavailable|allowed|must\s+be|does\s+not\s+support/i.test(message)
  ) {
    return true
  }
  return false
}

async function inspectCodexReasoningRefusal(response) {
  if (!response.body) return { response, refused: false }
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  let ended = false
  while (size <= REASONING_INSPECT_LIMIT) {
    const part = await reader.read()
    if (part.done) {
      ended = true
      break
    }
    chunks.push(part.value)
    size += part.value.length
  }
  let refused = false
  if (ended && size <= REASONING_INSPECT_LIMIT) {
    try {
      const bytes = new Uint8Array(size)
      let offset = 0
      for (const chunk of chunks) {
        bytes.set(chunk, offset)
        offset += chunk.length
      }
      const parsed = JSON.parse(new TextDecoder().decode(bytes))
      refused = isMaxReasoningRefusal(response.status, parsed)
    } catch {}
  }
  if (refused) {
    await reader.cancel()
    return { response, refused: true }
  }
  const replay = new ReadableStream({
    async pull(controller) {
      if (chunks.length) {
        controller.enqueue(chunks.shift())
        return
      }
      if (ended) {
        controller.close()
        return
      }
      try {
        const part = await reader.read()
        if (part.done) controller.close()
        else controller.enqueue(part.value)
      } catch (e) {
        controller.error(e)
      }
    },
    cancel: (reason) => reader.cancel(reason),
  })
  return {
    response: new Response(replay, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }),
    refused: false,
  }
}

export function createCodexTransport() {
  const routes = new Map()
  return {
    register(target, token, opts = {}) {
      if (!validCodexTarget(target)) throw new Error("无效的 Responses 上游地址")
      if (!TOKEN_RE.test(token ?? "")) token = randomBytes(24).toString("hex")
      const upstream = new URL(target)
      upstream.pathname = upstream.pathname.replace(/\/+$/, "")
      if (upstream.pathname.endsWith("/responses")) {
        upstream.pathname = upstream.pathname.slice(0, -"/responses".length)
      }
      routes.set(token, {
        target: upstream.href,
        active: true,
        until: Infinity,
        providerId: String(opts.providerId ?? ""),
        seed: String(opts.seed ?? ""),
        injectMetadata: opts.injectMetadata !== false,
        knownInstallIds: Array.isArray(opts.knownInstallIds) ? opts.knownInstallIds.filter(Boolean) : [],
      })
      return token
    },
    retireExcept(active) {
      const now = Date.now()
      for (const [token, r] of routes) {
        if (!active.has(token) && r.active) {
          r.active = false
          r.until = now + 60000
        }
        if (r.until < now) routes.delete(token)
      }
    },
    async handle(request) {
      const u = new URL(request.url)
      if (!u.pathname.startsWith(CODEX_PREFIX)) return null
      const fail = (status, message) => Response.json({ error: { type: "api_error", message } }, { status })
      if (request.headers.has("origin") || request.headers.has("sec-fetch-site")) {
        return fail(403, "Browser requests are not accepted on this transport.")
      }
      const match = /^\/_ua_codex\/([0-9a-f]{48})(\/.*)$/.exec(u.pathname)
      const r = match && routes.get(match[1])
      if (!r || r.until < Date.now()) return fail(404, "Unknown Codex transport route. Restore the provider's original Responses URL in Magpie if this persists.")
      const rawSuffix = match[2]
      const allowed =
        (request.method === "POST" &&
          [
            "/responses",
            "/responses/compact",
            "/responses/input_tokens",
            "/v1/responses",
            "/v1/responses/compact",
            "/v1/responses/input_tokens",
          ].includes(rawSuffix)) ||
        (["GET", "HEAD"].includes(request.method) && ["/models", "/v1/models"].includes(rawSuffix))
      if (!allowed) return fail(404, "Unknown Codex transport endpoint.")
      if (Number(request.headers.get("content-length")) > CODEX_BODY_LIMIT) {
        return fail(413, "Codex transport request exceeds 64 MiB.")
      }

      const destination = new URL(r.target)
      const basePath = destination.pathname.replace(/\/+$/, "")
      const joinedSuffix = basePath.endsWith("/v1") && rawSuffix.startsWith("/v1/") ? rawSuffix.slice(3) : rawSuffix
      destination.pathname = basePath + joinedSuffix
      destination.search = u.search

      const headers = withoutHopHeaders(request.headers)
      const isCodexUa = r.active && CODEX_UA_RE.test(headers.get("user-agent") ?? "")
      let derived = null
      if (isCodexUa) {
        const cred = extractRequestCredential(headers)
        derived = deriveCodexIds(r.seed, cred ? "key:" + cred : "provider:" + r.providerId)
        headers.set("x-codex-installation-id", derived.installationId)
        headers.set("session-id", derived.sessionId)
        headers.set("thread-id", derived.sessionId)
        headers.set("x-codex-window-id", `${derived.sessionId}:0`)
        headers.set("x-client-request-id", newCodexSessionId())
      }

      let body
      let fallbackBody = null
      try {
        if (request.method === "POST") {
          const bytes = new Uint8Array(await request.arrayBuffer())
          if (bytes.length > CODEX_BODY_LIMIT) return fail(413, "Codex transport request exceeds 64 MiB.")
          body = bytes
          if (
            isCodexUa &&
            (rawSuffix === "/responses" || rawSuffix === "/v1/responses") &&
            /application\/json/i.test(headers.get("content-type") ?? "") &&
            !headers.has("content-encoding")
          ) {
            try {
              const parsed = JSON.parse(new TextDecoder().decode(bytes))
              if (isPlainObject(parsed)) {
                if (r.injectMetadata) {
                  const knownInstallIds = [...r.knownInstallIds, derived.installationId]
                  if (!("client_metadata" in parsed) || isOurCodexClientMetadata(parsed.client_metadata, { knownInstallIds })) {
                    parsed.client_metadata = buildCodexClientMetadata(derived.sessionId, derived.installationId)
                    body = JSON.stringify(parsed)
                  }
                }
                fallbackBody = buildCodexReasoningFallback(parsed)
              }
            } catch {}
          }
        }
        const send = (outgoing, attemptHeaders = headers) =>
          fetch(destination, {
            method: request.method,
            headers: attemptHeaders,
            body: outgoing,
            proxy: "",
            redirect: "manual",
            signal: request.signal,
          })
        let response = await send(body)
        if (fallbackBody && (response.status === 503 || response.status === 400 || response.status === 422)) {
          const inspected = await inspectCodexReasoningRefusal(response)
          response = inspected.response
          if (inspected.refused) {
            const retryHeaders = new Headers(headers)
            retryHeaders.set("x-client-request-id", newCodexSessionId())
            response = await send(fallbackBody, retryHeaders)
          }
        }
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel()
          return fail(502, "Codex transport does not follow upstream redirects.")
        }
        const output = withoutHopHeaders(response.headers)
        output.delete("content-encoding")
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: output,
        })
      } catch {
        return fail(502, "Codex transport upstream request failed.")
      }
    },
  }
}
