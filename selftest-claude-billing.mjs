// Real loopback forwarding and persisted provider ownership; no live config.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "ua-billing-test-"))
const cfgPath = path.join(root, "ua-switcher.json")
const provPath = path.join(root, "providers.json")
const partnersFile = path.join(root, "partners.json")
process.env.UA_SWITCHER_CONFIG = cfgPath
process.env.UA_SWITCHER_PROVIDERS = provPath
process.env.UA_SWITCHER_PARTNERS = partnersFile
fs.writeFileSync(cfgPath, JSON.stringify({ profile: "claude-code", port: 0, autoVersions: false }))
fs.writeFileSync(path.join(root, "plugins.json"), JSON.stringify({ plugins: [] }))
fs.writeFileSync(partnersFile, JSON.stringify({
  partners: [
    {
      id: "wandapi",
      anthropic: "https://wandapi.example/anthropic",
      responses: "https://wandapi.example/v1",
      chat: "https://wandapi.example/v1/chat/completions",
    },
    {
      id: "kimi",
      regions: [
        { id: "intl", name: "国际版", anthropic: "https://api.kimi.ai/coding", website: "https://www.kimi.com" },
        { id: "cn", name: "国内版", anthropic: "https://api.kimi.com/coding", website: "https://www.kimi.com" },
      ],
    },
  ],
  seen: {
    legacyrelay: {
      id: "legacyrelay",
      anthropic: "https://legacy.example/claude",
    },
  },
}))
let last, hits = 0, status = 200, slow = false
const echo = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(req) {
  hits++
  const bytes = new Uint8Array(await req.arrayBuffer())
  last = { bytes, headers: req.headers, path: new URL(req.url).pathname, query: new URL(req.url).search }
  if (slow) return new Response(new ReadableStream({ async start(controller) {
    controller.enqueue(bytes.slice(0, 1))
    await Bun.sleep(11500)
    controller.enqueue(bytes.slice(1))
    controller.close()
  } }), { headers: { "content-type": "application/json" } })
  if (status === 302) return new Response(null, { status, headers: { location: "http://example.invalid/leak" } })
  return new Response(bytes.length ? bytes : "OK", { status, headers: { "content-type": "application/json" } })
} })
const original = `http://127.0.0.1:${echo.port}/relay`
const fixtures = [
  { id: "a", anthropic: original, baseAPI: "anthropic", proxy: "direct" },
  { id: "b", anthropic: original, responses: "https://example.invalid/v1", baseAPI: "responses", proxy: "direct" },
  { id: "excluded", anthropic: original, baseAPI: "anthropic", proxy: "direct" },
  { id: "openai", responses: "https://example.invalid/v1", baseAPI: "responses", proxy: "direct" },
  { id: "tls", anthropic: original, baseAPI: "anthropic", proxy: "direct", serverPin: "synthetic" },
  { id: "proxy", anthropic: original, baseAPI: "anthropic", proxy: "socks5://127.0.0.1:9" },
]
fs.writeFileSync(provPath, JSON.stringify({ providers: fixtures }))
const providers = () => JSON.parse(fs.readFileSync(provPath)).providers
const prevEnv = {
  UA_SWITCHER_CONFIG: process.env.UA_SWITCHER_CONFIG,
  UA_SWITCHER_PROVIDERS: process.env.UA_SWITCHER_PROVIDERS,
  UA_SWITCHER_PARTNERS: process.env.UA_SWITCHER_PARTNERS,
  UA_SWITCHER_MAGPIE_DIR: process.env.UA_SWITCHER_MAGPIE_DIR,
}
const { default: plugin, _internal } = await import("./index.mjs")
const { resetMagpieDir } = await import("./paths.mjs")
const UASwitcherPlugin = plugin.server
await UASwitcherPlugin({}, {})
let base = `http://127.0.0.1:${globalThis.__uaSwitcherServer.port}`
const state = async () => (await fetch(base + "/state")).json()
const config = async patch => {
  const r = await fetch(base + "/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) })
  assert.equal(r.status, 200, await r.clone().text())
  return r.json()
}
const set = async name => { assert.equal((await fetch(base + "/set/" + name, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 200) }
let checks = 0
function check(name, actual, expected) { assert.deepEqual(actual, expected, name); checks++ }
const system = [{ type: "text", text: "Caller system", cache_control: { type: "ephemeral" } }]
const body = { model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "abcdefghijklmnopqrstuvwxyz" }], system }
async function send(url, payload = body, extra = {}, endpoint = "/v1/messages") {
  return fetch(url + endpoint, { method: "POST", headers: { "content-type": "application/json", "user-agent": "claude-cli/2.1.322 (external, cli)", "x-api-key": "synthetic-key", ...extra }, body: typeof payload === "string" ? payload : JSON.stringify(payload) })
}
try {
  check("default off keeps original endpoints", providers()[0].anthropic, original)
  check("default off visible", (await state()).claudeBilling, false)
  await config({ claudeBilling: true, excludeProviders: ["excluded"], providerOverrides: { b: "claude-code" } })
  const ps = providers()
  assert.notEqual(ps[0].anthropic, original, "enabled billing must route final wire through loopback")
  checks++
  assert.notEqual(ps[1].anthropic, original, "mixed provider's Messages endpoint is included")
  checks++
  check("unrelated Responses endpoint preserved", ps[1].responses, fixtures[1].responses)
  for (const id of ["excluded", "openai", "tls", "proxy"]) check(id + " unchanged", ps.find(p => p.id === id).anthropic, fixtures.find(p => p.id === id).anthropic)
  const s = await state()
  check("UI identifies active providers", s.billing.providers, ["a", "b"])
  assert.ok(s.billing.unavailable.tls && s.billing.unavailable.proxy); checks++
  const route = ps[0].anthropic
  check("forwarding succeeds", (await send(route)).status, 200)
  const transformed = JSON.parse(new TextDecoder().decode(last.bytes))
  const fp = createHash("sha256").update("59cf53e54c78ehu2.1.322").digest("hex").slice(0, 3)
  check("billing version/fingerprint", transformed.system[0].text, `x-anthropic-billing-header: cc_version=2.1.322.${fp}; cc_entrypoint=cli;`)
  check("caller system/cache kept", transformed.system.slice(1), system)
  check("billing cache flag absent", transformed.system[0].cache_control, undefined)
  check("fixed path mapping", last.path, "/relay/v1/messages")
  check("credentials retained", last.headers.get("x-api-key"), "synthetic-key")
  check("no invented auxiliary class", last.headers.get("x-claude-code-request-class"), null)
  check("mixed OpenAI/Responses wire omits Anthropic beta", "anthropic-beta" in (ps[1].headers ?? {}), false)
  check("mixed OpenAI/Responses wire omits Stainless", "X-Stainless-Lang" in (ps[1].headers ?? {}), false)
  const mixedRoute = ps[1].anthropic
  check("mixed provider Anthropic forwarding succeeds", (await send(mixedRoute, body, { "anthropic-beta": "extra-beta-2026-01-01" })).status, 200)
  const mixedBeta = last.headers.get("anthropic-beta") ?? ""
  check("mixed route merges Claude Code beta first", mixedBeta.startsWith("claude-code-20250219"), true)
  check("mixed route keeps caller beta", mixedBeta.split(",").includes("extra-beta-2026-01-01"), true)
  check("mixed route supplements anthropic-version", last.headers.get("anthropic-version"), "2023-06-01")
  check("mixed route supplements dangerous-direct-browser-access", last.headers.get("anthropic-dangerous-direct-browser-access"), "true")
  check("mixed route supplements X-Stainless-Lang", last.headers.get("x-stainless-lang"), "js")
  check("mixed route supplements X-App", last.headers.get("x-app"), "cli")
  check("mixed route retains credentials", last.headers.get("x-api-key"), "synthetic-key")
  await send(mixedRoute, body, { "user-agent": "other/1" })
  check("mixed route leaves non-Claude UA without anthropic-beta", last.headers.get("anthropic-beta"), null)
  check("mixed route leaves non-Claude UA without Stainless", last.headers.get("x-stainless-lang"), null)
  await send(route, body, {}, "/v1/messages/count_tokens")
  check("count tokens unchanged", JSON.parse(new TextDecoder().decode(last.bytes)), body)
  const real = { ...body, system: [{ type: "text", text: "x-anthropic-billing-header: real;" }, ...system] }
  await send(route, real)
  check("existing genuine billing kept", JSON.parse(new TextDecoder().decode(last.bytes)), real)
  await send(route, "bad json")
  check("malformed body retained", new TextDecoder().decode(last.bytes), "bad json")
  await send(route, body, { "user-agent": "other/1" })
  check("other UA untouched", JSON.parse(new TextDecoder().decode(last.bytes)), body)
  const beforeHits = hits
  check("browser requests rejected", (await send(route, body, { origin: base })).status, 403)
  check("unknown endpoint rejected", (await send(route, body, {}, "/private")).status, 404)
  check("denied requests did not reach target", hits, beforeHits)
  status = 302
  check("redirect not followed", (await send(route)).status, 502)
  status = 200
  await config({ claudeBilling: true })
  check("reapply stable URL", providers()[0].anthropic, route)
  await UASwitcherPlugin({}, {})
  base = `http://127.0.0.1:${globalThis.__uaSwitcherServer.port}`
  check("restart restores target, does not chain loopbacks", (await send(providers()[0].anthropic)).status, 200)
  check("restart retains original upstream", last.path, "/relay/v1/messages")
  await set("off")
  check("off restores original", providers()[0].anthropic, original)
  check("independent Claude override remains active", (await state()).billing.providers, ["b"])
  await config({ providerOverrides: {}, claudeBilling: false })
  check("global off restores override too", providers()[1].anthropic, original)
  await set("claude-code")
  await config({ claudeBilling: true })
  const edited = providers()
  edited[0].anthropic = original + "/manual"
  fs.writeFileSync(provPath, JSON.stringify({ providers: edited }))
  await config({ claudeBilling: false })
  check("manual endpoint wins on disable", providers()[0].anthropic, original + "/manual")
  const invalid = await fetch(base + "/config", { method: "POST", headers: { "content-type": "application/json" }, body: '{"claudeBilling":"yes"}' })
  check("nonboolean configuration rejected", invalid.status, 400)
  await config({ claudeBilling: true })
  fs.writeFileSync(provPath, JSON.stringify({ providers: providers().filter(p => p.id !== "a") }))
  await config({ claudeBilling: true })
  check("removed provider has no stale URL ownership", Object.hasOwn(JSON.parse(fs.readFileSync(cfgPath)).appliedBilling, "a"), false)
  const settingsPath = path.join(root, "settings.json")
  fs.writeFileSync(settingsPath, JSON.stringify({ proxy: "direct" }))
  fs.writeFileSync(provPath, JSON.stringify({ providers: [...providers(), { id: "inherited", anthropic: original }] }))
  await config({ claudeBilling: true })
  check("explicit global direct supported", providers().find(p => p.id === "inherited").anthropic.includes("/_ua_claude/"), true)
  fs.writeFileSync(settingsPath, JSON.stringify({ proxy: "socks5://127.0.0.1:9" }))
  await Bun.sleep(1600)
  check("global proxy change restores unsupported endpoint", providers().find(p => p.id === "inherited").anthropic, original)
  slow = true
  const slowReply = await send(providers().find(p => p.id === "b").anthropic)
  check("stream survives a model pause longer than ten seconds", Array.isArray(JSON.parse(await slowReply.text()).system), true)
  slow = false

  // Regression tests for Issue #8: normalized loopback URLs, billingOrigins recovery,
  // orphaned loopback warnings, and stop({ restore: true }) ordering.
  await set("claude-code")
  await config({ claudeBilling: true })
  const activeRouteB = providers().find(p => p.id === "b").anthropic
  const activeTokenB = activeRouteB.split("/_ua_claude/")[1]
  // 1. Trailing slash / /v1 / localhost / different port is still recognized as ours
  const mutatedPs = providers()
  mutatedPs.find(p => p.id === "b").anthropic = `http://localhost:9999/_ua_claude/${activeTokenB}/v1/`
  fs.writeFileSync(provPath, JSON.stringify({ providers: mutatedPs }))
  await config({ claudeBilling: true })
  check("normalized loopback variant restores back to active route", providers().find(p => p.id === "b").anthropic, activeRouteB)
  check("normalized loopback variant still serves 200", (await send(activeRouteB)).status, 200)
  // And restores original target when disabled even if normalized
  const mutatedPs2 = providers()
  mutatedPs2.find(p => p.id === "b").anthropic = `${activeRouteB}/`
  fs.writeFileSync(provPath, JSON.stringify({ providers: mutatedPs2 }))
  await config({ claudeBilling: false })
  check("normalized loopback variant restores original on disable", providers().find(p => p.id === "b").anthropic, original)

  // 2. Stale Magpie write-back recovery via billingOrigins (both when disabled and when re-enabled)
  const staleWriteback1 = providers()
  staleWriteback1.find(p => p.id === "b").anthropic = activeRouteB
  fs.writeFileSync(provPath, JSON.stringify({ providers: staleWriteback1 }))
  await config({ claudeBilling: false })
  check("stale loopback write-back auto-restores original when billing off", providers().find(p => p.id === "b").anthropic, original)

  const staleWriteback2 = providers()
  staleWriteback2.find(p => p.id === "b").anthropic = `http://127.0.0.1:43210/_ua_claude/${activeTokenB}/`
  fs.writeFileSync(provPath, JSON.stringify({ providers: staleWriteback2 }))
  await config({ claudeBilling: true })
  const healedRouteB = providers().find(p => p.id === "b").anthropic
  check("stale loopback write-back heals when re-enabled", healedRouteB.includes("/_ua_claude/"), true)
  check("healed route serves 200 instead of 404", (await send(healedRouteB)).status, 200)

  // 3. Manual external URL edit still wins over both appliedBilling and billingOrigins
  const manualEdit = providers()
  manualEdit.find(p => p.id === "b").anthropic = original + "/manual2"
  fs.writeFileSync(provPath, JSON.stringify({ providers: manualEdit }))
  await config({ claudeBilling: false })
  check("manual external URL wins over billingOrigins", providers().find(p => p.id === "b").anthropic, original + "/manual2")
  // Restore original before orphaned & stop tests
  const resetPs = providers()
  resetPs.find(p => p.id === "b").anthropic = original
  fs.writeFileSync(provPath, JSON.stringify({ providers: resetPs }))
  await config({ claudeBilling: true })

  // 4. Auto-recovery from providerOrigins, partners.json, and built-in presets + orphaned fallback UI state
  const unknownRoute = `http://127.0.0.1:3426/_ua_claude/${"a".repeat(48)}`
  // 4a. Even if appliedBilling & billingOrigins are lost, providerOrigins heals provider b automatically
  const savedBeforeOrphan = JSON.parse(fs.readFileSync(cfgPath, "utf8"))
  savedBeforeOrphan.appliedBilling = {}
  savedBeforeOrphan.billingOrigins = {}
  fs.writeFileSync(cfgPath, JSON.stringify(savedBeforeOrphan))
  const healFromHistoryPs = providers()
  healFromHistoryPs.find(p => p.id === "b").anthropic = unknownRoute
  fs.writeFileSync(provPath, JSON.stringify({ providers: healFromHistoryPs }))
  await config({ claudeBilling: false })
  check("providerOrigins auto-heals stale loopback even when billingOrigins is empty", providers().find(p => p.id === "b").anthropic, original)

  // 4b. Partner preset, built-in preset, ambiguous multi-region preset, and custom sibling-suggestion orphan
  const recoveryPs = providers().filter(p => !["partner_one", "preset_ds", "kimi_ambig", "orphan_custom"].includes(p.id))
  recoveryPs.push(
    { id: "partner_one", preset: "wandapi", anthropic: unknownRoute, baseAPI: "anthropic", proxy: "direct" },
    { id: "preset_ds", preset: "deepseek", anthropic: unknownRoute, baseAPI: "anthropic", proxy: "direct" },
    { id: "kimi_ambig", preset: "kimi", anthropic: unknownRoute, baseAPI: "anthropic", proxy: "direct" },
    {
      id: "orphan_custom",
      anthropic: unknownRoute,
      responses: "https://relay.example.net/v1/responses",
      baseAPI: "anthropic",
      proxy: "direct",
    },
  )
  fs.writeFileSync(provPath, JSON.stringify({ providers: recoveryPs }))
  await config({ claudeBilling: false })
  const afterRecoveryPs = providers()
  check("partners.json auto-recovers partner preset endpoint", afterRecoveryPs.find(p => p.id === "partner_one").anthropic, "https://wandapi.example/anthropic")
  check("builtin preset auto-recovers deepseek endpoint", afterRecoveryPs.find(p => p.id === "preset_ds").anthropic, "https://api.deepseek.com/anthropic")

  const orphanState = await state()
  check("orphaned unknown loopback route surfaces warning when billing off", typeof orphanState.billing?.unavailable?.orphan_custom, "string")
  check("orphaned unknown loopback route left intact for user edit", afterRecoveryPs.find(p => p.id === "orphan_custom").anthropic, unknownRoute)
  check("brokenEndpoints exposes sibling suggestion for custom orphan", orphanState.brokenEndpoints?.orphan_custom?.[0]?.suggestions?.map(s => s.url), ["https://relay.example.net"])
  check("brokenEndpoints exposes multi-region candidates for kimi", orphanState.brokenEndpoints?.kimi_ambig?.[0]?.suggestions?.map(s => s.url), ["https://api.kimi.ai/coding", "https://api.kimi.com/coding"])

  // 4c. POST /restore-endpoint rejects loopback/invalid URLs and restores valid URLs cleanly
  const badLoopbackRestore = await fetch(base + "/restore-endpoint", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ providerId: "orphan_custom", field: "anthropic", url: unknownRoute }),
  })
  check("POST /restore-endpoint rejects loopback url with 400", badLoopbackRestore.status, 400)
  const goodRestore = await fetch(base + "/restore-endpoint", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ providerId: "orphan_custom", field: "anthropic", url: "https://relay.example.net" }),
  })
  check("POST /restore-endpoint succeeds with 200", goodRestore.status, 200)
  const goodRestoreBody = await goodRestore.json()
  check("POST /restore-endpoint clears orphan_custom brokenEndpoints", goodRestoreBody.state?.brokenEndpoints?.orphan_custom, undefined)
  check("POST /restore-endpoint writes restored url to providers.json", providers().find(p => p.id === "orphan_custom").anthropic, "https://relay.example.net")

  // Restore clean fixture list for stop test
  const cleanRecoveryPs = providers().filter(p => !["partner_one", "preset_ds", "kimi_ambig", "orphan_custom"].includes(p.id))
  fs.writeFileSync(provPath, JSON.stringify({ providers: cleanRecoveryPs }))

  // 5. stop({ restore: true }) restores providers.json before releasing port and preserves billingOrigins
  const cleanPs = providers()
  cleanPs.find(p => p.id === "b").anthropic = original
  fs.writeFileSync(provPath, JSON.stringify({ providers: cleanPs }))
  await config({ claudeBilling: true })
  const preStopRoute = providers().find(p => p.id === "b").anthropic
  const preStopToken = preStopRoute.split("/_ua_claude/")[1]
  _internal.stop({ restore: true })
  check("stop({ restore: true }) restores providers.json", providers().find(p => p.id === "b").anthropic, original)
  const savedCfgAfterStop = JSON.parse(fs.readFileSync(cfgPath, "utf8"))
  check("stop({ restore: true }) preserves billingOrigins backup", savedCfgAfterStop.billingOrigins?.[preStopToken], { providerId: "b", before: original })

  // Simulate stale Magpie write-back before fresh plugin startup
  const staleBeforeStart = providers()
  staleBeforeStart.find(p => p.id === "b").anthropic = preStopRoute
  fs.writeFileSync(provPath, JSON.stringify({ providers: staleBeforeStart }))
  await UASwitcherPlugin({}, {})
  base = `http://127.0.0.1:${globalThis.__uaSwitcherServer.port}`
  const postRestartRoute = providers().find(p => p.id === "b").anthropic
  check("fresh startup recovers stale write-back via billingOrigins", postRestartRoute.includes("/_ua_claude/"), true)
  check("recovered route after restart forwards with 200", (await send(postRestartRoute)).status, 200)
  console.log(JSON.stringify({ checks, allPassed: true, liveConfigTouched: false }))
} finally {
  echo.stop(true)
  _internal.stop({ restore: false })
  resetMagpieDir()
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  fs.rmSync(root, { recursive: true, force: true })
}
