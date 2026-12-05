// ua-switcher — switch the User-Agent (and companion identity headers) magpie
// sends upstream: Codex CLI / Claude Code / pi / ZCode / custom profiles.
//
// Switching is done from a tiny local web page (default
// http://127.0.0.1:3426), by curl, or by editing ~/.config/magpie/ua-switcher.json
// — all hot, no magpie restart needed. Each switch rewrites the native
// providers' `headers` in magpie's own providers.json, which is what magpie
// sends upstream; the `chat.headers` hook covers the requests magpie's plugin
// host makes itself, and is applied last, over every other header source (SDK
// defaults, auth loader, headers passed in by the main app).
//
// A Claude Code profile also fills in the metadata.user_id a real Claude Code
// sends, since 1.8.0 as the provider's `extraBody` in providers.json: magpie
// merges it in Go as the body goes out (internal/provider/extrabody.go), so no
// request body has to cross into the plugin host for it any more.
//
// Known limits: chat.headers can add and override headers, not remove them;
// the zcode provider's Start-Plan (-Trial) models rebuild their headers
// entirely, so this plugin cannot (and should not) touch those. The user_id
// field follows the provider's wire, so it is written for Messages providers
// only, and magpie applies extraBody to API-key providers (and a ChatGPT
// sign-in), not to another agent's signed-in account.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { randomBytes } from "node:crypto"
import { gunzipSync } from "node:zlib"
import { fileURLToPath } from "node:url"
import {
  adoptLegacy,
  besideConfig,
  configPath,
  magpieDir,
  partnersPath,
  providersPath,
  useMagpieDir,
  versionsPath,
} from "./paths.mjs"
import { CLAUDE_CODE_PROFILES, formatUserId, isOurMetadata, peekBaseId, resetUserIdMemo, userId } from "./userid.mjs"
import { BILLING_BODY_LIMIT, BILLING_PREFIX, billingUnavailable, createBillingTransport, extractBillingToken, validBillingTarget } from "./claude-billing.mjs"
import {
  CODEX_BODY_LIMIT,
  CODEX_PREFIX,
  UUID_V4_RE,
  buildCodexClientMetadata,
  codexScopeForProvider,
  createCodexTransport,
  deriveCodexIds,
  extractCodexToken,
  isOurCodexClientMetadata,
  newCodexSessionId,
  validCodexTarget,
} from "./codex-identity.mjs"

let billingTransport = createBillingTransport()
let billingStatus = { providers: [], unavailable: {} }
let codexTransport = createCodexTransport()
let codexStatus = { providers: [], unavailable: {} }
let billingWatch = null

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))
const PKG_META = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "package.json"), "utf8"))
  } catch {
    return {}
  }
})()
const PKG_NAME = typeof PKG_META.name === "string" && PKG_META.name ? PKG_META.name : "magpie-ua-switcher"
const PKG_VERSION = typeof PKG_META.version === "string" && PKG_META.version ? PKG_META.version : "0.0.0"

let CONFIG_PATH = configPath()
let PROVIDERS_PATH = providersPath()
let VERSIONS_PATH = versionsPath()
let PARTNERS_PATH = partnersPath()

let cache = { stamp: "", cfg: null }
let versionsCache = { mtime: -1, data: null }
let providersUiCache = { stamp: "", list: null, error: null } // read-only once cached
let partnersCache = { stamp: "", byId: Object.create(null) }
let brokenEndpoints = Object.create(null)
let lastAppliedStamp = ""
let lastProvidersStamp = ""
let lastBillingSettingsStamp = ""
let skippedUserHeaders = Object.create(null)

function refreshPaths() {
  const nextCfg = configPath()
  const nextProv = providersPath()
  const nextVer = versionsPath()
  const nextPart = partnersPath()
  if (nextCfg !== CONFIG_PATH || nextProv !== PROVIDERS_PATH || nextVer !== VERSIONS_PATH || nextPart !== PARTNERS_PATH) {
    CONFIG_PATH = nextCfg
    PROVIDERS_PATH = nextProv
    VERSIONS_PATH = nextVer
    PARTNERS_PATH = nextPart
    cache = { stamp: "", cfg: DEFAULTS }
    versionsCache = { mtime: -1, data: null }
    providersUiCache = { stamp: "", list: null, error: null }
    partnersCache = { stamp: "", byId: Object.create(null) }
    brokenEndpoints = Object.create(null)
    resetUserIdMemo() // the identity file moved with the config folder
    lastAppliedStamp = ""
    lastProvidersStamp = ""
    lastBillingSettingsStamp = ""
    billingTransport = createBillingTransport()
    billingStatus = { providers: [], unavailable: {} }
    codexTransport = createCodexTransport()
    codexStatus = { providers: [], unavailable: {} }
    skippedUserHeaders = Object.create(null)
  }
}

const DEFAULT_PORT = 3426

// Client versions the UA strings name. Built-ins are the floor; codex /
// claude-code / pi / opencode refresh themselves from npm in the background
// (see fetchLatestVersions), and piClaude is extracted from @earendil-works/pi-ai's
// tarball; "versions" in the config pins any key by hand — a pin always beats a
// fetched value. zcode and aiSdk ship no public npm package to track, so they
// move only when bumped here or pinned.
const DEFAULT_VERSIONS = {
  codex: "0.174.0",
  "claude-code": "2.1.310",
  pi: "1.7.0", // pi's own CLI/SDK version (OpenAI / non-Anthropic UA)
  piClaude: "2.1.322", // claude-cli version pi presents on Anthropic-style APIs (from @earendil-works/pi-ai)
  opencode: "2.4.2", // OpenCode CLI release version (opencode/latest/<ver>/cli)
  zcode: "3.16.3",
  aiSdk: "3.0.81", // the ai-sdk suffix ZCode's UA carries
  antigravity: "2.26.0", // Antigravity Hub release; also probed from the local install
}

// npm packages behind the auto-updated versions. aiSdk is deliberately not
// here: what a closed client (ZCode) bundles internally is not npm's latest,
// and a version its real UA never carried is worse than a stale one.
const NPM_PACKAGES = {
  codex: "@openai/codex",
  "claude-code": "@anthropic-ai/claude-code",
  pi: "@earendil-works/pi-ai",
  opencode: "@opencode/cli",
}
const VERSION_NPM_LABELS = {
  ...NPM_PACKAGES,
  piClaude: "@earendil-works/pi-ai#anthropic-messages.js",
}
const REGISTRIES = ["https://registry.npmjs.org", "https://registry.npmmirror.com"]

// codex and pi build their UA's OS segment from the machine they run on, so
// the switcher does the same instead of naming one fixed machine. codex is
// Rust and names arches the Rust way (x64 → x86_64).
// opencode v2 identifies as `opencode/<channel>/<version>/<client>` alongside its
// session headers; persist the session id across host reloads so cache
// notification does not trigger another header rewrite.
function newOpencodeSessionId() {
  try {
    return `ses_${randomBytes(32).toString("hex")}`
  } catch {
    let s = ""
    while (s.length < 64) s += Math.floor(Math.random() * 16).toString(16)
    return `ses_${s}`
  }
}
const OPENCODE_SESSION_ID = newOpencodeSessionId()

// Official codex_cli_rs generates an ephemeral thread/session UUID on start,
// persists an installation UUID, and sends companion fingerprint headers plus
// Responses client_metadata. Strict upstream gateways (such as Sub2API or
// new.sharedchat.cc with codex_access_restricted) check these fields.
const CODEX_SESSION_ID = newCodexSessionId()
const CODEX_INSTALLATION_ID = newCodexSessionId()
const CODEX_METADATA_PROFILES = new Set(["codex"])

// Antigravity Hub build changelists, as published with each release. A version
// missing here omits cl= entirely — claiming another build's CL would be a lie
// the real manifests never tell.
const ANTIGRAVITY_CL = {
  "2.23.0": "998057262",
  "2.23.1": "998881661",
  "2.24.0": "1000335682",
}
// The Hub names its runtime platform the Go way (runtime.GOOS/GOARCH).
const ANTI_OS = { win32: "windows", darwin: "darwin", linux: "linux" }[os.platform()] ?? os.platform()
const ANTI_ARCH = { x64: "amd64", arm64: "arm64", ia32: "386" }[os.arch()] ?? os.arch()
const ANTIGRAVITY_PLATFORM = `os_type=${ANTI_OS}; arch=${ANTI_ARCH}`

const OS_TYPE = { Windows_NT: "Windows", Darwin: "macOS", Linux: "Linux" }[os.type()] ?? os.type()
const RUST_ARCH = { x64: "x86_64", arm64: "aarch64", ia32: "x86" }[process.arch] ?? process.arch
const CODEX_OS_SEG = `${OS_TYPE} ${os.release()}; ${RUST_ARCH}`
const STAINLESS_OS = { win32: "Windows", darwin: "MacOS", linux: "Linux" }[os.platform()] ?? "Linux"
const STAINLESS_ARCH = { x64: "x64", arm64: "arm64", ia32: "x86" }[os.arch()] ?? os.arch()
const TERMINAL =
  process.env.TERM_PROGRAM ||
  (process.env.WT_SESSION ? "WindowsTerminal" : os.platform() === "win32" ? "WindowsTerminal" : "xterm-256color")

// Header sets matching the real clients. Built per call from the effective
// versions, so a background version refresh changes the UA without a reload.
function builtinProfiles(V, sessionIds = {}) {
  const codexSid = sessionIds.codex ?? CODEX_SESSION_ID
  const codexInstallId = sessionIds.codexInstallation ?? CODEX_INSTALLATION_ID
  const codexWindowId = `${codexSid}:0`
  const profiles = {
    codex: {
      label: "Codex CLI",
      ua: `codex_cli_rs/${V.codex} (${CODEX_OS_SEG}) ${TERMINAL}`,
      headers: {
        any: {
          originator: "codex_cli_rs",
          version: V.codex,
          "x-codex-window-id": codexWindowId,
          "x-codex-installation-id": codexInstallId,
          "session-id": codexSid,
          "thread-id": codexSid,
          "x-client-request-id": codexSid,
        },
        openai: { "OpenAI-Beta": "responses=experimental" },
      },
    },
    "claude-code": {
      label: "Claude Code",
      ua: `claude-cli/${V["claude-code"]} (external, cli)`,
      headers: {
        any: { "X-App": "cli" },
        anthropic: {
          "anthropic-version": "2023-06-01",
          "anthropic-beta":
            "claude-code-20250219,interleaved-thinking-2025-05-14,thinking-token-count-2026-05-13,context-management-2025-06-27,prompt-caching-scope-2026-01-05,advanced-tool-use-2025-11-20",
          "anthropic-dangerous-direct-browser-access": "true",
          "X-Stainless-Lang": "js",
          "X-Stainless-Package-Version": "0.112.1",
          "X-Stainless-Os": STAINLESS_OS,
          "X-Stainless-Arch": STAINLESS_ARCH,
          "X-Stainless-Runtime": "node",
          "X-Stainless-Runtime-Version": "v22.14.0",
        },
      },
    },
    // pi presents two identities, exactly as the real client does: Claude
    // Code's on Anthropic-style APIs, its own on OpenAI responses endpoints.
    pi: {
      label: "pi（按协议自动）",
      forms: {
        anthropic: {
          ua: `claude-cli/${V.piClaude}`,
          headers: {
            any: { "x-app": "cli" },
            anthropic: {
              "anthropic-version": "2023-06-01",
              "anthropic-beta": "claude-code-20250219,oauth-2025-04-20",
              "anthropic-dangerous-direct-browser-access": "true",
            },
          },
        },
        openai: {
          ua: `pi/${V.pi} (${os.platform()}; node/v22.14.0; ${os.arch()})`,
          headers: {
            any: { originator: "pi" },
            openai: { "OpenAI-Beta": "responses=experimental" },
          },
        },
        default: {
          ua: `pi/${V.pi} (${os.platform()}; node/v22.14.0; ${os.arch()})`,
          headers: { any: { originator: "pi" } },
        },
      },
    },
    opencode: {
      label: "opencode",
      ua: `opencode/latest/${V.opencode}/cli`,
      headers: {
        // The real client only injects X-Title/HTTP-Referer/X-Source on a
        // handful of official providers; on custom baseURLs the v2 UA and
        // session headers ride along. We send all of them so relays can recognize us.
        any: (() => {
          const sid = sessionIds.opencode ?? OPENCODE_SESSION_ID
          return {
            "HTTP-Referer": "https://opencode.ai/",
            "X-Title": "opencode",
            "X-Source": "opencode",
            "x-opencode-session-id": sid,
            "x-opencode-session": sid,
            "x-opencode-client": "cli",
            "X-Session-Id": sid,
            "x-session-affinity": sid,
          }
        })(),
      },
    },
    antigravity: {
      label: "Antigravity Hub",
      ua: (() => {
        const cl = ANTIGRAVITY_CL[V.antigravity]
        return `antigravity/hub/${V.antigravity} (aidev_client; ${ANTIGRAVITY_PLATFORM}${cl ? `; cl=${cl}` : ""})`
      })(),
      // The Hub sends no companion headers — its User-Agent alone is the identity.
    },
    zcode: {
      label: "ZCode 客户端",
      ua: `ZCode/${V.zcode} ai-sdk/anthropic/${V.aiSdk}`,
      headers: {
        anthropic: {
          "HTTP-Referer": "https://zcode.z.ai",
          "X-ZCode-App-Version": V.zcode,
          "X-Title": "Z Code@cli",
          "X-Release-Channel": "production",
          "X-ZCode-Agent": "glm",
          "X-Platform": `${os.platform()}-${os.arch()}`,
          "X-Os-Category": ANTI_OS,
        },
      },
    },
  }
  return profiles
}

