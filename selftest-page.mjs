// Embedded API boundaries and auxiliary-host ownership; temporary config only.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
const prevEnv = {
  UA_SWITCHER_CONFIG: process.env.UA_SWITCHER_CONFIG,
  UA_SWITCHER_PROVIDERS: process.env.UA_SWITCHER_PROVIDERS,
  UA_SWITCHER_MAGPIE_DIR: process.env.UA_SWITCHER_MAGPIE_DIR,
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ua-page-test-"))
const cfg = path.join(root, "ua-switcher.json"), prov = path.join(root, "providers.json")
process.env.UA_SWITCHER_CONFIG = cfg
process.env.UA_SWITCHER_PROVIDERS = prov
fs.writeFileSync(cfg, JSON.stringify({ port: 0, autoVersions: false }))
fs.writeFileSync(prov, '{"providers":[]}')
fs.writeFileSync(path.join(root, "plugins.json"), '{"plugins":[]}')
const { default: plugin, _internal } = await import("./index.mjs")
const { resetMagpieDir } = await import("./paths.mjs")
await plugin.server({}, {})
const base = `http://127.0.0.1:${globalThis.__uaSwitcherServer.port}`
let checks = 0
const check = (name, actual, expected) => { assert.deepEqual(actual, expected, name); checks++ }
try {
  const bootstrap = await fetch(base + "/?embedded=1", { redirect: "manual", headers: { origin: "null" } })
  check("embedded bootstrap redirects", bootstrap.status, 302)
  check("bootstrap is not CORS readable", bootstrap.headers.get("access-control-allow-origin"), null)
  const location = bootstrap.headers.get("location")
  check("embedded capability is random", /^\/_ua_ui\/[0-9a-f]{48}\/$/.test(location), true)
  const embedded = base + location
  const html = await fetch(embedded, { headers: { origin: "null" } })
  check("embedded UI accepts opaque sandbox", html.status, 200)
  check("embedded UI does not deny its frame", html.headers.get("x-frame-options"), null)
  check("embedded page never cached", html.headers.get("cache-control"), "no-store")
  const embeddedPolicy = html.headers.get("content-security-policy")
  const directives = embeddedPolicy.split(";").map(d => d.trim())
  check("embedded CSP allows only its service origin", directives.find(d => d.startsWith("connect-src ")), `connect-src 'self' ${base}`)
  const fa = directives.find(d => d.startsWith("frame-ancestors "))
  check("embedded CSP restricts frame-ancestors to Magpie origins", fa, "frame-ancestors 'self' wails://localhost http://wails.localhost http://127.0.0.1:3425 http://localhost:3425")
  const embeddedState = await fetch(embedded + "state", { headers: { origin: "null", "sec-fetch-site": "cross-site" } })
  check("opaque-origin embedded page can read state", embeddedState.status, 200)
  check("embedded state CORS stays scoped to opaque origin", embeddedState.headers.get("access-control-allow-origin"), "null")
  const preflight = await fetch(embedded + "config", { method: "OPTIONS", headers: { origin: "null", "access-control-request-method": "POST", "access-control-request-headers": "content-type" } })
  check("opaque sandbox preflight", preflight.status, 204)
  check("opaque sandbox CORS scoped", preflight.headers.get("access-control-allow-origin"), "null")
  const changed = await fetch(embedded + "config", { method: "POST", headers: { origin: "null", "content-type": "application/json" }, body: '{"claudeBilling":true,"providerOverrides":{},"excludeProviders":[]}' })
  check("embedded save works", (await changed.json()).ok, true)
  check("embedded save persists canonical config", JSON.parse(fs.readFileSync(cfg)).claudeBilling, true)
  check("embedded restore-endpoint rejects unknown provider with 404", (await fetch(embedded + "restore-endpoint", { method: "POST", headers: { origin: "null", "content-type": "application/json" }, body: '{"providerId":"missing","field":"anthropic","url":"https://api.anthropic.com"}' })).status, 404)
  check("ordinary restore-endpoint rejects opaque origin", (await fetch(base + "/restore-endpoint", { method: "POST", headers: { origin: "null", "content-type": "application/json" }, body: '{"providerId":"missing","field":"anthropic","url":"https://api.anthropic.com"}' })).status, 403)
  check("ordinary API still rejects opaque origin", (await fetch(base + "/state", { headers: { origin: "null" } })).status, 403)
  check("capability rejects external origin", (await fetch(embedded + "state", { headers: { origin: "https://example.invalid" } })).status, 403)
  check("invalid capability cannot save", (await fetch(base + "/_ua_ui/" + "0".repeat(48) + "/config", { method: "POST", headers: { origin: "null", "content-type": "application/json" }, body: '{"claudeBilling":false}' })).status, 404)
  const normal = await fetch(base)
  check("standalone still denies frames", normal.headers.get("x-frame-options"), "DENY")
  check("standalone CSP remains same-origin and denies framing", normal.headers.get("content-security-policy"), "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'")
  const persisted = fs.readFileSync(cfg, "utf8")
  // Magpie assigns non-page CLI plugin hosts an ephemeral service port.
  const auxiliary = spawnSync(process.execPath, ["--eval", `import plugin, { _internal } from ${JSON.stringify(new URL("./index.mjs", import.meta.url).href)}; await plugin.server({}, {port: 12345}); console.log(JSON.stringify({listening:!!globalThis.__uaSwitcherServer})); _internal.stop({ restore: false }); process.exit(0);`], { env: process.env, windowsHide: true, encoding: "utf8" })
  check("auxiliary host exits cleanly", auxiliary.status, 0)
  check("auxiliary host never starts canonical service", auxiliary.stdout.includes('"listening":false'), true)
  check("auxiliary host preserves config", fs.readFileSync(cfg, "utf8"), persisted)
  const managed = path.join(root, "managed")
  fs.mkdirSync(managed)
  fs.writeFileSync(path.join(managed, "ua-switcher.json"), '{"port":12346,"autoVersions":false,"log":"off"}')
  fs.writeFileSync(path.join(managed, "providers.json"), '{"providers":[]}')
  fs.writeFileSync(path.join(managed, "plugins.json"), JSON.stringify({ plugins: [{ spec: fileURLToPath(new URL("./", import.meta.url)) }] }))
  const managedHost = spawnSync(process.execPath, ["--eval", `import plugin, { _internal } from ${JSON.stringify(new URL("./index.mjs", import.meta.url).href)}; await plugin.server({}, {port:12345}); console.log(JSON.stringify({listening:!!globalThis.__uaSwitcherServer})); _internal.stop({ restore: false }); process.exit(0);`], {
    env: { ...process.env, UA_SWITCHER_CONFIG: path.join(managed, "ua-switcher.json"), UA_SWITCHER_PROVIDERS: path.join(managed, "providers.json") }, windowsHide: true, encoding: "utf8"
  })
  check("registered default port host exits cleanly", managedHost.status, 0)
  check("registered page uses manifest default instead of stale config port", JSON.parse(fs.readFileSync(path.join(managed, "ua-switcher.json"))).port, 3426)
  check("registered auxiliary host never binds default port", managedHost.stdout.includes('"listening":false'), true)
  // Item 2c: options.port configured via plugins.json (including community package name) binds that port
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") })
  const customPort = probe.port
  probe.stop(true)
  const customDir = path.join(root, "custom-port")
  fs.mkdirSync(customDir)
  fs.writeFileSync(path.join(customDir, "providers.json"), '{"providers":[]}')
  fs.writeFileSync(path.join(customDir, "plugins.json"), JSON.stringify({ plugins: [{ spec: "@magpie-community/page-ua-switcher", options: { port: customPort } }] }))
  const customHost = spawnSync(process.execPath, ["--eval", `import plugin, { _internal } from ${JSON.stringify(new URL("./index.mjs", import.meta.url).href)}; await plugin.server({}, {port: ${customPort}}); const r = await fetch("http://127.0.0.1:${customPort}/state"); console.log(JSON.stringify({ status: r.status, port: (await r.json()).port })); _internal.stop({ restore: false }); process.exit(0);`], {
    env: { ...process.env, UA_SWITCHER_CONFIG: path.join(customDir, "ua-switcher.json"), UA_SWITCHER_PROVIDERS: path.join(customDir, "providers.json") }, windowsHide: true, encoding: "utf8"
  })
  check("custom options.port host exits cleanly", customHost.status, 0)
  check("custom options.port serves /state", customHost.stdout.includes(JSON.stringify({ status: 200, port: customPort })), true)
  const manifest = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url)))
  check("Magpie page registered", manifest.magpie.page?.file, "page.html")
  check("page service matches option", manifest.magpie.page?.service, { port: 3426, option: "port" })
  console.log(JSON.stringify({ checks, allPassed: true, liveConfigTouched: false }))
} finally {
  _internal.stop({ restore: false })
  resetMagpieDir()
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  fs.rmSync(root, { recursive: true, force: true })
}
