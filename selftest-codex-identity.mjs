// Isolated unit and loopback transport tests for per-key Codex identity isolation.
import assert from "node:assert/strict"
import { gzipSync } from "node:zlib"
import {
  CODEX_BODY_LIMIT,
  CODEX_PREFIX,
  UUID_V4_RE,
  buildCodexClientMetadata,
  buildCodexReasoningFallback,
  codexScopeForProvider,
  createCodexTransport,
  deriveCodexIds,
  extractCodexToken,
  extractRequestCredential,
  isMaxReasoningRefusal,
  isOurCodexClientMetadata,
  validCodexTarget,
} from "./codex-identity.mjs"

let checks = 0
function check(name, actual, expected) {
  assert.deepEqual(actual, expected, name)
  checks++
}

// 1. Deterministic derivation & scope helpers
const seed = "11111111-1111-4111-8111-111111111111"
const a1 = deriveCodexIds(seed, "key:sk-acc-1")
const a2 = deriveCodexIds(seed, "key:sk-acc-1")
const b1 = deriveCodexIds(seed, "key:sk-acc-2")
const p1 = deriveCodexIds(seed, "provider:sharedchat")
check("deriveCodexIds produces valid UUIDv4 installationId", UUID_V4_RE.test(a1.installationId), true)
check("deriveCodexIds produces valid UUIDv4 sessionId", UUID_V4_RE.test(a1.sessionId), true)
check("deriveCodexIds is deterministic for same scope", a1, a2)
check("distinct keys produce distinct installationId", a1.installationId !== b1.installationId, true)
check("distinct keys produce distinct sessionId", a1.sessionId !== b1.sessionId, true)
check("installationId and sessionId are independent", a1.installationId !== a1.sessionId, true)
check("distinct provider scope produces distinct IDs", a1.installationId !== p1.installationId, true)
check("codexScopeForProvider prefers trimmed key", codexScopeForProvider({ id: "sc", key: " sk-1 " }), "key:sk-1")
check("codexScopeForProvider falls back to provider id when keyless", codexScopeForProvider({ id: "sc", key: "  " }), "provider:sc")
check("extractRequestCredential extracts Bearer token", extractRequestCredential(new Headers({ Authorization: "Bearer  sk-one " })), "sk-one")
check("extractRequestCredential falls back to x-api-key", extractRequestCredential(new Headers({ "x-api-key": " sk-two " })), "sk-two")
check("extractRequestCredential returns empty when absent", extractRequestCredential(new Headers()), "")

// 2. Ownership checks
const metaA = buildCodexClientMetadata(a1.sessionId, a1.installationId)
const metaLegacy = buildCodexClientMetadata("22222222-2222-4222-8222-222222222222", seed)
const metaForeign = buildCodexClientMetadata(
  "33333333-3333-4333-8333-333333333333",
  "44444444-4444-4444-8444-444444444444",
)
check("isOurCodexClientMetadata matches derived installId", isOurCodexClientMetadata(metaA, { installId: a1.installationId }), true)
check("isOurCodexClientMetadata matches legacy/previous installIds via knownInstallIds", isOurCodexClientMetadata(metaLegacy, { knownInstallIds: [a1.installationId, seed] }), true)
check("isOurCodexClientMetadata rejects foreign installId", isOurCodexClientMetadata(metaForeign, { knownInstallIds: [a1.installationId, seed] }), false)
check("isOurCodexClientMetadata rejects hand-extended keys", isOurCodexClientMetadata({ ...metaA, team: "sec" }, { knownInstallIds: [a1.installationId] }), false)