const DEFAULTS = {
  profile: "off",
  excludeProviders: ["zcode"],
  providerOverrides: {},
  overwriteUserHeaders: false,
  port: DEFAULT_PORT,
  log: "change",
  profiles: {},
  versions: {},
  selfcheck: false,
  applied: {},
  appliedHeaders: {},
  appliedMeta: {},
  sessionIds: {},
  claudeBilling: false,
  appliedBilling: {},
  billingOrigins: {},
  codexIdentity: false,
  appliedCodex: {},
  codexOrigins: {},
  providerOrigins: {},
  autoVersions: true,
  updateEveryHours: 24,
  registry: null, // extra npm registry tried first, e.g. https://registry.npmmirror.com
}

// ---- config -----------------------------------------------------------------

let reqNonce = 0

function safeWriteJsonSync(targetPath, dataObj, defaultMode = 0o600) {
  let target = targetPath
  try {
    target = fs.realpathSync(targetPath)
  } catch {}
  let mode = defaultMode
  try {
    const st = fs.statSync(target)
    if (st.mode & 0o777) mode = st.mode & 0o777
  } catch {}

  fs.mkdirSync(path.dirname(target), { recursive: true })
  const tmp = `${target}.${process.pid}.${++reqNonce}.tmp`
  const content = JSON.stringify(dataObj, null, 2) + "\n"
  try {
    fs.writeFileSync(tmp, content, { encoding: "utf8", mode })
    try {
      fs.chmodSync(tmp, mode)
    } catch {}
    for (let i = 0; i < 3; i++) {
      try {
        fs.renameSync(tmp, target)
        return
      } catch (e) {
        if (i === 2 || (e?.code !== "EPERM" && e?.code !== "EACCES" && e?.code !== "EBUSY")) {
          try {
            fs.copyFileSync(tmp, target)
            try { fs.chmodSync(target, mode) } catch {}
            return
          } catch {}
          throw e
        }
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
    } catch {}
  }
}

const MAX_ORIGINS = 64
const ORIGIN_TOKEN_RE = /^[0-9a-f]{48}$/i

function cleanOrigins(raw, validator) {
  const out = Object.create(null)
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out
  const entries = []
  for (const [token, entry] of Object.entries(raw)) {
    if (!ORIGIN_TOKEN_RE.test(token)) continue
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
    if (typeof entry.providerId !== "string" || !entry.providerId) continue
    if (typeof entry.before !== "string" || !validator(entry.before)) continue
    entries.push([token.toLowerCase(), { providerId: entry.providerId, before: entry.before }])
  }
  const kept = entries.length > MAX_ORIGINS ? entries.slice(-MAX_ORIGINS) : entries
  for (const [k, v] of kept) out[k] = v
  return out
}

function recordOrigin(map, token, providerId, before, validator) {
  if (typeof token !== "string" || !ORIGIN_TOKEN_RE.test(token) || !providerId || typeof before !== "string" || !validator(before)) return
  const key = token.toLowerCase()
  delete map[key]
  map[key] = { providerId, before }
  const keys = Object.keys(map)
  while (keys.length > MAX_ORIGINS) {
    delete map[keys.shift()]
  }
}

const MAX_PROVIDER_ORIGINS = 128

function cleanProviderOrigins(raw) {
  const out = Object.create(null)
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out
  const entries = []
  for (const [id, entry] of Object.entries(raw)) {
    if (!id || !entry || typeof entry !== "object" || Array.isArray(entry)) continue
    const clean = {}
    if (typeof entry.anthropic === "string" && validBillingTarget(entry.anthropic)) clean.anthropic = entry.anthropic
    if (typeof entry.responses === "string" && validCodexTarget(entry.responses)) clean.responses = entry.responses
    if (Object.keys(clean).length) entries.push([id, clean])
  }
  const kept = entries.length > MAX_PROVIDER_ORIGINS ? entries.slice(-MAX_PROVIDER_ORIGINS) : entries
  for (const [k, v] of kept) out[k] = v
  return out
}

function recordProviderOrigin(map, providerId, field, url, validator) {
  if (!providerId || (field !== "anthropic" && field !== "responses")) return
  if (typeof url !== "string" || !validator(url)) return
  const prev = Object.hasOwn(map, providerId) && map[providerId] && typeof map[providerId] === "object" ? map[providerId] : {}
  const next = { ...prev, [field]: url }
  delete map[providerId]
  map[providerId] = next
  const keys = Object.keys(map)
  while (keys.length > MAX_PROVIDER_ORIGINS) {
    delete map[keys.shift()]
  }
}

const BUILTIN_PRESET_DEFAULTS = {
  anthropic: { anthropic: "https://api.anthropic.com" },
  openai: { responses: "https://api.openai.com/v1" },
  deepseek: { anthropic: "https://api.deepseek.com/anthropic" },
  "kimi-code": { anthropic: "https://api.kimi.ai/coding" },
  "kimi-code-cn": { anthropic: "https://api.kimi.com/coding" },
  moonshot: { anthropic: "https://api.moonshot.ai/anthropic" },
  "moonshot-cn": { anthropic: "https://api.moonshot.cn/anthropic" },
}

function loadPartners() {
  refreshPaths()
  const stamp = fileStamp(PARTNERS_PATH)
  if (!stamp) {
    partnersCache = { stamp: "", byId: Object.create(null) }
    return partnersCache.byId
  }
  if (stamp === partnersCache.stamp) return partnersCache.byId
  const byId = Object.create(null)
  try {
    const doc = JSON.parse(fs.readFileSync(PARTNERS_PATH, "utf8"))
    if (doc?.seen && typeof doc.seen === "object" && !Array.isArray(doc.seen)) {
      for (const [id, entry] of Object.entries(doc.seen)) {
        if (id && entry && typeof entry === "object" && !Array.isArray(entry)) byId[id] = entry
      }
    }
    if (Array.isArray(doc?.partners)) {
      for (const entry of doc.partners) {
        if (entry && typeof entry === "object" && typeof entry.id === "string" && entry.id) {
          byId[entry.id] = Object.hasOwn(byId, entry.id) ? { ...byId[entry.id], ...entry } : entry
        }
      }
    }
  } catch {}
  partnersCache = { stamp, byId }
  return byId
}

function isNonLoopbackEndpoint(u) {
  return typeof u === "string" && u.trim() !== "" && extractBillingToken(u) === null && extractCodexToken(u) === null
}

function resolvePresetDefault(p, field, validator) {
  const empty = { url: null, source: null, label: null, candidates: [] }
  if (!p || typeof p.preset !== "string") return empty
  const presetId = p.preset.trim()
  if (!presetId) return empty

  const partner = loadPartners()[presetId]
  if (partner && typeof partner === "object") {
    if (Array.isArray(partner.regions) && partner.regions.length > 0) {
      const regions = partner.regions.filter((r) => r && typeof r === "object")
      const matchers = [
        () => (typeof p.region === "string" && p.region ? regions.filter((r) => r.id === p.region) : []),
        () => (typeof p.catalog === "string" && p.catalog ? regions.filter((r) => r.catalog === p.catalog) : []),
        () => (typeof p.website === "string" && p.website ? regions.filter((r) => r.website === p.website) : []),
        () => (typeof p.siteHost === "string" && p.siteHost ? regions.filter((r) => r.siteHost === p.siteHost) : []),
        () =>
          isNonLoopbackEndpoint(p.chat)
            ? regions.filter((r) => typeof r.chat === "string" && r.chat.trim() === p.chat.trim())
            : [],
        () =>
          field !== "responses" && isNonLoopbackEndpoint(p.responses)
            ? regions.filter((r) => typeof r.responses === "string" && r.responses.trim() === p.responses.trim())
            : [],
        () =>
          field !== "anthropic" && isNonLoopbackEndpoint(p.anthropic)
            ? regions.filter((r) => typeof r.anthropic === "string" && r.anthropic.trim() === p.anthropic.trim())
            : [],
      ]
      for (const matchFn of matchers) {
        const hits = matchFn()
        if (hits.length === 1 && typeof hits[0][field] === "string" && validator(hits[0][field])) {
          return { url: hits[0][field], source: "partner", label: "Magpie 合作站点默认", candidates: [] }
        }
      }
      const seenUrls = new Set()
      const candidates = []
      for (const r of regions) {
        const u = typeof r[field] === "string" ? r[field].trim() : ""
        if (!u || !validator(u) || seenUrls.has(u)) continue
        seenUrls.add(u)
        const regionName = typeof r.name === "string" && r.name.trim() ? r.name.trim() : typeof r.id === "string" ? r.id : ""
        candidates.push({
          url: u,
          source: "partner",
          label: regionName ? `Magpie 合作站点默认 (${regionName})` : "Magpie 合作站点默认",
        })
      }
      if (candidates.length === 1) {
        return { url: candidates[0].url, source: "partner", label: "Magpie 合作站点默认", candidates: [] }
      }
      if (candidates.length > 1) {
        return { url: null, source: null, label: null, candidates }
      }
    } else if (typeof partner[field] === "string" && validator(partner[field])) {
      return { url: partner[field], source: "partner", label: "Magpie 合作站点默认", candidates: [] }
    }
  }

  const builtinUrl = BUILTIN_PRESET_DEFAULTS[presetId]?.[field]
  if (typeof builtinUrl === "string" && validator(builtinUrl)) {
    return { url: builtinUrl, source: "preset", label: "Magpie 内置站点默认", candidates: [] }
  }
  return empty
}

function deriveSiblingSuggestions(p, field) {
  const out = []
  const seen = new Set()
  if (!p || typeof p !== "object") return out
  const add = (cand, label) => {
    if (typeof cand !== "string" || !cand || seen.has(cand)) return
    seen.add(cand)
    out.push({ url: cand, source: "sibling", label })
  }
  if (field === "anthropic") {
    for (const raw of [p.responses, p.chat]) {
      if (!isNonLoopbackEndpoint(raw)) continue
      try {
        const u = new URL(raw.trim())
        let cleanPath = u.pathname.replace(/(?:\/v1\/responses|\/v1\/chat\/completions|\/responses|\/chat\/completions|\/v1)\/?$/i, "")
        cleanPath = cleanPath.replace(/\/+$/, "")
        const cand = `${u.origin}${cleanPath}${u.search}`
        if (validBillingTarget(cand)) add(cand, "同站点 responses/chat 推测")
      } catch {}
    }
  } else if (field === "responses") {
    for (const raw of [p.chat, p.anthropic]) {
      if (!isNonLoopbackEndpoint(raw)) continue
      try {
        const u = new URL(raw.trim())
        let cleanPath = u.pathname.replace(/(?:\/chat\/completions|\/messages)\/?$/i, "").replace(/\/+$/, "")
        if (!/\/v1$/i.test(cleanPath)) cleanPath += "/v1"
        const cand = `${u.origin}${cleanPath}${u.search}`
        if (validCodexTarget(cand)) add(cand, "同站点 chat/anthropic 推测")
      } catch {}
    }
  }
  return out
}

function mergeSuggestions(...lists) {
  const out = []
  const seen = new Set()
  for (const list of lists) {
    for (const item of list || []) {
      if (!item || typeof item.url !== "string" || !item.url || seen.has(item.url)) continue
      seen.add(item.url)
      out.push(item)
    }
  }
  return out
}

function fileStamp(p) {
  try {
    const st = fs.statSync(p)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return ""
  }
}

function normalize(raw) {
  const c = { ...DEFAULTS, ...(raw && typeof raw === "object" ? raw : {}) }
  c.excludeProviders = Array.isArray(c.excludeProviders) ? c.excludeProviders.map(String) : [...DEFAULTS.excludeProviders]
  c.providerOverrides = c.providerOverrides && typeof c.providerOverrides === "object" && !Array.isArray(c.providerOverrides) ? c.providerOverrides : {}
  c.overwriteUserHeaders = c.overwriteUserHeaders === true
  c.profiles = c.profiles && typeof c.profiles === "object" && !Array.isArray(c.profiles) ? c.profiles : {}
  c.port = Number.isInteger(c.port) && c.port >= 0 && c.port <= 65535 ? c.port : DEFAULT_PORT
  c.log = ["always", "change", "off"].includes(c.log) ? c.log : "change"
  c.profile = typeof c.profile === "string" ? c.profile : "off"
  c.selfcheck = c.selfcheck === true
  c.applied = c.applied && typeof c.applied === "object" && !Array.isArray(c.applied) ? c.applied : {}
  c.appliedHeaders = c.appliedHeaders && typeof c.appliedHeaders === "object" && !Array.isArray(c.appliedHeaders) ? c.appliedHeaders : {}
  c.appliedMeta =
    c.appliedMeta && typeof c.appliedMeta === "object" && !Array.isArray(c.appliedMeta) ? c.appliedMeta : {}
  const sessionIds = c.sessionIds ?? {}
  c.sessionIds = {}
  if (typeof sessionIds.codex === "string" && UUID_V4_RE.test(sessionIds.codex)) c.sessionIds.codex = sessionIds.codex
  if (typeof sessionIds.codexInstallation === "string" && UUID_V4_RE.test(sessionIds.codexInstallation)) c.sessionIds.codexInstallation = sessionIds.codexInstallation
  if (typeof sessionIds.opencode === "string" && /^ses_[0-9a-f]{64}$/.test(sessionIds.opencode)) c.sessionIds.opencode = sessionIds.opencode
  c.versions =
    c.versions && typeof c.versions === "object" && !Array.isArray(c.versions)
      ? Object.fromEntries(Object.entries(c.versions).filter(([, v]) => typeof v === "string"))
      : {}
  c.autoVersions = c.autoVersions !== false
  const hours = Number(c.updateEveryHours)
  c.updateEveryHours = Number.isFinite(hours) && hours > 0 ? hours : 24
  c.registry = typeof c.registry === "string" && /^https?:\/\//.test(c.registry) ? c.registry : null
  // metadata.user_id for Claude Code profiles: written as the provider's
  // extraBody by providersApply, and merged upstream by magpie itself
  c.injectMetadata = c.injectMetadata !== false
  c.claudeBilling = c.claudeBilling === true
  c.appliedBilling = c.appliedBilling && typeof c.appliedBilling === "object" && !Array.isArray(c.appliedBilling) ? c.appliedBilling : {}
  c.billingOrigins = cleanOrigins(c.billingOrigins, validBillingTarget)
  c.codexIdentity = c.codexIdentity === true
  c.appliedCodex = c.appliedCodex && typeof c.appliedCodex === "object" && !Array.isArray(c.appliedCodex) ? c.appliedCodex : {}
  c.codexOrigins = cleanOrigins(c.codexOrigins, validCodexTarget)
  c.providerOrigins = cleanProviderOrigins(c.providerOrigins)
  return c
}

function loadCfg() {
  refreshPaths()
  let st
  try {
    st = fs.statSync(CONFIG_PATH)
  } catch {
    cache = { stamp: "", cfg: DEFAULTS }
    return cache.cfg
  }
  const stamp = `${st.mtimeMs}:${st.size}`
  if (stamp === cache.stamp) return cache.cfg
  try {
    cache = { stamp, cfg: normalize(JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"))) }
  } catch (e) {
    // a broken file must not send garbage headers: act as off until fixed
    cache = { stamp, cfg: normalize({ profile: "off" }) }
    note(`config unreadable (${e?.message ?? e}); acting as off`, "error")
  }
  return cache.cfg
}

function saveCfg(patch) {
  const next = normalize({ ...loadCfg(), ...patch })
  safeWriteJsonSync(CONFIG_PATH, next)
  cache = { stamp: fileStamp(CONFIG_PATH), cfg: next }
  return next
}

// ---- versions -------------------------------------------------------------------

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,24})?$/

function loadFetchedVersions() {
  refreshPaths()
  try {
    const st = fs.statSync(VERSIONS_PATH)
    if (st.mtimeMs === versionsCache.mtime) return versionsCache.data
    const d = JSON.parse(fs.readFileSync(VERSIONS_PATH, "utf8"))
    const out = { fetched: Number(d.fetched) || 0, versions: {} }
    for (const [k, v] of Object.entries(d.versions ?? {}))
      if (typeof v === "string" && VERSION_RE.test(v)) out.versions[k] = v
    versionsCache = { mtime: st.mtimeMs, data: out }
    return out
  } catch {
    return { fetched: 0, versions: {} }
  }
}

function saveFetchedVersions(versions) {
  refreshPaths()
  const data = { fetched: Date.now(), versions }
  try {
    safeWriteJsonSync(VERSIONS_PATH, data)
    versionsCache = { mtime: fs.statSync(VERSIONS_PATH).mtimeMs, data }
  } catch (e) {
    note(`cannot write ${path.basename(VERSIONS_PATH)}: ${e?.message ?? e}`, "error")
  }
  return data
}

// precedence: a hand pin in the config > the local Antigravity install (only for
// the antigravity key) > the last value fetched from npm > built-in
function versionsOf(cfg) {
  const out = { ...DEFAULT_VERSIONS }
  const fetched = loadFetchedVersions().versions
  const detected = { antigravity: detectAntigravityVersion() }
  for (const k of Object.keys(DEFAULT_VERSIONS)) {
    if (typeof cfg?.versions?.[k] === "string" && VERSION_RE.test(cfg.versions[k])) out[k] = cfg.versions[k]
    else if (typeof detected[k] === "string") out[k] = detected[k]
    else if (typeof fetched[k] === "string") out[k] = fetched[k]
  }
  return out
}

// ---- local Antigravity install ------------------------------------------------

// Antigravity's Hub release lives in the app.asar root package.json
// ("version", e.g. 2.26.0 — the same value the running language server gets as
// --override_ide_version). Reading it keeps the profile's UA in step with a
// client upgrade without any network call. Any failure means "unknown" and the
// built-in / pinned version wins.
function readAsarPackageVersion(asarPath) {
  let fd
  try {
    fd = fs.openSync(asarPath, "r")
    const hdr = Buffer.alloc(16)
    if (fs.readSync(fd, hdr, 0, 16, 0) !== 16) return null
    const headerSize = hdr.readUInt32LE(4)
    let jsonLen = hdr.readUInt32LE(12)
    let jsonOff = 16
    const sane = (n) => n > 1 && n < 64 * 1024 * 1024
    if (!sane(headerSize)) return null
    if (!sane(jsonLen)) {
      // older asar layout: length sits at offset 8, JSON starts at 12
      jsonLen = hdr.readUInt32LE(8)
      jsonOff = 12
      if (!sane(jsonLen)) return null
    }
    const raw = Buffer.alloc(jsonLen)
    if (fs.readSync(fd, raw, 0, jsonLen, jsonOff) !== jsonLen) return null
    const header = JSON.parse(raw.toString("utf8"))
    const entry = header?.files?.["package.json"]
    const entrySize = Number(entry?.size)
    const entryOffset = Number(entry?.offset)
    if (
      !entry ||
      typeof entry.offset !== "string" ||
      !Number.isFinite(entrySize) ||
      entrySize <= 0 ||
      entrySize > 1024 * 1024 ||
      !Number.isFinite(entryOffset) ||
      entryOffset < 0
    )
      return null
    let base = 8 + headerSize
    if (base % 4) base += 4 - (base % 4)
    const data = Buffer.alloc(entrySize)
    fs.readSync(fd, data, 0, data.length, base + entryOffset)
    const pkg = JSON.parse(data.toString("utf8"))
    if (typeof pkg?.version === "string" && VERSION_RE.test(pkg.version)) return pkg.version
    return null
  } catch {
    return null
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd) } catch {}
  }
}

const ANTIGRAVITY_ASARS = [
  path.join(process.env.LOCALAPPDATA ?? "", "Programs", "Antigravity", "resources", "app.asar"),
  "/Applications/Antigravity.app/Contents/Resources/app.asar",
  "/usr/share/antigravity/resources/app.asar",
  "/opt/antigravity/resources/app.asar",
  path.join(os.homedir(), ".local", "share", "antigravity", "resources", "app.asar"),
]
let detectedCache = { path: null, mtime: -1, version: null }

function detectAntigravityVersion() {
  for (const p of ANTIGRAVITY_ASARS) {
    if (!p) continue
    try {
      const st = fs.statSync(p)
      if (detectedCache.path === p && detectedCache.mtime === st.mtimeMs) return detectedCache.version
      const v = readAsarPackageVersion(p)
      detectedCache = { path: p, mtime: st.mtimeMs, version: v }
      if (v) return v
    } catch {}
  }
  return null
}

// ---- auto-update from npm -------------------------------------------------------

const MAX_PI_TARBALL_GZ = 10 * 1024 * 1024
const MAX_PI_TARBALL_TAR = 32 * 1024 * 1024

// Extract Pi's Anthropic Stealth `claudeCodeVersion` from @earendil-works/pi-ai's
// npm tarball (`package/dist/api/anthropic-messages.js`) with bounded memory.
function extractPiClaudeVersionFromTarball(gzBuffer) {
  try {
    if (!(gzBuffer instanceof Uint8Array) || gzBuffer.length === 0 || gzBuffer.length > MAX_PI_TARBALL_GZ) return null
    let tar
    try {
      tar = gunzipSync(gzBuffer, { maxOutputLength: MAX_PI_TARBALL_TAR })
    } catch (e) {
      if (e?.code === "ERR_BUFFER_TOO_LARGE" || /maxOutputLength/i.test(String(e?.message ?? ""))) return null
      tar = gunzipSync(gzBuffer)
    }
    if (!tar || tar.length > MAX_PI_TARBALL_TAR) return null
    let off = 0
    while (off + 512 <= tar.length) {
      const rawName = tar.subarray(off, off + 100).toString("utf8").replace(/\0.*$/, "")
      if (!rawName) break
      const prefix = tar.subarray(off + 345, off + 500).toString("utf8").replace(/\0.*$/, "")
      const entryName = prefix ? `${prefix}/${rawName}` : rawName
      const sizeText = tar.subarray(off + 124, off + 136).toString("utf8").replace(/\0.*$/, "").trim()
      const size = sizeText ? parseInt(sizeText, 8) : 0
      if (!Number.isFinite(size) || size < 0) break
      off += 512
      if (off + size > tar.length) break
      if (entryName === "package/dist/api/anthropic-messages.js" || entryName.endsWith("/dist/api/anthropic-messages.js")) {
        const txt = tar.subarray(off, off + size).toString("utf8")
        const m = /\bclaudeCodeVersion\s*=\s*["'](\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,24})?)["']/.exec(txt)
        return m && VERSION_RE.test(m[1]) ? m[1] : null
      }
      off += Math.ceil(size / 512) * 512
    }
    return null
  } catch {
    return null
  }
}

async function fetchLatestVersions(force = false) {
  const cfg = loadCfg()
  if (!cfg.autoVersions && !force) return { ok: false, reason: "disabled" }
  const cache = loadFetchedVersions()
  const everyMs = cfg.updateEveryHours * 3600_000
  const missingAutoKey =
    Object.keys(NPM_PACKAGES).some((k) => !cache.versions[k]) || !cache.versions.piClaude
  if (!force && !missingAutoKey && Date.now() - cache.fetched < everyMs) return { ok: true, cached: true }

  const registries = cfg.registry ? [cfg.registry, ...REGISTRIES] : REGISTRIES
  const got = {}
  for (const [key, pkg] of Object.entries(NPM_PACKAGES)) {
    for (const reg of registries) {
      try {
        const r = await fetch(`${reg}/${pkg}/latest`, { signal: AbortSignal.timeout(8000) })
        if (!r.ok) continue
        const j = await r.json()
        const v = typeof j?.version === "string" ? j.version.trim() : ""
        if (VERSION_RE.test(v)) {
          got[key] = v
          if (key === "pi" && (force || cache.versions.pi !== v || !VERSION_RE.test(cache.versions.piClaude))) {
            const tarballUrl = typeof j?.dist?.tarball === "string" ? j.dist.tarball.trim() : ""
            if (/^https?:\/\//.test(tarballUrl)) {
              try {
                const tb = await fetch(tarballUrl, { signal: AbortSignal.timeout(12000) })
                const cl = Number(tb.headers.get("content-length") || 0)
                if (tb.ok && (!Number.isFinite(cl) || cl <= MAX_PI_TARBALL_GZ)) {
                  const extracted = extractPiClaudeVersionFromTarball(Buffer.from(await tb.arrayBuffer()))
                  if (extracted) got.piClaude = extracted
                }
              } catch {}
            }
          }
          break
        }
      } catch {}
    }
  }

  const merged = { ...cache.versions, ...got }
  saveFetchedVersions(merged)
  const changed = Object.keys(merged).filter((k) => merged[k] !== cache.versions[k])
  if (changed.length) {
    note(`updated client versions from npm: ${changed.map((k) => `${k}=${merged[k]}`).join(", ")}`)
    try {
      providersApply(loadCfg())
    } catch {}
  }
  return { ok: true, fetched: got, changed }
}

function versionState(cfg) {
  const inUse = versionsOf(cfg)
  const fetched = loadFetchedVersions()
  const pins = cfg.versions ?? {}
  const detected = { antigravity: detectAntigravityVersion() }
  const values = {}
  for (const k of Object.keys(DEFAULT_VERSIONS)) {
    let source = "builtin"
    if (typeof pins[k] === "string" && pins[k]) source = "pinned"
    else if (typeof detected[k] === "string" && detected[k]) source = "detected"
    else if (typeof fetched.versions[k] === "string" && fetched.versions[k]) source = "fetched"
    values[k] = {
      inUse: inUse[k],
      source,
      npm: VERSION_NPM_LABELS[k] ?? null,
      default: DEFAULT_VERSIONS[k],
    }
  }
  return {
    autoVersions: cfg.autoVersions,
    updateEveryHours: cfg.updateEveryHours,
    fetchedAt: fetched.fetched,
    values,
  }
}

// ---- profile resolution ---------------------------------------------------------

function effectiveProfiles(cfg) {
  const out = Object.assign(Object.create(null), builtinProfiles(versionsOf(cfg), cfg.sessionIds))
  for (const [id, p] of Object.entries(cfg.profiles ?? {})) {
    if (!p || typeof p !== "object") continue
    const ok = typeof p.ua === "string" || (p.forms && typeof p.forms === "object")
    if (ok) out[id] = p
  }
  return out
}

function wantedProfile(cfg, providerID) {
  return Object.hasOwn(cfg.providerOverrides, providerID) ? cfg.providerOverrides[providerID] : cfg.profile
}

function putHeader(headers, name, value) {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name.toLowerCase()) delete headers[key]
  }
  headers[name] = value
}