// 3. Loopback transport end-to-end
let mode = "echo"
let canceled = false
let observed
let requests = []
const upstream = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const bytes = new Uint8Array(await request.arrayBuffer())
    let json = null
    try {
      json = JSON.parse(new TextDecoder().decode(bytes))
    } catch {}
    observed = {
      method: request.method,
      path: new URL(request.url).pathname,
      query: new URL(request.url).search,
      headers: request.headers,
      bytes,
      json,
    }
    requests.push(observed)
    if (mode === "gzip") return new Response(gzipSync("compressed codex reply"), { headers: { "content-encoding": "gzip" } })
    if (mode === "failure") return new Response(JSON.stringify({ error: { code: "codex_access_restricted" } }), { status: 403, headers: { "content-type": "application/json", "x-trace": "t1" } })
    if (mode === "ratelimit") return new Response("slow down", { status: 429, headers: { "retry-after": "5" } })
    if (mode === "redirect") return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:1/steal" } })
    if (mode === "reject-max-503" && (json?.reasoning?.effort === "max" || json?.reasoning_effort === "max")) {
      return new Response(
        JSON.stringify({
          error: {
            message: `${json?.model || "gpt-5.6-sol"}-max: Codex model price is temporarily unavailable.`,
            code: "codex_model_price_not_configured",
          },
        }),
        { status: 503, headers: { "content-type": "application/json", "x-error-probe": "max-503" } },
      )
    }
    if (mode === "reject-max-400" && (json?.reasoning?.effort === "max" || json?.reasoning_effort === "max")) {
      return new Response(
        JSON.stringify({
          error: {
            message: "Unsupported value: 'max' is not supported for reasoning.effort",
            param: "reasoning.effort",
            code: "unsupported_value",
          },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      )
    }
    if (mode === "always-max-503") {
      return new Response(
        JSON.stringify({
          error: {
            message: "gpt-5.6-sol-max: Codex model price is temporarily unavailable.",
            code: "codex_model_price_not_configured",
          },
        }),
        { status: 503, headers: { "content-type": "application/json", "x-retry-cap": "two" } },
      )
    }
    if (mode === "other-503") {
      return new Response(
        JSON.stringify({ error: { message: "upstream overloaded", code: "server_overloaded" } }),
        { status: 503, headers: { "content-type": "application/json", "x-error-probe": "kept-503" } },
      )
    }
    if (mode === "large-max-503") {
      return new Response(
        JSON.stringify({
          error: {
            message: "gpt-5.6-sol-max: Codex model price is temporarily unavailable.",
            code: "codex_model_price_not_configured",
            pad: "x".repeat(20000),
          },
        }),
        { status: 503, headers: { "content-type": "application/json", "x-error-probe": "large-503" } },
      )
    }
    if (mode === "stream") {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("data: first\n\n"))
          },
          cancel() {
            canceled = true
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    }
    return new Response(bytes, { headers: { "content-type": "application/json" } })
  },
})

const manager = createCodexTransport()
const token = manager.register(`http://127.0.0.1:${upstream.port}/codex`, undefined, {
  providerId: "sharedchat",
  seed,
  injectMetadata: true,
  knownInstallIds: [seed, a1.installationId],
})
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  maxRequestBodySize: CODEX_BODY_LIMIT,
  fetch: (req) => manager.handle(req),
})
const base = `http://127.0.0.1:${server.port}${CODEX_PREFIX}${token}`
const codexHeaders = (auth) => ({
  "content-type": "application/json",
  "user-agent": "codex_cli_rs/0.174.0 (Windows 10.0.19045; x86_64) WindowsTerminal",
  originator: "codex_cli_rs",
  version: "0.174.0",
  "x-codex-installation-id": seed,
  "session-id": "99999999-9999-4999-8999-999999999999",
  "thread-id": "99999999-9999-4999-8999-999999999999",
  "x-codex-window-id": "99999999-9999-4999-8999-999999999999:0",
  "x-client-request-id": "99999999-9999-4999-8999-999999999999",
  ...auth,
})