function formHeaders(h, protocol) {
  if (!h || typeof h !== "object") return {}
  const any = h.any && typeof h.any === "object" ? h.any : {}
  const specific =
    protocol === "anthropic"
      ? h.anthropic && typeof h.anthropic === "object"
        ? h.anthropic
        : {}
      : protocol === "openai"
        ? h.openai && typeof h.openai === "object"
          ? h.openai
          : {}
        : {}
  return { ...any, ...specific }
}

function resolveForm(p, protocol) {
  if (!p) return null
  if (p.forms && typeof p.forms === "object") {
    const f = p.forms[protocol] ?? p.forms.default
    if (!f || typeof f !== "object" || typeof f.ua !== "string") return null
    return { ua: f.ua, headers: formHeaders(f.headers, protocol) }
  }
  if (typeof p.ua !== "string") return null
  return { ua: p.ua, headers: formHeaders(p.headers, protocol) }
}

function protocolOf(msg) {
  const npm = String(msg?.model?.api?.npm ?? msg?.provider?.info?.npm ?? "")
  if (npm.includes("anthropic")) return "anthropic"
  if (npm.includes("openai")) return "openai"
  return "other"
}

// providers.json's wire field: "anthropic" for Messages API, "openai" for
// responses API endpoints. This picks the right headers group so anthropic
// headers never leak to OpenAI upstreams and vice versa, even when the same
// headers the user set themselves survive an "off".
//
// One fix, nothing else: what the user declared as the provider's base API
// wins over which endpoint fields happen to be filled in, because magpie's
// editor saves `chat` / `responses` / `anthropic` / `gemini` beside `baseAPI`
// (internal/gui/providers.go:80, :91) and a Messages relay can carry a
// responses URL. Everything else keeps v1.7.0's order exactly: this function
// decides header groups for every profile, so a wider reordering would be a
// silent behavior change for people who never asked for one. `messagesWire`
// below is where the wider Messages question lives.
function wireOf(p) {
  if (!p || typeof p !== "object") return "other"
  if (p.baseAPI === "anthropic") return "anthropic"
  if (p.baseAPI === "responses" || (typeof p.responses === "string" && p.responses.trim() !== "")) return "openai"
  if (/anthropic/i.test(String(p.baseURL ?? ""))) return "anthropic"
  return "other"
}

function messagesWire(p) {
  if (!p || typeof p !== "object") return false
  if (p.baseAPI === "gemini") return false
  if (wireOf(p) === "anthropic") return true
  return typeof p.anthropic === "string" && p.anthropic.trim() !== ""
}

function responsesWire(p) {
  if (!p || typeof p !== "object") return false
  if (p.baseAPI === "gemini") return false
  return p.baseAPI === "responses" || (typeof p.responses === "string" && p.responses.trim() !== "")
}

const MIN_EXTRABODY_PATCH = 1191

function warnLegacyDiagnose(cfg) {
  if (cfg && cfg.diagnose === true) {
    note(
      'diagnose is set in ua-switcher.json, which 1.8.0 no longer reads: the middleware takes it from the plugin options instead — run magpie plugin options ua-switcher {"diagnose":true}, or drop the key here to silence this.',
      "warn",
    )
  }
}

function magpieVersionHint() {
  let raw
  try {
    raw = fs.readFileSync(path.join(magpieDir(), "last-version"), "utf8").trim()
  } catch {
    return null
  }
  const m = /^0\.1\.(\d+)$/.exec(raw)
  if (!m) return null
  return { version: raw, tooOld: Number(m[1]) < MIN_EXTRABODY_PATCH }
}