try {
  // Same route, two Bearer keys -> distinct identities in headers AND body client_metadata
  const bodyKey1 = JSON.stringify({ model: "gpt-5.6-codex", input: "hi", client_metadata: metaLegacy })
  await fetch(base + "/responses", { method: "POST", headers: codexHeaders({ authorization: "Bearer sk-acc-1" }), body: bodyKey1 })
  const h1 = {
    install: observed.headers.get("x-codex-installation-id"),
    session: observed.headers.get("session-id"),
    thread: observed.headers.get("thread-id"),
    window: observed.headers.get("x-codex-window-id"),
    reqId: observed.headers.get("x-client-request-id"),
  }
  const m1 = observed.json.client_metadata
  check("key 1 gets derived installationId in headers", h1.install, a1.installationId)
  check("key 1 gets derived sessionId/threadId/windowId in headers", [h1.session, h1.thread, h1.window], [a1.sessionId, a1.sessionId, `${a1.sessionId}:0`])
  check("key 1 x-client-request-id is valid UUIDv4", UUID_V4_RE.test(h1.reqId), true)
  check("key 1 replaces legacy extraBody.client_metadata with key-1 derived metadata", m1, buildCodexClientMetadata(a1.sessionId, a1.installationId))
  check("codex base path preserves /codex/responses", observed.path, "/codex/responses")

  // Repeat key 1 -> same install/session, rotated x-client-request-id
  await fetch(base + "/responses", { method: "POST", headers: codexHeaders({ authorization: "Bearer sk-acc-1" }), body: JSON.stringify({ model: "gpt-5.6-codex", input: "hi2" }) })
  check("key 1 repeat preserves installationId & sessionId", [observed.headers.get("x-codex-installation-id"), observed.headers.get("session-id")], [a1.installationId, a1.sessionId])
  check("key 1 repeat rotates x-client-request-id", observed.headers.get("x-client-request-id") !== h1.reqId, true)
  check("missing client_metadata gets injected on /responses", observed.json.client_metadata, buildCodexClientMetadata(a1.sessionId, a1.installationId))

  // Key 2 on same route -> completely isolated from Key 1 even if static extraBody carried Key 1 metadata
  await fetch(base + "/responses", { method: "POST", headers: codexHeaders({ authorization: "Bearer sk-acc-2" }), body: JSON.stringify({ model: "gpt-5.6-codex", input: "hi", client_metadata: metaA }) })
  const h2Install = observed.headers.get("x-codex-installation-id")
  check("key 2 gets key-2 derived installationId", h2Install, b1.installationId)
  check("key 2 installationId differs from key 1", h2Install !== h1.install, true)
  check("key 2 sessionId differs from key 1", observed.headers.get("session-id") !== h1.session, true)
  check("key 2 overwrites static key-1 extraBody.client_metadata with key-2 metadata", observed.json.client_metadata, buildCodexClientMetadata(b1.sessionId, b1.installationId))

  // x-api-key fallback
  await fetch(base + "/responses", { method: "POST", headers: codexHeaders({ "x-api-key": "sk-acc-2" }), body: JSON.stringify({ model: "gpt-5.6-codex", input: "hi" }) })
  check("x-api-key fallback derives key-2 identity", observed.headers.get("x-codex-installation-id"), b1.installationId)

  // Foreign client_metadata preserved, headers still isolated per key
  await fetch(base + "/responses", { method: "POST", headers: codexHeaders({ authorization: "Bearer sk-acc-2" }), body: JSON.stringify({ model: "gpt-5.6-codex", input: "hi", client_metadata: metaForeign }) })
  check("foreign client_metadata is preserved", observed.json.client_metadata, metaForeign)

  // Compact / models endpoints
  await fetch(base + "/responses/compact", { method: "POST", headers: codexHeaders({ authorization: "Bearer sk-acc-1" }), body: JSON.stringify({ model: "gpt-5.6-codex" }) })
  check("compact endpoint forwards to /codex/responses/compact", observed.path, "/codex/responses/compact")
  check("compact does not inject client_metadata", "client_metadata" in observed.json, false)
  check("compact still isolates installationId header", observed.headers.get("x-codex-installation-id"), a1.installationId)

  const modelsResp = await fetch(base + "/models?limit=10", { method: "GET", headers: { "user-agent": "codex_cli_rs/0.174.0 (Win)" } })
  check("models endpoint GET status", modelsResp.status, 200)
  check("models endpoint forwards path + query", [observed.method, observed.path, observed.query], ["GET", "/codex/models", "?limit=10"])

  // Path normalization matrix (including /v1 + /v1/responses avoiding /v1/v1)
  for (const [targetSuffix, reqSuffix, wantPath] of [
    ["/codex", "/responses", "/codex/responses"],
    ["/codex/responses", "/responses", "/codex/responses"],
    ["/v1", "/responses", "/v1/responses"],
    ["/v1", "/v1/responses", "/v1/responses"],
    ["/v1/responses", "/responses", "/v1/responses"],
    ["", "/v1/responses", "/v1/responses"],
  ]) {
    const t = manager.register(`http://127.0.0.1:${upstream.port}${targetSuffix}`, undefined, { providerId: "norm", seed })
    await fetch(`http://127.0.0.1:${server.port}${CODEX_PREFIX}${t}${reqSuffix}`, {
      method: "POST",
      headers: codexHeaders({ authorization: "Bearer sk-acc-1" }),
      body: JSON.stringify({ model: "gpt-5.6-codex" }),
    })
    check(`path normalize [${targetSuffix || "/"}] + [${reqSuffix}]`, observed.path, wantPath)
  }

  // injectMetadata: false skips client_metadata injection while still isolating headers
  const noMetaTok = manager.register(`http://127.0.0.1:${upstream.port}/codex`, undefined, {
    providerId: "nometa",
    seed,
    injectMetadata: false,
  })
  await fetch(`http://127.0.0.1:${server.port}${CODEX_PREFIX}${noMetaTok}/responses`, {
    method: "POST",
    headers: codexHeaders({ authorization: "Bearer sk-acc-1" }),
    body: JSON.stringify({ model: "gpt-5.6-codex" }),
  })
  check("injectMetadata=false keeps body without client_metadata", "client_metadata" in observed.json, false)
  check("injectMetadata=false still isolates installation header", observed.headers.get("x-codex-installation-id"), a1.installationId)

  // Gzip, error status/body passthrough, redirect blocking, streaming + abort
  mode = "gzip"
  const gz = await fetch(base + "/responses", { method: "POST", headers: codexHeaders({ authorization: "Bearer sk-acc-1" }), body: "{}" })
  check("gzip response decoded cleanly", await gz.text(), "compressed codex reply")
  check("gzip response strips stale content-encoding", gz.headers.get("content-encoding"), null)

  mode = "failure"
  const err403 = await fetch(base + "/responses", { method: "POST", headers: codexHeaders({ authorization: "Bearer sk-acc-1" }), body: "{}" })
  check("403 upstream status and header preserved", [err403.status, err403.headers.get("x-trace")], [403, "t1"])
  check("403 upstream body preserved", await err403.json(), { error: { code: "codex_access_restricted" } })

  mode = "ratelimit"
  const err429 = await fetch(base + "/responses", { method: "POST", headers: codexHeaders({ authorization: "Bearer sk-acc-1" }), body: "{}" })
  check("429 upstream status and retry-after preserved", [err429.status, err429.headers.get("retry-after")], [429, "5"])

  mode = "redirect"
  const redir = await fetch(base + "/responses", { method: "POST", headers: codexHeaders({ authorization: "Bearer sk-acc-1" }), body: "{}" })
  check("3xx upstream redirect rejected with 502", redir.status, 502)

  mode = "stream"
  const controller = new AbortController()
  const stream = await fetch(base + "/responses", { method: "POST", headers: codexHeaders({ authorization: "Bearer sk-acc-1" }), body: "{}", signal: controller.signal })
  const reader = stream.body.getReader()
  const first = await Promise.race([
    reader.read(),
    new Promise((_, reject) => setTimeout(() => reject(new Error("stream chunk timeout")), 2000)),
  ])
  check("SSE chunk streams immediately", new TextDecoder().decode(first.value), "data: first\n\n")
  controller.abort()
  await reader.cancel().catch(() => {})
  for (let i = 0; i < 20 && !canceled; i++) await Bun.sleep(50)
  check("client abort cancels upstream stream", canceled, true)

  // Security guards: Origin / Sec-Fetch-Site, unknown endpoint, oversized body
  mode = "echo"
  check("Origin header rejected with 403", (await fetch(base + "/responses", { method: "POST", headers: { ...codexHeaders({}), origin: "https://evil.example" }, body: "{}" })).status, 403)
  check("Sec-Fetch-Site rejected with 403", (await fetch(base + "/responses", { method: "POST", headers: { ...codexHeaders({}), "sec-fetch-site": "cross-site" }, body: "{}" })).status, 403)
  check("unknown endpoint rejected with 404", (await fetch(base + "/chat/completions", { method: "POST", headers: codexHeaders({}), body: "{}" })).status, 404)
  const oversized = await manager.handle(
    new Request(base + "/responses", {
      method: "POST",
      headers: { ...codexHeaders({}), "content-length": String(CODEX_BODY_LIMIT + 1) },
      body: "{}",
    }),
  )
  check("body exceeding 64 MiB rejected with 413", oversized.status, 413)

  // 4. Reasoning effort "max" -> "xhigh" fallback unit & transport checks
  const originalNested = { model: "gpt-5.6-sol", reasoning: { effort: "max", summary: "auto" }, input: "hi" }
  const nestedFallback = buildCodexReasoningFallback(originalNested)
  check("buildCodexReasoningFallback downgrades nested reasoning.effort to xhigh", JSON.parse(nestedFallback), {
    model: "gpt-5.6-sol",
    reasoning: { effort: "xhigh", summary: "auto" },
    input: "hi",
  })
  check("buildCodexReasoningFallback does not mutate original body", originalNested.reasoning.effort, "max")
  check("buildCodexReasoningFallback downgrades top-level reasoning_effort", JSON.parse(buildCodexReasoningFallback({ model: "gpt-5.1-codex-max", reasoning_effort: " MAX " })), {
    model: "gpt-5.1-codex-max",
    reasoning_effort: "xhigh",
  })
  check("buildCodexReasoningFallback returns null for non-max effort", buildCodexReasoningFallback({ model: "gpt-5.6-sol", reasoning: { effort: "xhigh" } }), null)
  check("buildCodexReasoningFallback returns null when reasoning missing", buildCodexReasoningFallback({ model: "gpt-5.6-sol", input: "hi" }), null)

  check("isMaxReasoningRefusal matches 503 codex_model_price_not_configured", isMaxReasoningRefusal(503, { error: { code: "codex_model_price_not_configured", message: "bad" } }), true)
  check("isMaxReasoningRefusal matches 503 -max price message", isMaxReasoningRefusal(503, { error: { message: "gpt-5.6-sol-max: Codex model price is temporarily unavailable." } }), true)
  check("isMaxReasoningRefusal matches 400/422 explicit max effort refusal", isMaxReasoningRefusal(400, { error: { param: "reasoning.effort", message: "Unsupported value: 'max'" } }), true)
  check("isMaxReasoningRefusal matches 422 explicit max effort refusal", isMaxReasoningRefusal(422, { error: { message: "reasoning_effort 'max' is not supported" } }), true)
  check("isMaxReasoningRefusal rejects generic 503", isMaxReasoningRefusal(503, { error: { code: "server_overloaded", message: "overloaded" } }), false)
  check("isMaxReasoningRefusal rejects generic 400", isMaxReasoningRefusal(400, { error: { message: "invalid json" } }), false)
  check("isMaxReasoningRefusal rejects 403 codex_access_restricted", isMaxReasoningRefusal(403, { error: { code: "codex_access_restricted", message: "gpt-5.6-sol-max: Codex model price is temporarily unavailable." } }), false)
  check("isMaxReasoningRefusal rejects 429", isMaxReasoningRefusal(429, { error: { code: "codex_model_price_not_configured" } }), false)

  // Transport: 503 codex_model_price_not_configured retries once with xhigh and fresh x-client-request-id
  mode = "reject-max-503"
  requests = []
  const max503 = await fetch(base + "/responses", {
    method: "POST",
    headers: codexHeaders({ authorization: "Bearer sk-acc-1" }),
    body: JSON.stringify({ model: "gpt-5.6-sol", reasoning: { effort: "max", summary: "auto" }, input: "hello" }),
  })
  check("503 max pricing refusal succeeds after retry", max503.status, 200)
  check("503 max pricing refusal retries exactly once", requests.length, 2)
  check("attempt 1 sent reasoning.effort=max", requests[0].json.reasoning, { effort: "max", summary: "auto" })
  check("attempt 2 downgraded reasoning.effort=xhigh and kept summary", requests[1].json.reasoning, { effort: "xhigh", summary: "auto" })
  check("attempt 2 preserved model and client_metadata", [requests[1].json.model, requests[1].json.client_metadata], ["gpt-5.6-sol", buildCodexClientMetadata(a1.sessionId, a1.installationId)])
  check("attempt 2 rotated x-client-request-id", requests[1].headers.get("x-client-request-id") !== requests[0].headers.get("x-client-request-id"), true)
  check("attempt 2 kept valid UUIDv4 x-client-request-id", UUID_V4_RE.test(requests[1].headers.get("x-client-request-id")), true)

  // Transport: 400 explicit reasoning.effort max refusal retries once
  mode = "reject-max-400"
  requests = []
  const max400 = await fetch(base + "/responses", {
    method: "POST",
    headers: codexHeaders({ authorization: "Bearer sk-acc-1" }),
    body: JSON.stringify({ model: "gpt-5.6-sol", reasoning_effort: "max", input: "hello" }),
  })
  check("400 max refusal succeeds after retry", max400.status, 200)
  check("400 max refusal retries once with reasoning_effort=xhigh", [requests.length, requests[1].json.reasoning_effort], [2, "xhigh"])

  // Transport: works when injectMetadata is false without injecting client_metadata
  mode = "reject-max-503"
  requests = []
  const noMetaMax = await fetch(`http://127.0.0.1:${server.port}${CODEX_PREFIX}${noMetaTok}/responses`, {
    method: "POST",
    headers: codexHeaders({ authorization: "Bearer sk-acc-1" }),
    body: JSON.stringify({ model: "gpt-5.6-sol", reasoning: { effort: "max" }, input: "hi" }),
  })
  check("injectMetadata=false still performs 503 max fallback", [noMetaMax.status, requests.length, "client_metadata" in requests[1].json], [200, 2, false])

  // Transport: healthy 200 never rewrites max
  mode = "echo"
  requests = []
  const okMax = await fetch(base + "/responses", {
    method: "POST",
    headers: codexHeaders({ authorization: "Bearer sk-acc-1" }),
    body: JSON.stringify({ model: "gpt-5.6-sol", reasoning: { effort: "max" }, input: "hi" }),
  })
  check("healthy 200 preserves reasoning.effort=max in 1 request", [okMax.status, requests.length, (await okMax.json()).reasoning.effort], [200, 1, "max"])

  // Transport: unrelated 503, oversized >16KiB 503, 403, double-503 cap, non-Codex UA
  mode = "other-503"
  requests = []
  const other503 = await fetch(base + "/responses", {
    method: "POST",
    headers: codexHeaders({ authorization: "Bearer sk-acc-1" }),
    body: JSON.stringify({ model: "gpt-5.6-sol", reasoning: { effort: "max" } }),
  })
  check("unrelated 503 does not retry and preserves status/header/body", [other503.status, requests.length, other503.headers.get("x-error-probe"), await other503.json()], [503, 1, "kept-503", { error: { message: "upstream overloaded", code: "server_overloaded" } }])

  mode = "large-max-503"
  requests = []
  const large503 = await fetch(base + "/responses", {
    method: "POST",
    headers: codexHeaders({ authorization: "Bearer sk-acc-1" }),
    body: JSON.stringify({ model: "gpt-5.6-sol", reasoning: { effort: "max" } }),
  })
  check("oversized >16KiB 503 does not retry and replays every byte", [large503.status, requests.length, large503.headers.get("x-error-probe"), (await large503.json()).error.pad.length], [503, 1, "large-503", 20000])

  mode = "failure"
  requests = []
  const max403 = await fetch(base + "/responses", {
    method: "POST",
    headers: codexHeaders({ authorization: "Bearer sk-acc-1" }),
    body: JSON.stringify({ model: "gpt-5.6-sol", reasoning: { effort: "max" } }),
  })
  check("403 codex_access_restricted with max does not retry", [max403.status, requests.length], [403, 1])

  mode = "always-max-503"
  requests = []
  const double503 = await fetch(base + "/responses", {
    method: "POST",
    headers: codexHeaders({ authorization: "Bearer sk-acc-1" }),
    body: JSON.stringify({ model: "gpt-5.6-sol", reasoning: { effort: "max" } }),
  })
  check("double-503 retries at most once", [double503.status, requests.length, double503.headers.get("x-retry-cap")], [503, 2, "two"])

  mode = "reject-max-503"
  requests = []
  const nonCodexMax = await fetch(base + "/responses", {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "synthetic-caller", authorization: "Bearer sk-acc-1" },
    body: JSON.stringify({ model: "gpt-5.6-sol", reasoning: { effort: "max" } }),
  })
  check("non-Codex UA does not retry on 503", [nonCodexMax.status, requests.length], [503, 1])

  // Retired route passes through unmodified during grace window
  mode = "reject-max-503"
  requests = []
  manager.retireExcept(new Set())
  const passthruBody = JSON.stringify({ model: "gpt-5.6-codex", reasoning: { effort: "max" } })
  const retiredResp = await fetch(base + "/responses", { method: "POST", headers: codexHeaders({ authorization: "Bearer sk-acc-1" }), body: passthruBody })
  check("retired route preserves caller installation header", observed.headers.get("x-codex-installation-id"), seed)
  check("retired route passes body unmodified and never retries", [retiredResp.status, requests.length, new TextDecoder().decode(observed.bytes)], [503, 1, passthruBody])

  // Dead upstream returns generic 502 without leaking upstream port
  manager.register(`http://127.0.0.1:${upstream.port}/codex`, token, { providerId: "sharedchat", seed })
  upstream.stop(true)
  const down = await fetch(base + "/responses", { method: "POST", headers: codexHeaders({ authorization: "Bearer sk-acc-1" }), body: "{}" })
  check("dead upstream returns 502", down.status, 502)
  check("502 hides upstream port", (await down.text()).includes(String(upstream.port)), false)

  // Token extraction and target validation helpers
  const sampleTok = "a".repeat(48)
  check("extractCodexToken parses bare route", extractCodexToken(`http://127.0.0.1:3426/_ua_codex/${sampleTok}`), sampleTok)
  check("extractCodexToken parses localhost /v1/responses/", extractCodexToken(`http://localhost:9999/_ua_codex/${sampleTok.toUpperCase()}/v1/responses/`), sampleTok)
  check("extractCodexToken rejects non-loopback host", extractCodexToken(`https://example.com/_ua_codex/${sampleTok}`), null)
  check("validCodexTarget rejects /_ua_claude/ cross-wire URL", validCodexTarget(`http://127.0.0.1:3426/_ua_claude/${sampleTok}`), false)

  console.log(JSON.stringify({ checks, allPassed: true, liveConfigTouched: false }))
} finally {
  server.stop(true)
  upstream.stop(true)
}