function providersApply(cfg, opts = {}) {
  refreshPaths()
  const preserveRouting = opts?.preserveRouting === true
  for (let attempt = 0; attempt < 2; attempt++) {
    let beforeStat
    let raw
    try {
      beforeStat = fs.statSync(PROVIDERS_PATH)
      raw = fs.readFileSync(PROVIDERS_PATH, "utf8")
    } catch (e) {
      const error = e?.code === "ENOENT" ? "not found" : String(e?.message ?? e)
      note(`cannot read ${PROVIDERS_PATH}: ${error}`, "warn")
      return false
    }
    let json
    try {
      json = JSON.parse(raw)
    } catch {
      note("providers.json unreadable; native providers left untouched", "error")
      return false
    }
    if (!json || !Array.isArray(json.providers)) return false
    const profiles = effectiveProfiles(cfg)
    const applied = Object.assign(Object.create(null), cfg.applied)
    const appliedHeaders = Object.assign(Object.create(null), cfg.appliedHeaders)
    const appliedMeta = Object.assign(Object.create(null), cfg.appliedMeta)
    const appliedBilling = Object.assign(Object.create(null), cfg.appliedBilling)
    const billingOrigins = Object.assign(Object.create(null), cfg.billingOrigins)
    const appliedCodex = Object.assign(Object.create(null), cfg.appliedCodex)
    const codexOrigins = Object.assign(Object.create(null), cfg.codexOrigins)
    const providerOrigins = cleanProviderOrigins(cfg.providerOrigins)
    const ownsServer = server && typeof server === "object"
    if (ownsServer) {
      const present = new Set(json.providers.filter((p) => p && typeof p.id === "string").map((p) => p.id))
      for (const id of Object.keys(appliedBilling)) if (!present.has(id)) delete appliedBilling[id]
      for (const id of Object.keys(appliedCodex)) if (!present.has(id)) delete appliedCodex[id]
    }
    const activeBillingTokens = new Set()
    const nextBillingStatus = { providers: [], unavailable: Object.create(null) }
    const activeCodexTokens = new Set()
    const nextCodexStatus = { providers: [], unavailable: Object.create(null) }
    const nextBrokenEndpoints = Object.create(null)
    let globalDirect = false
    const settingsPath = path.join(path.dirname(PROVIDERS_PATH), "settings.json")
    try { globalDirect = JSON.parse(fs.readFileSync(settingsPath, "utf8")).proxy === "direct" } catch {}
    try { const stat = fs.statSync(settingsPath); lastBillingSettingsStamp = `${stat.mtimeMs}:${stat.size}` } catch { lastBillingSettingsStamp = "" }
    let idForThisPass = null
    let baseForThisPass = null
    const nextSkipped = Object.create(null)
    let changed = false
    let metaChanged = false
    let claudeMetaWritten = false
    let codexMetaWritten = false
    for (const p of json.providers) {
      if (!p || typeof p !== "object" || typeof p.id !== "string") continue
      const name =
        cfg.excludeProviders.includes(p.id) ? "off" : wantedProfile(cfg, p.id)
      const codexSeed = cfg.sessionIds?.codexInstallation ?? CODEX_INSTALLATION_ID
      const { installationId: codexInstallId, sessionId: codexSid } = deriveCodexIds(codexSeed, codexScopeForProvider(p))
      const headers = {}
      if (name && name !== "off") {
        const form = resolveForm(profiles[name], wireOf(p))
        if (form && form.ua) {
          putHeader(headers, "User-Agent", form.ua)
          for (const [k, v] of Object.entries(form.headers || {})) putHeader(headers, k, String(v))
          if (name === "codex") {
            putHeader(headers, "x-codex-window-id", `${codexSid}:0`)
            putHeader(headers, "x-codex-installation-id", codexInstallId)
            putHeader(headers, "session-id", codexSid)
            putHeader(headers, "thread-id", codexSid)
            putHeader(headers, "x-client-request-id", codexSid)
          }
        }
      }
      const merged = { ...(p.headers ?? {}) }
      const previous = Object.hasOwn(appliedHeaders, p.id) ? appliedHeaders[p.id] : {}
      for (const [hName, record] of Object.entries(previous ?? {})) {
        const aliases = Object.keys(merged).filter((k) => k.toLowerCase() === hName.toLowerCase())
        const owned = aliases.filter((k) => merged[k] === record.value)
        if (owned.length) {
          for (const k of owned) delete merged[k]
          if (owned.length === aliases.length) Object.assign(merged, record.before)
        }
      }
      const legacy = Object.hasOwn(applied, p.id) && Array.isArray(applied[p.id]) ? applied[p.id] : []
      if (!Object.hasOwn(appliedHeaders, p.id)) {
        for (const k of legacy) delete merged[k]
      }
      const isExplicitOverride =
        !preserveRouting &&
        Boolean(cfg.providerOverrides && Object.hasOwn(cfg.providerOverrides, p.id) && cfg.providerOverrides[p.id] !== "off")
      const colliding = Object.keys(headers).filter((k) =>
        Object.keys(merged).some((ek) => ek.toLowerCase() === k.toLowerCase()),
      )
      const written = {}
      let appliedForProvider = false
      if (colliding.length && !isExplicitOverride && cfg.overwriteUserHeaders !== true) {
        nextSkipped[p.id] = colliding
        note(`${p.id}: preserved user-configured header(s) (${colliding.join(", ")}); use per-provider override to replace`, "warn")
      } else {
        for (const [k, v] of Object.entries(headers)) {
          const before = Object.fromEntries(Object.entries(merged).filter(([n]) => n.toLowerCase() === k.toLowerCase()))
          putHeader(merged, k, v)
          written[k] = { value: v, before }
        }
        appliedForProvider = Object.keys(headers).length > 0
      }
      const before = JSON.stringify(p.headers ?? {})
      if (Object.keys(merged).length) p.headers = merged
      else delete p.headers
      if (JSON.stringify(p.headers ?? {}) !== before) changed = true
      if (appliedForProvider) {
        applied[p.id] = Object.keys(headers)
        appliedHeaders[p.id] = written
      } else {
        delete applied[p.id]
        delete appliedHeaders[p.id]
      }

      const mine = Array.isArray(appliedMeta[p.id]) ? appliedMeta[p.id] : []
      const wantsMeta = !preserveRouting && cfg.injectMetadata !== false && CLAUDE_CODE_PROFILES.has(name) && messagesWire(p)
      const eb = p.extraBody && typeof p.extraBody === "object" && !Array.isArray(p.extraBody) ? { ...p.extraBody } : {}
      const wrote = []
      const claimed = mine.includes("metadata")
      if (baseForThisPass === null) baseForThisPass = peekBaseId()
      const ours = isOurMetadata(eb.metadata, { baseId: baseForThisPass, recordedInLedger: claimed })
      if (wantsMeta) {
        if (wireOf(p) !== "anthropic") {
          note(`${p.id}: it answers the Messages wire beside another; magpie sends extraBody on every wire, so a Chat or Responses request to it carries metadata too`)
        }
        if (!("metadata" in eb) || ours) {
          if (idForThisPass === null) idForThisPass = userId()
          const effectiveUa =
            Object.entries(merged).find(([k]) => k.toLowerCase() === "user-agent")?.[1] ??
            Object.entries(headers).find(([k]) => k.toLowerCase() === "user-agent")?.[1]
          eb.metadata = { user_id: formatUserId(idForThisPass, effectiveUa) }
          wrote.push("metadata")
          claudeMetaWritten = true
        } else {
          note(`${p.id}: its extraBody metadata is not what this plugin writes; left as set`, "warn")
        }
      } else if ("metadata" in eb && ours) {
        delete eb.metadata
      }
      const wantsCodexMeta = !preserveRouting && cfg.injectMetadata !== false && CODEX_METADATA_PROFILES.has(name) && responsesWire(p)
      const claimedCodex = mine.includes("client_metadata")
      const providerFallbackInstallId = deriveCodexIds(codexSeed, "provider:" + p.id).installationId
      const multiKeyInstallIds = Array.isArray(p.keys)
        ? p.keys
            .map((k) => (typeof k?.key === "string" && k.key.trim() ? deriveCodexIds(codexSeed, "key:" + k.key.trim()).installationId : ""))
            .filter(Boolean)
        : []
      const knownInstallIds = Array.from(new Set([
        codexInstallId,
        providerFallbackInstallId,
        ...multiKeyInstallIds,
        cfg.sessionIds?.codexInstallation,
        previous?.["x-codex-installation-id"]?.value,
      ].filter(Boolean)))
      const oursCodex = isOurCodexClientMetadata(eb.client_metadata, {
        knownInstallIds,
        sessionId: codexSid,
        recordedInLedger: claimedCodex,
      })
      if (wantsCodexMeta) {
        if (wireOf(p) !== "openai") {
          note(`${p.id}: it answers the Responses wire beside another; magpie sends extraBody on every wire, so a Messages or Chat request to it carries client_metadata too`)
        }
        if (!("client_metadata" in eb) || oursCodex) {
          eb.client_metadata = buildCodexClientMetadata(codexSid, codexInstallId)
          wrote.push("client_metadata")
          codexMetaWritten = true
        } else {
          note(`${p.id}: its extraBody client_metadata is not what this plugin writes; left as set`, "warn")
        }
      } else if ("client_metadata" in eb && oursCodex) {
        delete eb.client_metadata
      }
      const beforeMeta = JSON.stringify(p.extraBody ?? {})
      if (Object.keys(eb).length) p.extraBody = eb
      else delete p.extraBody
      if (JSON.stringify(p.extraBody ?? {}) !== beforeMeta) {
        changed = true
        metaChanged = true
      }
      if (wrote.length) appliedMeta[p.id] = wrote
      else delete appliedMeta[p.id]

      if (ownsServer || preserveRouting) {
        const record = appliedBilling[p.id]
        const currentBillingToken = extractBillingToken(p.anthropic)
        if (currentBillingToken === null && typeof p.anthropic === "string" && validBillingTarget(p.anthropic)) {
          recordProviderOrigin(providerOrigins, p.id, "anthropic", p.anthropic, validBillingTarget)
        }
        const recordMatches =
          Boolean(record && validBillingTarget(record.before)) &&
          (p.anthropic === record.value ||
            (currentBillingToken !== null && (typeof record.token !== "string" || currentBillingToken === record.token.toLowerCase())))
        const originEntry =
          !recordMatches && currentBillingToken && Object.hasOwn(billingOrigins, currentBillingToken)
            ? billingOrigins[currentBillingToken]
            : null
        const recoveredBilling = Boolean(originEntry && originEntry.providerId === p.id && validBillingTarget(originEntry.before))
        const provOriginBilling =
          !recordMatches &&
          !recoveredBilling &&
          currentBillingToken !== null &&
          typeof providerOrigins[p.id]?.anthropic === "string" &&
          validBillingTarget(providerOrigins[p.id].anthropic)
            ? providerOrigins[p.id].anthropic
            : null
        const presetBillingRes =
          !recordMatches && !recoveredBilling && !provOriginBilling && currentBillingToken !== null
            ? resolvePresetDefault(p, "anthropic", validBillingTarget)
            : null
        const presetBillingUrl = presetBillingRes?.url ?? null
        const oursBilling = recordMatches || recoveredBilling || Boolean(provOriginBilling) || Boolean(presetBillingUrl)
        const billingBefore = recordMatches
          ? record.before
          : recoveredBilling
            ? originEntry.before
            : provOriginBilling || presetBillingUrl || null
        const billingTokenHint = recordMatches
          ? typeof record.token === "string"
            ? record.token
            : currentBillingToken ?? undefined
          : recoveredBilling
            ? currentBillingToken
            : undefined
        if (oursBilling) {
          recordOrigin(billingOrigins, billingTokenHint, p.id, billingBefore, validBillingTarget)
          if (currentBillingToken && currentBillingToken !== billingTokenHint) {
            recordOrigin(billingOrigins, currentBillingToken, p.id, billingBefore, validBillingTarget)
          }
          recordProviderOrigin(providerOrigins, p.id, "anthropic", billingBefore, validBillingTarget)
          if (provOriginBilling) {
            note(`${p.id}: recovered original Anthropic endpoint from provider history (${billingBefore})`)
          } else if (presetBillingUrl) {
            note(`${p.id}: recovered original Anthropic endpoint from ${presetBillingRes.label} (${billingBefore})`)
          }
        }
        const target = oursBilling ? billingBefore : p.anthropic
        const ua = Object.entries(headers).find(([k]) => k.toLowerCase() === "user-agent")?.[1] ?? ""
        const wanted = !preserveRouting && ownsServer && cfg.claudeBilling && CLAUDE_CODE_PROFILES.has(name) && /^claude-cli\/\d+\.\d+\.\d+(?=[\s+-]|$)/i.test(ua) && messagesWire(p) && typeof target === "string" && target.length > 0
        let reason = wanted ? billingUnavailable(p, globalDirect) : null
        if (wanted && !validBillingTarget(target)) reason = "无效的上游地址或原地址记录缺失；可在下方直接恢复原始 Anthropic 地址"
        if (wanted && !reason) {
          const anthropicForm = resolveForm(profiles[name], "anthropic")
          const token = billingTransport.register(target, billingTokenHint, anthropicForm?.headers ?? null)
          const value = `http://127.0.0.1:${server.port}${BILLING_PREFIX}${token}`
          if (p.anthropic !== value) { p.anthropic = value; changed = true }
          appliedBilling[p.id] = { before: target, value, token }
          recordOrigin(billingOrigins, token, p.id, target, validBillingTarget)
          activeBillingTokens.add(token)
          nextBillingStatus.providers.push(p.id)
        } else {
          if (oursBilling) { p.anthropic = billingBefore; changed = true }
          else if (!wanted && !preserveRouting && currentBillingToken !== null && !reason) {
            reason = "检测到失效的本地转发地址且原地址记录缺失；可在下方直接恢复原始 Anthropic 地址"
          }
          delete appliedBilling[p.id]
          if (reason) nextBillingStatus.unavailable[p.id] = reason
        }
        if (!oursBilling && currentBillingToken !== null) {
          const suggestions = mergeSuggestions(presetBillingRes?.candidates, deriveSiblingSuggestions(p, "anthropic"))
          ;(nextBrokenEndpoints[p.id] ??= []).push({
            field: "anthropic",
            current: p.anthropic,
            preset: typeof p.preset === "string" && p.preset.trim() ? p.preset.trim() : null,
            suggestions,
          })
        }

        const codexRecord = appliedCodex[p.id]
        const currentCodexToken = extractCodexToken(p.responses)
        if (currentCodexToken === null && typeof p.responses === "string" && validCodexTarget(p.responses)) {
          recordProviderOrigin(providerOrigins, p.id, "responses", p.responses, validCodexTarget)
        }
        const codexRecordMatches =
          Boolean(codexRecord && validCodexTarget(codexRecord.before)) &&
          (p.responses === codexRecord.value ||
            (currentCodexToken !== null && (typeof codexRecord.token !== "string" || currentCodexToken === codexRecord.token.toLowerCase())))
        const codexOriginEntry =
          !codexRecordMatches && currentCodexToken && Object.hasOwn(codexOrigins, currentCodexToken)
            ? codexOrigins[currentCodexToken]
            : null
        const recoveredCodex = Boolean(codexOriginEntry && codexOriginEntry.providerId === p.id && validCodexTarget(codexOriginEntry.before))
        const provOriginCodex =
          !codexRecordMatches &&
          !recoveredCodex &&
          currentCodexToken !== null &&
          typeof providerOrigins[p.id]?.responses === "string" &&
          validCodexTarget(providerOrigins[p.id].responses)
            ? providerOrigins[p.id].responses
            : null
        const presetCodexRes =
          !codexRecordMatches && !recoveredCodex && !provOriginCodex && currentCodexToken !== null
            ? resolvePresetDefault(p, "responses", validCodexTarget)
            : null
        const presetCodexUrl = presetCodexRes?.url ?? null
        const oursCodexUrl = codexRecordMatches || recoveredCodex || Boolean(provOriginCodex) || Boolean(presetCodexUrl)
        const codexBefore = codexRecordMatches
          ? codexRecord.before
          : recoveredCodex
            ? codexOriginEntry.before
            : provOriginCodex || presetCodexUrl || null
        const codexTokenHint = codexRecordMatches
          ? typeof codexRecord.token === "string"
            ? codexRecord.token
            : currentCodexToken ?? undefined
          : recoveredCodex
            ? currentCodexToken
            : undefined
        if (oursCodexUrl) {
          recordOrigin(codexOrigins, codexTokenHint, p.id, codexBefore, validCodexTarget)
          if (currentCodexToken && currentCodexToken !== codexTokenHint) {
            recordOrigin(codexOrigins, currentCodexToken, p.id, codexBefore, validCodexTarget)
          }
          recordProviderOrigin(providerOrigins, p.id, "responses", codexBefore, validCodexTarget)
          if (provOriginCodex) {
            note(`${p.id}: recovered original Responses endpoint from provider history (${codexBefore})`)
          } else if (presetCodexUrl) {
            note(`${p.id}: recovered original Responses endpoint from ${presetCodexRes.label} (${codexBefore})`)
          }
        }
        const codexTarget = oursCodexUrl ? codexBefore : p.responses
        const codexWanted = !preserveRouting && ownsServer && cfg.codexIdentity && CODEX_METADATA_PROFILES.has(name) && /^codex_cli_rs\//i.test(ua) && responsesWire(p) && typeof codexTarget === "string" && codexTarget.length > 0
        let codexReason = codexWanted ? billingUnavailable(p, globalDirect) : null
        if (codexWanted && !validCodexTarget(codexTarget)) codexReason = "无效的上游地址或原地址记录缺失；可在下方直接恢复原始 Responses 地址"
        if (codexWanted && !codexReason) {
          const token = codexTransport.register(codexTarget, codexTokenHint, {
            providerId: p.id,
            seed: codexSeed,
            injectMetadata: cfg.injectMetadata !== false,
            knownInstallIds,
          })
          const value = `http://127.0.0.1:${server.port}${CODEX_PREFIX}${token}`
          if (p.responses !== value) { p.responses = value; changed = true }
          appliedCodex[p.id] = { before: codexTarget, value, token }
          recordOrigin(codexOrigins, token, p.id, codexTarget, validCodexTarget)
          activeCodexTokens.add(token)
          nextCodexStatus.providers.push(p.id)
        } else {
          if (oursCodexUrl) { p.responses = codexBefore; changed = true }
          else if (!codexWanted && !preserveRouting && currentCodexToken !== null && !codexReason) {
            codexReason = "检测到失效的本地转发地址且原地址记录缺失；可在下方直接恢复原始 Responses 地址"
          }
          delete appliedCodex[p.id]
          if (codexReason) nextCodexStatus.unavailable[p.id] = codexReason
        }
        if (!oursCodexUrl && currentCodexToken !== null) {
          const suggestions = mergeSuggestions(presetCodexRes?.candidates, deriveSiblingSuggestions(p, "responses"))
          ;(nextBrokenEndpoints[p.id] ??= []).push({
            field: "responses",
            current: p.responses,
            preset: typeof p.preset === "string" && p.preset.trim() ? p.preset.trim() : null,
            suggestions,
          })
        }
      }
    }
    if (changed) {
      try {
        const nowStat = fs.statSync(PROVIDERS_PATH)
        if ((nowStat.mtimeMs !== beforeStat.mtimeMs || nowStat.size !== beforeStat.size) && attempt === 0) {
          continue
        }
      } catch {}
      try {
        safeWriteJsonSync(PROVIDERS_PATH, json)
        note(`rewrote headers of native providers per profile "${preserveRouting ? "off" : cfg.profile}"`)
        if (metaChanged) {
          if (claudeMetaWritten) note("wrote Claude Code's metadata.user_id as extraBody for the Messages providers")
          if (codexMetaWritten) note("wrote Codex client_metadata as extraBody for the Responses providers")
          const hint = magpieVersionHint()
          if (hint?.tooOld) {
            note(
              `magpie ${hint.version} is older than v0.1.${MIN_EXTRABODY_PATCH}, which is the first that reads a provider's extraBody: the metadata is written but magpie will ignore it. Update magpie.`,
              "warn",
            )
          }
        }
      } catch (e) {
        note(`cannot write providers.json: ${e?.message ?? e}`, "error")
        return false
      }
    }
    skippedUserHeaders = nextSkipped
    const ledgersChanged =
      JSON.stringify(applied) !== JSON.stringify(cfg.applied ?? {}) ||
      JSON.stringify(appliedHeaders) !== JSON.stringify(cfg.appliedHeaders ?? {}) ||
      JSON.stringify(appliedMeta) !== JSON.stringify(cfg.appliedMeta ?? {}) ||
      JSON.stringify(appliedBilling) !== JSON.stringify(cfg.appliedBilling ?? {}) ||
      JSON.stringify(billingOrigins) !== JSON.stringify(cfg.billingOrigins ?? {}) ||
      JSON.stringify(appliedCodex) !== JSON.stringify(cfg.appliedCodex ?? {}) ||
      JSON.stringify(codexOrigins) !== JSON.stringify(cfg.codexOrigins ?? {}) ||
      JSON.stringify(providerOrigins) !== JSON.stringify(cfg.providerOrigins ?? {})
    if (ledgersChanged) saveCfg({ applied, appliedHeaders, appliedMeta, appliedBilling, billingOrigins, appliedCodex, codexOrigins, providerOrigins })
    if (ownsServer || preserveRouting) {
      billingTransport.retireExcept(activeBillingTokens)
      nextBillingStatus.providers.sort()
      billingStatus = nextBillingStatus
      codexTransport.retireExcept(activeCodexTokens)
      nextCodexStatus.providers.sort()
      codexStatus = nextCodexStatus
      brokenEndpoints = nextBrokenEndpoints
    }
    lastAppliedStamp = cache.stamp
    lastProvidersStamp = fileStamp(PROVIDERS_PATH)
    return changed
  }
  return false
}

function restoreNativeProvidersSync() {
  const cfg = loadCfg()
  const hasApplied =
    Object.keys(cfg.applied || {}).length > 0 ||
    Object.keys(cfg.appliedHeaders || {}).length > 0 ||
    Object.keys(cfg.appliedMeta || {}).length > 0 ||
    Object.keys(cfg.appliedBilling || {}).length > 0 ||
    Object.keys(cfg.billingOrigins || {}).length > 0 ||
    Object.keys(cfg.appliedCodex || {}).length > 0 ||
    Object.keys(cfg.codexOrigins || {}).length > 0
  if (!hasApplied) return false
  return providersApply(
    { ...cfg, profile: "off", providerOverrides: {}, excludeProviders: [], injectMetadata: false, claudeBilling: false, codexIdentity: false },
    { preserveRouting: true },
  )
}

// ---- logging ------------------------------------------------------------------

let appLog = null // (message, level) => void via client.app.log RPC; never stdout
const noted = new Set()
const recentEvents = [] // { ts: string, level: string, text: string }

function pushEvent(text, level = "info") {
  recentEvents.push({ ts: new Date().toISOString(), level, text: String(text) })
  if (recentEvents.length > 60) recentEvents.shift()
}

function note(message, level = "info", once = true) {
  if (once) {
    if (noted.has(message)) return
    if (noted.size > 500) noted.clear()
    noted.add(message)
  }
  pushEvent(message, level)
  try {
    if (appLog) appLog(message, level)
    else console.error(`ua-switcher: ${message}`)
  } catch {
    try {
      console.error(`ua-switcher: ${message}`)
    } catch {}
  }
}

// ---- the hook -------------------------------------------------------------------

const seen = new Map() // providerID -> last applied tag, for log:"change"

async function chatHeaders(msg, out) {
  try {
    if (!out || typeof out !== "object") return
    if (!out.headers || typeof out.headers !== "object") out.headers = {}
    const cfg = loadCfg()
    // watchdog: when no instance of ours holds the switcher port (a deferred-to
    // sibling died, or the bind kept failing), re-attempt at most once every 30s
    if ((server === null || server === "external") && Date.now() - lastBindTry > 30000) {
      try {
        bindAttempt(false)
      } catch {}
    }
    const providerID = String(msg?.message?.model?.providerID ?? msg?.model?.providerID ?? msg?.provider?.info?.id ?? msg?.provider?.id ?? "")
    if (!providerID || cfg.excludeProviders.includes(providerID)) return
    // Global profile covers native providers only; plugin-served providers
    // keep their vendor identity unless explicitly named in providerOverrides.
    if (!Object.hasOwn(cfg.providerOverrides, providerID)) {
      if (cfg.log === "always") note(`${providerID}: untouched (plugin-host provider requires explicit override)`, "info", false)
      return
    }
    const wanted = cfg.providerOverrides[providerID]
    if (!wanted || wanted === "off") {
      if (cfg.log === "always") note(`${providerID}: off (magpie default UA)`, "info", false)
      return
    }
    const profile = effectiveProfiles(cfg)[wanted]
    if (!profile) {
      note(`unknown profile "${wanted}" — acting as off`, "error")
      return
    }
    const protocol = protocolOf(msg)
    const form = resolveForm(profile, protocol)
    if (!form || !form.ua) return
    putHeader(out.headers, "User-Agent", form.ua)
    for (const [k, v] of Object.entries(form.headers || {})) putHeader(out.headers, k, String(v))
    if (wanted === "codex") {
      const codexSeed = cfg.sessionIds?.codexInstallation ?? CODEX_INSTALLATION_ID
      const { installationId: codexInstallId, sessionId: codexSid } = deriveCodexIds(codexSeed, "provider:" + providerID)
      putHeader(out.headers, "x-codex-window-id", `${codexSid}:0`)
      putHeader(out.headers, "x-codex-installation-id", codexInstallId)
      putHeader(out.headers, "session-id", codexSid)
      putHeader(out.headers, "thread-id", codexSid)
      putHeader(out.headers, "x-client-request-id", codexSid)
    }
    if (cfg.log !== "off") {
      const tag = `${providerID || "?"} ← ${wanted} [${protocol}]`
      if (cfg.log === "always" || seen.get(providerID) !== tag) {
        if (seen.size > 200) seen.clear()
        seen.set(providerID, tag)
        note(`${tag} ${form.ua}`, "info", false)
      }
    }
  } catch {}
}

// ---- the web switcher -------------------------------------------------------------

let server = null // Bun server, or "external" while another healthy instance holds the port
let lastBindTry = 0

// ---- /config validation ----------------------------------------------------------

const ID_RE = /^[A-Za-z0-9_.-]{1,40}$/
const HEADER_KEY_RE = /^[A-Za-z0-9!#$%&'*+._\x60|^~-]{1,64}$/ // RFC 7230 token, pragmatic (no range between . and ^)
const CTL_RE = /[\r\n\0]/
const FORBIDDEN_HEADERS = new Set([
  "host",
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "content-length",
  "transfer-encoding",
  "connection",
])
const RESERVED_PROFILE_IDS = new Set(["off", "__proto__", "constructor", "prototype"])

function cleanExcludes(v) {
  if (!Array.isArray(v)) throw new Error("excludeProviders 必须是数组")
  const out = []
  for (const x of v) {
    if (typeof x !== "string" || !ID_RE.test(x)) throw new Error(`无效的 provider id：${JSON.stringify(x)}`)
    if (!out.includes(x)) out.push(x)
  }
  return out
}

function cleanOverrides(v, profiles) {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("providerOverrides 必须是对象")
  const out = {}
  for (const [id, prof] of Object.entries(v)) {
    if (!ID_RE.test(id)) throw new Error(`无效的 provider id：${id}`)
    if (typeof prof !== "string" || (prof !== "off" && !Object.hasOwn(profiles, prof))) throw new Error(`providerOverrides.${id} 引用了不存在的档案：${prof}`)
    Object.defineProperty(out, id, { value: prof, enumerable: true, configurable: true, writable: true })
  }
  return out
}

function cleanPins(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("versions 必须是对象")
  const out = {}
  for (const [k, val] of Object.entries(v)) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_VERSIONS, k)) throw new Error(`未知的版本键：${k}`)
    if (val === "" || val == null) continue // an empty value clears the pin
    if (typeof val !== "string" || !VERSION_RE.test(val) || val.length > 32)
      throw new Error(`versions.${k} 不是合法版本号：${JSON.stringify(val)}`)
    out[k] = val
  }
  return out
}

function cleanHeadersGroup(v, where) {
  const out = {}
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${where} 必须是对象`)
  for (const [k, val] of Object.entries(v)) {
    if (!HEADER_KEY_RE.test(k) || k.includes(":")) throw new Error(`${where} 含非法头字段名：${JSON.stringify(k)}`)
    if (FORBIDDEN_HEADERS.has(k.toLowerCase())) throw new Error(`${where} 禁止覆盖受保护的请求头：${k}`)
    if (typeof val !== "string" || !val.length || val.length > 512 || CTL_RE.test(val))
      throw new Error(`${where}.${k} 的值必须是 1–512 字符且不含控制字符`)
    out[k] = val
  }
  return out
}

function cleanProfileForm(f, where) {
  if (!f || typeof f !== "object") throw new Error(`${where} 必须是对象`)
  const out = {}
  if (f.ua != null) {
    if (typeof f.ua !== "string" || !f.ua.length || f.ua.length > 512 || CTL_RE.test(f.ua)) throw new Error(`${where}.ua 必须是 1–512 字符且不含控制字符`)
    out.ua = f.ua
  }
  if (f.headers) {
    const g = {}
    for (const proto of ["any", "anthropic", "openai"]) if (f.headers[proto]) g[proto] = cleanHeadersGroup(f.headers[proto], `${where}.headers.${proto}`)
    if (Object.keys(g).length) out.headers = g
  }
  return out
}

function cleanProfiles(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("profiles 必须是对象")
  const out = {}
  for (const [id, p] of Object.entries(v)) {
    if (!ID_RE.test(id)) throw new Error(`无效的档案 id：${JSON.stringify(id)}`)
    if (RESERVED_PROFILE_IDS.has(id.toLowerCase())) throw new Error(`档案 ID "${id}" 为系统保留名称，不可自定义`)
    if (!p || typeof p !== "object") throw new Error(`档案 ${id} 必须是对象`)
    const one = {}
    if (typeof p.label === "string" && p.label.trim()) one.label = p.label.trim().slice(0, 60)
    if (p.forms) {
      if (typeof p.forms !== "object" || Array.isArray(p.forms)) throw new Error(`档案 ${id} 的 forms 必须是对象`)
      const forms = {}
      for (const [proto, f] of Object.entries(p.forms)) {
        if (!["anthropic", "openai", "default"].includes(proto)) throw new Error(`档案 ${id}.forms 含未知协议：${proto}`)
        forms[proto] = cleanProfileForm(f, `档案 ${id}.forms.${proto}`)
      }
      one.forms = forms
    } else {
      if (typeof p.ua !== "string" || !p.ua.length || p.ua.length > 512 || CTL_RE.test(p.ua)) throw new Error(`档案 ${id} 的 ua 必须是 1–512 字符且不含控制字符`)
      one.ua = p.ua
      if (p.headers) {
        const g = {}
        for (const proto of ["any", "anthropic", "openai"]) if (p.headers[proto]) g[proto] = cleanHeadersGroup(p.headers[proto], `档案 ${id}.headers.${proto}`)
        if (Object.keys(g).length) one.headers = g
      }
    }
    out[id] = one
  }
  return out
}

// providersForUi lists what the provider sections of the page offer: every
// native entry of providers.json plus the plugin-declared zcode provider.
function providersForUi() {
  refreshPaths()
  // The page polls /state every 3s and this was the only part of that call that
  // re-read a file every time; the config, the npm cache and the ASAR probe all
  // key off stamp already. Treat providers.json the same way.
  const stamp = fileStamp(PROVIDERS_PATH)
  if (stamp && stamp === providersUiCache.stamp && providersUiCache.list) {
    return { list: providersUiCache.list, error: providersUiCache.error }
  }
  const out = [{ id: "zcode", name: "ZCode（插件 provider）", off: false, wire: "anthropic" }]
  let error = null
  try {
    const j = JSON.parse(fs.readFileSync(PROVIDERS_PATH, "utf8"))
    for (const p of j.providers ?? []) {
      if (p && typeof p === "object" && typeof p.id === "string" && !out.some((q) => q.id === p.id))
        out.push({ id: p.id, name: String(p.name ?? p.id), off: p.off === true, wire: wireOf(p) })
    }
  } catch (e) {
    error = e?.code === "ENOENT" ? "not found" : String(e?.message ?? e)
    note(`cannot read ${PROVIDERS_PATH}: ${error}`, "warn")
  }
  // a file we could not stat is not cached: the next call tries again
  providersUiCache = stamp ? { stamp, list: out, error } : { stamp: "", list: null, error: null }
  return { list: out, error }
}

function state() {
  const cfg = loadCfg()
  const profiles = effectiveProfiles(cfg)
  const resolvedProfiles = {}
  for (const [id, p] of Object.entries(profiles)) {
    const anthro = resolveForm(p, "anthropic")
    const oai = resolveForm(p, "openai")
    const def = resolveForm(p, "other")
    resolvedProfiles[id] = {
      ua: p.forms
        ? [anthro?.ua && `${anthro.ua} (Anthropic)`, oai?.ua && `${oai.ua} (OpenAI)`].filter(Boolean).join(" | ") || def?.ua || ""
        : anthro?.ua || oai?.ua || def?.ua || "",
      isDual: Boolean(p.forms),
      headers: {
        any: (p.headers && p.headers.any) || (p.forms && p.forms.default && p.forms.default.headers && p.forms.default.headers.any) || {},
        anthropic: anthro?.headers || {},
        openai: oai?.headers || {},
      },
    }
  }
  const prov = providersForUi()
  warnLegacyDiagnose(cfg)
  // what the user_id now rides: magpie's extraBody on these providers, per
  // the last apply. The id itself is a device fingerprint and stays out of
  // /state — the file beside the config holds it.
  const metaProviders = Object.entries(cfg.appliedMeta ?? {})
    .filter(([, keys]) => Array.isArray(keys) && (keys.includes("metadata") || keys.includes("client_metadata")))
    .map(([id]) => id)
    .sort()
  return {
    plugin: "ua-switcher",
    version: PKG_VERSION,
    profile: cfg.profile,
    excludeProviders: cfg.excludeProviders,
    providerOverrides: cfg.providerOverrides,
    injectMetadata: cfg.injectMetadata !== false,
    claudeBilling: cfg.claudeBilling,
    billing: { ...billingStatus, via: "loopback", maxBodyMiB: 64 },
    codexIdentity: cfg.codexIdentity,
    codex: { ...codexStatus, via: "loopback", maxBodyMiB: 64 },
    brokenEndpoints: Object.fromEntries(
      Object.entries(brokenEndpoints).map(([id, items]) => [id, items.map((item) => ({ ...item, suggestions: [...item.suggestions] }))]),
    ),
    metadata: {
      via: "extraBody",
      profiles: [...CLAUDE_CODE_PROFILES, ...CODEX_METADATA_PROFILES],
      wires: ["anthropic", "openai"],
      providers: metaProviders,
      minMagpieVersion: `0.1.${MIN_EXTRABODY_PATCH}`,
      magpieVersion: magpieVersionHint()?.version ?? null,
    },
    overwriteUserHeaders: cfg.overwriteUserHeaders === true,
    skippedUserHeaders: { ...skippedUserHeaders },
    autoVersions: cfg.autoVersions !== false,
    port: server && typeof server === "object" ? server.port : cfg.port,
    configPath: CONFIG_PATH,
    providersPath: PROVIDERS_PATH,
    providers: prov.list,
    providersError: prov.error,
    versions: versionState(cfg),
    pins: cfg.versions ?? {},
    resolvedProfiles,
    events: recentEvents.slice().reverse(),
    customProfiles: Object.fromEntries(
      Object.entries(cfg.profiles).map(([id, p]) => [
        id,
        {
          label: p.label || id,
          ua: typeof p.ua === "string" ? p.ua : "",
          headers: p.headers && typeof p.headers === "object" && !Array.isArray(p.headers) ? p.headers : {},
          forms: p.forms ? true : undefined,
          raw: p, // handed back untouched when the page saves other profiles
        },
      ]),
    ),
    profiles: [
      { id: "off", label: "关闭 · magpie 默认" },
      ...Object.entries(profiles).map(([id, p]) => ({ id, label: p.label || id })),
    ],
  }
}

const UI_HTML_PATH = path.join(
  import.meta.dir || path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
  "ui.html"
)
let uiHtmlCache = { mtime: -1, html: "" }
let uiCapability = randomBytes(24).toString("hex")

function page() {
  try {
    const st = fs.statSync(UI_HTML_PATH)
    if (st.mtimeMs === uiHtmlCache.mtime && uiHtmlCache.html) return uiHtmlCache.html
    const html = fs.readFileSync(UI_HTML_PATH, "utf8")
    uiHtmlCache = { mtime: st.mtimeMs, html }
    return html
  } catch (e) {
    return `<!doctype html><html><meta charset="utf-8"><body style="background:#09090b;color:#f4f4f5;font-family:sans-serif;padding:24px"><h1>magpie UA 切换器</h1><p>无法加载 ui.html: ${String(e?.message ?? e)}</p></body></html>`
  }
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2) + "\n", {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}

function actualServerPort(url) {
  if (server && typeof server === "object" && server.port) return server.port
  return url.port ? Number(url.port) : 80
}

function isLoopbackHostHeader(hostHeader, expectedPort) {
  if (!hostHeader) return true
  const h = hostHeader.trim().toLowerCase()
  if (h === `127.0.0.1:${expectedPort}` || h === `localhost:${expectedPort}`) return true
  if (expectedPort === 80 && (h === "127.0.0.1" || h === "localhost")) return true
  return false
}

function magpieGatewayPort() {
  try {
    const raw = fs.readFileSync(path.join(path.dirname(PROVIDERS_PATH), "settings.json"), "utf8")
    const p = JSON.parse(raw)?.port
    if (Number.isInteger(p) && p > 0 && p <= 65535) return p
  } catch {}
  return 3425
}

function embeddedFrameAncestors() {
  const mp = magpieGatewayPort()
  const origins = [
    "'self'",
    "wails://localhost",
    "http://wails.localhost",
    `http://127.0.0.1:${mp}`,
    `http://localhost:${mp}`,
  ]
  if (mp !== 3425) origins.push("http://127.0.0.1:3425", "http://localhost:3425")
  return origins.join(" ")
}

function isSameOriginRequest(req, url) {
  const port = actualServerPort(url)
  if (!isLoopbackHostHeader(req.headers.get("host"), port)) return false
  const secSite = (req.headers.get("sec-fetch-site") || "").toLowerCase()
  if (secSite && secSite !== "same-origin" && secSite !== "none") return false
  const origin = req.headers.get("origin")
  if (origin) {
    try {
      const u = new URL(origin)
      if (u.protocol !== "http:") return false
      const origHost = u.hostname.toLowerCase()
      if (origHost !== "127.0.0.1" && origHost !== "localhost") return false
      const origPort = u.port ? Number(u.port) : 80
      if (origPort !== port) return false
    } catch {
      return false
    }
  }
  return true
}

async function handle(req) {
  const url = new URL(req.url)
  const port = actualServerPort(url)
  const hostOk = isLoopbackHostHeader(req.headers.get("host"), port)
  if (url.pathname.startsWith(BILLING_PREFIX)) {
    if (!hostOk) return json({ error: "invalid transport host" }, 403)
    return billingTransport.handle(req)
  }
  if (url.pathname.startsWith(CODEX_PREFIX)) {
    if (!hostOk) return json({ error: "invalid transport host" }, 403)
    return codexTransport.handle(req)
  }
  const origin = req.headers.get("origin")
  const embeddedOrigin = hostOk && (!origin || origin === "null")
  const uiRoute = /^\/_ua_ui\/([0-9a-f]{48})\/(.*)$/.exec(url.pathname)
  const cors = response => {
    const headers = new Headers(response.headers)
    headers.set("cache-control", "no-store")
    headers.set("referrer-policy", "no-referrer")
    if (origin === "null") {
      headers.set("access-control-allow-origin", "null")
      headers.set("access-control-allow-methods", "GET, POST, OPTIONS")
      headers.set("access-control-allow-headers", "content-type")
      headers.set("vary", "Origin")
    }
    return new Response(response.body, { status: response.status, headers })
  }
  if (url.pathname === "/" && url.searchParams.get("embedded") === "1" && req.method === "GET") {
    if (!embeddedOrigin) return json({ error: "invalid embedded origin" }, 403)
    // Navigation only. No CORS on bootstrap: an arbitrary opaque-origin
    // script cannot fetch the control capability from a public URL.
    return new Response(null, {
      status: 302,
      headers: {
        location: `/_ua_ui/${uiCapability}/`,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "Content-Security-Policy": `frame-ancestors ${embeddedFrameAncestors()}`,
      },
    })
  }
  if (uiRoute) {
    if (!embeddedOrigin) return json({ error: "invalid embedded origin" }, 403)
    if (uiRoute[1] !== uiCapability) {
      if (req.method === "GET" && uiRoute[2] === "") return new Response(null, { status: 302, headers: { location: "../../?embedded=1", "cache-control": "no-store" } })
      return cors(json({ error: "expired embedded page; reopen the page" }, 404))
    }
    if (req.method === "OPTIONS") return cors(new Response(null, { status: 204 }))
    url.pathname = "/" + uiRoute[2]
    return cors(await handleUI(req, url, true))
  }
  if (!isSameOriginRequest(req, url)) {
    return json({ ok: false, error: "forbidden cross-origin or invalid host request" }, 403)
  }
  return handleUI(req, url, false)
}

function methodNotAllowed() {
  return new Response(JSON.stringify({ ok: false, error: "method not allowed; use POST with Content-Type: application/json" }, null, 2) + "\n", {
    status: 405,
    headers: { "content-type": "application/json; charset=utf-8", Allow: "POST" },
  })
}

function requireJsonPost(req) {
  if (req.method !== "POST") return methodNotAllowed()
  const ct = req.headers.get("content-type") || ""
  if (!ct.toLowerCase().includes("application/json")) {
    return json({ ok: false, error: "Content-Type must be application/json" }, 415)
  }
  return null
}

async function handleUI(req, url, embedded) {
  if (url.pathname === "/" && req.method === "GET") {
    return new Response(page(), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        ...(embedded ? { "referrer-policy": "no-referrer" } : { "X-Frame-Options": "DENY" }),
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'" +
          (embedded ? ` ${url.origin}; frame-ancestors ${embeddedFrameAncestors()}` : "; frame-ancestors 'none'"),
      },
    })
  }
  if (url.pathname === "/state" && req.method === "GET") return json(state())
  if (url.pathname === "/versions" && req.method === "GET") return json(versionState(loadCfg()))
  if (url.pathname === "/versions/refresh" || url.pathname === "/fetch-versions") {
    const bad = requireJsonPost(req)
    if (bad) return bad
    const r = await fetchLatestVersions(true)
    return json(r, r.ok ? 200 : 502)
  }
  if (url.pathname === "/config") {
    const bad = requireJsonPost(req)
    if (bad) return bad
    let body
    try {
      body = await req.json()
    } catch {
      return json({ ok: false, error: "请求体不是合法 JSON" }, 400)
    }
    const patch = {}
    try {
      const incomingProfiles = "profiles" in body ? cleanProfiles(body.profiles) : null
      // overrides validate against the built-ins plus the incoming customs together
      const profiles = incomingProfiles
        ? { ...builtinProfiles(versionsOf(loadCfg())), ...incomingProfiles }
        : effectiveProfiles(loadCfg())
      if ("excludeProviders" in body) patch.excludeProviders = cleanExcludes(body.excludeProviders)
      if ("providerOverrides" in body) patch.providerOverrides = cleanOverrides(body.providerOverrides, profiles)
      if ("overwriteUserHeaders" in body) {
        if (typeof body.overwriteUserHeaders !== "boolean") throw new Error("overwriteUserHeaders 必须是布尔值")
        patch.overwriteUserHeaders = body.overwriteUserHeaders
      }
      if ("versions" in body) patch.versions = cleanPins(body.versions)
      if ("injectMetadata" in body) {
        if (typeof body.injectMetadata !== "boolean") throw new Error("injectMetadata 必须是布尔值")
        patch.injectMetadata = body.injectMetadata
      }
      if ("claudeBilling" in body) {
        if (typeof body.claudeBilling !== "boolean") throw new Error("claudeBilling 必须是布尔值")
        patch.claudeBilling = body.claudeBilling
      }
      if ("codexIdentity" in body) {
        if (typeof body.codexIdentity !== "boolean") throw new Error("codexIdentity 必须是布尔值")
        patch.codexIdentity = body.codexIdentity
      }
      if ("autoVersions" in body) {
        if (typeof body.autoVersions !== "boolean") throw new Error("autoVersions 必须是布尔值")
        patch.autoVersions = body.autoVersions
      }
      if (incomingProfiles) patch.profiles = incomingProfiles
    } catch (e) {
      return json({ ok: false, error: e?.message ?? String(e) }, 400)
    }
    const cfg = saveCfg(patch)
    try {
      providersApply(cfg)
    } catch {}
    return json({ ok: true, state: state() })
  }
  if (url.pathname === "/restore-endpoint") {
    const bad = requireJsonPost(req)
    if (bad) return bad
    let body
    try {
      body = await req.json()
    } catch {
      return json({ ok: false, error: "请求体不是合法 JSON" }, 400)
    }
    const providerId = typeof body?.providerId === "string" ? body.providerId.trim() : ""
    const field = body?.field === "anthropic" || body?.field === "responses" ? body.field : ""
    const nextUrl = typeof body?.url === "string" ? body.url.trim() : ""
    if (!providerId) return json({ ok: false, error: "缺少 providerId" }, 400)
    if (!field) return json({ ok: false, error: "field 必须是 anthropic 或 responses" }, 400)
    const validator = field === "anthropic" ? validBillingTarget : validCodexTarget
    if (!validator(nextUrl)) {
      return json({ ok: false, error: "请输入有效的 http:// 或 https:// 原始端点地址（不能是本地转发地址）" }, 400)
    }
    refreshPaths()
    let doc
    try {
      doc = JSON.parse(fs.readFileSync(PROVIDERS_PATH, "utf8"))
    } catch (e) {
      return json({ ok: false, error: `无法读取 providers.json: ${e?.message ?? e}` }, 404)
    }
    if (!doc || !Array.isArray(doc.providers)) {
      return json({ ok: false, error: "providers.json 格式无效" }, 400)
    }
    const prov = doc.providers.find((p) => p && typeof p === "object" && p.id === providerId)
    if (!prov) return json({ ok: false, error: `未找到供应商：${providerId}` }, 404)
    prov[field] = nextUrl
    try {
      safeWriteJsonSync(PROVIDERS_PATH, doc)
    } catch (e) {
      return json({ ok: false, error: `写入 providers.json 失败: ${e?.message ?? e}` }, 500)
    }
    const prevCfg = loadCfg()
    const providerOrigins = cleanProviderOrigins(prevCfg.providerOrigins)
    recordProviderOrigin(providerOrigins, providerId, field, nextUrl, validator)
    const patch = { providerOrigins }
    if (field === "anthropic") {
      const appliedBilling = Object.assign(Object.create(null), prevCfg.appliedBilling)
      delete appliedBilling[providerId]
      patch.appliedBilling = appliedBilling
    } else {
      const appliedCodex = Object.assign(Object.create(null), prevCfg.appliedCodex)
      delete appliedCodex[providerId]
      patch.appliedCodex = appliedCodex
    }
    const cfg = saveCfg(patch)
    note(`${providerId}: manually restored ${field} endpoint to ${nextUrl}`)
    try {
      providersApply(cfg)
    } catch {}
    return json({ ok: true, state: state() })
  }
  const m = url.pathname.match(/^\/set\/([A-Za-z0-9._-]+)$/)
  if (m) {
    const bad = requireJsonPost(req)
    if (bad) return bad
    const name = m[1]
    const ok = name === "off" || Object.hasOwn(effectiveProfiles(loadCfg()), name)
    if (!ok) return json({ ok: false, error: `unknown profile: ${name}` }, 400)
    const cfg = saveCfg({ profile: name })
    try {
      providersApply(cfg)
    } catch {}
    return json({ ok: true, profile: cfg.profile })
  }
  if (url.pathname === "/favicon.ico") return new Response(null, { status: 204 })
  return json({ error: "not found" }, 404)
}

let bindRetryTimers = []
let lifecycleHooked = false

function clearBindRetries() {
  while (bindRetryTimers.length) clearTimeout(bindRetryTimers.pop())
}

function detachLifecycleHooks() {
  if (!lifecycleHooked) return
  lifecycleHooked = false
  process.removeListener("exit", onProcessExit)
}

function stop({ restore = false } = {}) {
  if (billingWatch) {
    clearInterval(billingWatch)
    billingWatch = null
  }
  clearBindRetries()
  detachLifecycleHooks()
  const wasOwner = Boolean(server && typeof server === "object")
  if (restore && wasOwner) {
    try {
      restoreNativeProvidersSync()
    } catch {}
  }
  if (wasOwner) {
    try {
      server.stop(true)
    } catch {}
  }
  if (globalThis.__uaSwitcherServer === server) {
    delete globalThis.__uaSwitcherServer
  }
  server = null
}

function onProcessExit() {
  stop({ restore: true })
}

function attachLifecycleHooks() {
  if (lifecycleHooked) return
  lifecycleHooked = true
  process.on("exit", onProcessExit)
}

function scheduleStartupBindRetries() {
  clearBindRetries()
  for (const delay of [300, 800, 2000, 5000]) {
    const t = setTimeout(() => {
      if (server === "external" || server === null) {
        try { bindAttempt(false) } catch {}
      }
    }, delay)
    t.unref?.()
    bindRetryTimers.push(t)
  }
}

function bindAttempt(scheduleRetries = true) {
  lastBindTry = Date.now()
  const cfg = loadCfg()
  if (server && typeof server === "object") return true
  try {
    server = Bun.serve({
      port: cfg.port,
      hostname: "127.0.0.1",
      maxRequestBodySize: Math.max(BILLING_BODY_LIMIT, CODEX_BODY_LIMIT),
      idleTimeout: 0, // Magpie owns turn timeouts; model streams may pause >10s.
      fetch: handle,
    })
    globalThis.__uaSwitcherServer = server
    clearBindRetries()
    attachLifecycleHooks()
    note(`web switcher ready at http://127.0.0.1:${server.port}`)
    providersApply(loadCfg())
    return true
  } catch (e) {
    const isAddrInUse = e?.code === "EADDRINUSE" || /EADDRINUSE|address already in use|Failed to listen/i.test(e?.message ?? "")
    if (isAddrInUse) {
      server = "external"
      if (scheduleRetries) scheduleStartupBindRetries()
    } else {
      note(`cannot bind web UI port ${cfg.port}: ${e?.message ?? e}`, "error")
    }
    return false
  }
}

function startServer() {
  stop({ restore: false })
  uiCapability = randomBytes(24).toString("hex")
  bindAttempt(true)
  billingWatch = setInterval(() => {
    if (!server || typeof server !== "object") return
    const cfg = loadCfg()
    if (
      !cfg.claudeBilling &&
      !cfg.codexIdentity &&
      !Object.keys(cfg.appliedBilling).length &&
      !Object.keys(cfg.appliedCodex).length &&
      !Object.keys(cfg.billingOrigins).length &&
      !Object.keys(cfg.codexOrigins).length &&
      !Object.keys(cfg.providerOrigins || {}).length &&
      !Object.keys(brokenEndpoints).length &&
      cfg.profile !== "codex" &&
      !Object.values(cfg.providerOverrides || {}).includes("codex")
    ) return
    const provStamp = fileStamp(PROVIDERS_PATH)
    const settingsStamp = fileStamp(path.join(path.dirname(PROVIDERS_PATH), "settings.json"))
    if (cache.stamp !== lastAppliedStamp || provStamp !== lastProvidersStamp || settingsStamp !== lastBillingSettingsStamp) providersApply(cfg)
  }, 1000)
  billingWatch.unref?.()
}

function validPort(port) {
  return Number.isInteger(port) && port > 0 && port <= 65535
}

function escRe(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function isOwnPluginSpec(spec, pluginDir) {
  if (typeof spec !== "string" || !spec) return false
  const names = Array.from(
    new Set([PKG_NAME, "magpie-ua-switcher", "@magpie-community/page-ua-switcher", "@magpie-community/middleware-ua-switcher"]),
  )
  for (const name of names) {
    if (new RegExp(`^${escRe(name)}(?:@[^/]+)?$`).test(spec)) return true
  }
  if (/^(?:github:x1051445024\/magpie-ua-switcher(?:#.*)?|(?:git\+)?https:\/\/github\.com\/x1051445024\/magpie-ua-switcher(?:\.git)?(?:#.*)?)$/.test(spec)) {
    return true
  }
  let target = spec
  if (spec.startsWith("file://")) {
    try {
      target = fileURLToPath(spec)
    } catch {
      return false
    }
  }
  try {
    const realTarget = fs.realpathSync(target)
    const realEntry = fs.realpathSync(path.join(pluginDir, "index.mjs"))
    if (process.platform === "win32") {
      return realTarget.toLowerCase() === pluginDir.toLowerCase() || realTarget.toLowerCase() === realEntry.toLowerCase()
    }
    return realTarget === pluginDir || realTarget === realEntry
  } catch {
    return false
  }
}

function persistedPagePort() {
  const listPath = path.join(path.dirname(PROVIDERS_PATH), "plugins.json")
  let raw
  try {
    raw = fs.readFileSync(listPath, "utf8")
  } catch {
    return { found: false, port: null, fileExists: false }
  }
  try {
    const entries = JSON.parse(raw).plugins
    if (!Array.isArray(entries)) return { found: false, port: null, fileExists: true }
    let pluginDir = PLUGIN_DIR
    try {
      pluginDir = fs.realpathSync(PLUGIN_DIR)
    } catch {}
    for (const entry of entries) {
      if (entry?.off || typeof entry?.spec !== "string") continue
      if (isOwnPluginSpec(entry.spec, pluginDir)) {
        return {
          found: true,
          port: validPort(entry.options?.port) ? entry.options.port : DEFAULT_PORT,
          fileExists: true,
        }
      }
    }
  } catch {}
  return { found: false, port: null, fileExists: true }
}

// ---- entry ------------------------------------------------------------------------

async function UASwitcherPlugin(input, options = {}) {
  const opts = options && typeof options === "object" ? options : {}
  const client = input?.client ?? input
  if (client?.app?.log) {
    appLog = (message, level) => {
      try {
        client.app.log({ level: level || "info", service: "ua-switcher", message: `ua-switcher: ${message}` })
      } catch {}
    }
  }
  useMagpieDir(input?.directory)
  refreshPaths()
  if (!process.env.UA_SWITCHER_CONFIG) {
    const from =
      adoptLegacy(CONFIG_PATH) ||
      adoptLegacy(VERSIONS_PATH) ||
      adoptLegacy(besideConfig("-userid.json"))
    if (from) note(`adopted existing config from ${from} into ${magpieDir()}`)
  }
  try {
    if (!fs.existsSync(CONFIG_PATH)) {
      fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true })
      const seed = typeof opts.profile === "string" ? opts.profile : "off"
      safeWriteJsonSync(CONFIG_PATH, normalize({ profile: seed }))
    }
    const cfg = loadCfg()
    if (!cfg.sessionIds?.codex || !cfg.sessionIds?.codexInstallation || !cfg.sessionIds?.opencode) {
      JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) // Preserve an unreadable config rather than overwrite it.
      saveCfg({
        sessionIds: {
          codex: cfg.sessionIds?.codex ?? CODEX_SESSION_ID,
          codexInstallation: cfg.sessionIds?.codexInstallation ?? CODEX_INSTALLATION_ID,
          opencode: cfg.sessionIds?.opencode ?? OPENCODE_SESSION_ID,
        },
      })
    }
  } catch (e) {
    note(`cannot write config: ${e?.message ?? e}`, "error")
  }
  try {
    const persisted = persistedPagePort()
    if (persisted.found) {
      if (persisted.port !== loadCfg().port) saveCfg({ port: persisted.port })
    } else if (!persisted.fileExists && validPort(opts.port)) {
      if (opts.port !== loadCfg().port) saveCfg({ port: opts.port })
    }
  } catch {}
  // 1.7.0 read `diagnose` from this file, through the gateway hook. The hook is
  // gone and the middleware cannot read files, so the switch now lives in the
  // plugin's options; say so once instead of letting the old setting go quiet.
  warnLegacyDiagnose(loadCfg())
  // Non-page CLI hosts receive a random service port from Magpie. They must
  // neither take over the canonical listener nor retarget native providers.
  if (validPort(opts.port) && opts.port !== loadCfg().port) {
    server = "auxiliary"
  } else {
    startServer()
    if (server === "external") {
      try {
        providersApply(loadCfg())
      } catch {}
    }
  }
  fetchLatestVersions().catch(() => {}) // stale-cache check; rewrites on change
  const hooks = { "chat.headers": chatHeaders }
  // self-check mode: declare a provider whose upstream is the local echo
  // server (echoserver.mjs), so the full gateway → host → chat.headers →
  // upstream chain can be verified against real traffic. Enabled by
  // "selfcheck": true in the config file; needs a plugin reload to apply.
  if (loadCfg().selfcheck && fs.existsSync(path.join(PLUGIN_DIR, "echoserver.mjs"))) {
    hooks.config = async (cfg) => {
      cfg.provider ??= {}
      cfg.provider["ua-echo"] = {
        name: "UA Echo（自检）",
        npm: "@ai-sdk/anthropic",
        api: "http://127.0.0.1:3427/v1",
        options: { baseURL: "http://127.0.0.1:3427/v1", apiKey: "ua-echo" },
        models: {
          "ua-echo/test": {
            id: "ua-echo/test",
            name: "ua-echo/test",
            reasoning: false,
            tool_call: true,
            attachment: false,
            modalities: { input: ["text"], output: ["text"] },
            limit: { context: 8192, output: 1024 },
            cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
          },
        },
      }
    }
    hooks.auth = {
      provider: "ua-echo",
      async loader() {
        return { baseURL: "http://127.0.0.1:3427/v1", apiKey: "ua-echo" }
      },
    }
  }
  return hooks
}

export const _internal = {
  readAsarPackageVersion,
  extractPiClaudeVersionFromTarball,
  stop,
  restoreNativeProviders: restoreNativeProvidersSync,
  persistedPagePort,
  isSameOriginRequest,
  embeddedFrameAncestors,
  resolvePresetDefault,
  deriveSiblingSuggestions,
}

export default { id: "ua-switcher", server: UASwitcherPlugin }
