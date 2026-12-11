#!/usr/bin/env node
/**
 * dsh-check-env —— monorepo 共享的「依赖版本真机验证器」。
 *
 * 目的：package.json 里 peerDependencies 声明的版本范围，不能只靠手写——
 * 本脚本把声明范围内的每个已发布版本真实 npm install 到共享缓存目录
 * dsh-check-env/，然后动态 import，用真实导出符号 + 原型方法签名判定它属于
 * 哪个 settings/cordis 世代，核对插件的探测逻辑能否正确识别、契约是否吻合。
 *
 * 与「静态扫源码」的区别：这里跑的是 registry 上真实发布的 tgz，能被 npm
 * 正常安装、能被 Node 真实 import，才算「真机可用」。源码正则看不出的导出
 * 形状变化（如 0.1.7 删除 installSection、0.2.x 改 configure 签名）这里会即时暴露。
 *
 * 共享性：dsh-check-env/ 在 monorepo 根目录，由所有 dsh-* 插件共用——
 * 同一版本的缓存只装一次，state.json 记录逐版本结果，新增插件直接复用。
 * 该目录已加入 .gitignore，不进版本库，只做本地/CI 验证缓存。
 *
 * 用法：
 *   node scripts/verify-dsh-env.mjs            # 验证所有插件、所有 peer 范围
 *   node scripts/verify-dsh-env.mjs --all      # 忽略 state 缓存，全量重验
 *   node scripts/verify-dsh-env.mjs --json     # 机器可读输出（供 CI/文档引用）
 *   node scripts/verify-dsh-env.mjs --pkg @deepseek-ai/dsh-settings   # 只验某包
 *
 * 环境变量：
 *   DSH_CHECK_ENV_DIR  覆盖缓存目录（默认 <root>/dsh-check-env）
 *   DSH_REGISTRY       覆盖 registry（默认 https://registry.npmjs.org/）
 *
 * 退出码：0=全部兼容；1=发现不兼容版本；2=网络/环境错误（结论不确定）
 */

import { createRequire } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileP = promisify(execFile)
const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CACHE = process.env.DSH_CHECK_ENV_DIR
  ? path.resolve(process.env.DSH_CHECK_ENV_DIR)
  : path.join(ROOT, 'dsh-check-env')
const PKGS_DIR = path.join(CACHE, 'pkgs')
const STATE_PATH = path.join(CACHE, 'state.json')
const REGISTRY = process.env.DSH_REGISTRY || 'https://registry.npmjs.org/'
const FORCE_ALL = process.argv.includes('--all')
const JSON_OUT = process.argv.includes('--json')
const PKG_FILTER = (() => {
  const i = process.argv.indexOf('--pkg')
  return i >= 0 ? process.argv[i + 1] : null
})()

/** 从本机 npm 内置目录加载 semver，避免为验证工具引入运行时依赖 */
function loadSemver() {
  try { return require('semver') } catch { /* 继续找内置 */ }
  const nodeDir = path.dirname(process.execPath) // .../node/versions/<ver>
  const candidates = [
    path.join(nodeDir, 'node_modules', 'npm', 'node_modules', 'semver'),
    path.join(nodeDir, 'lib', 'node_modules', 'npm', 'node_modules', 'semver'),
    path.join(nodeDir, '..', 'current', 'node_modules', 'npm', 'node_modules', 'semver'),
  ]
  // process.config.variables.node_prefix 是权威的 node 安装根
  const prefix = process.config?.variables?.node_prefix
  if (prefix) {
    candidates.push(path.join(prefix, 'node_modules', 'npm', 'node_modules', 'semver'))
    candidates.push(path.join(prefix, 'lib', 'node_modules', 'npm', 'node_modules', 'semver'))
  }
  for (const c of candidates) {
    try { return require(c) } catch { /* next */ }
  }
  throw new Error('找不到 semver 模块：请 npm i -D semver 或使用内置 npm 的 Node')
}
const semver = loadSemver()

// ---------------------------------------------------------------------------
// 世代契约定义：从实际 DSH 生态演化史归纳，与插件 src/index.js 的探测保持一致
// ---------------------------------------------------------------------------
const VOLATILE_GEN_FLOOR = '0.1.7-alpha.1' // installSection 被删除的分界

/**
 * 依据真实导出的原型方法判定 dsh-settings 世代。
 * @returns {{generation: string, contract: object, reasons: string[], ok: boolean}}
 */
function evaluateSettings(mod, version) {
  const reasons = []
  const S = mod.Settings || mod.default
  const proto = S && S.prototype ? S.prototype : {}
  const arity = (k) => (typeof proto[k] === 'function' ? proto[k].length : null)
  const contract = {
    exportKeys: Object.keys(mod).sort(),
    hasInstallSettingsSection: typeof mod.installSettingsSection === 'function',
    hasSettingsNamespace: typeof mod.settingsNamespace === 'function',
    installSection: arity('installSection'),
    register: arity('register'),
    configure: arity('configure'),
    describe: arity('describe'),
    mutate: arity('mutate'),
  }

  const expected = semver.gte(version, VOLATILE_GEN_FLOOR)
    ? 'volatile-config'
    : 'install-section'

  // 与 src/index.js:detectSettingsApi 完全同构的判定
  let detected = 'unknown'
  if (contract.installSection !== null) detected = 'install-section'
  else if (contract.register !== null && contract.hasInstallSettingsSection) detected = 'install-section'
  else if (contract.configure !== null) detected = 'volatile-config'

  if (detected === 'unknown') {
    reasons.push('插件探测会返回 unknown：既无 installSection/register，也无 configure')
  } else if (detected !== expected) {
    reasons.push(`世代漂移：按版本应为 ${expected}，真实导出被识别为 ${detected}`)
  }

  if (detected === 'install-section' || expected === 'install-section') {
    if (contract.installSection !== 5 && !contract.hasInstallSettingsSection) {
      reasons.push(`旧世代需 installSection(owner,ns,schema,entry,hooks) 或顶层 installSettingsSection，实测 installSection=${contract.installSection} helper=${contract.hasInstallSettingsSection}`)
    }
    if (contract.register !== 3 && !contract.hasInstallSettingsSection) {
      reasons.push(`旧世代需 register(ns,schema,scope) 或顶层 helper，实测 register=${contract.register}`)
    }
  }
  if (detected === 'volatile-config' || expected === 'volatile-config') {
    if (contract.installSection !== null) reasons.push(`新世代 installSection 应已删除，实测 arity=${contract.installSection}`)
    if (contract.configure !== 1) reasons.push(`configure(presentation,owner?) 期望 arity 1，实测 ${contract.configure}`)
    if (contract.describe !== 1) reasons.push(`describe(options) 期望 arity 1，实测 ${contract.describe}`)
    if (contract.mutate !== 3) reasons.push(`mutate(ns,ops,expectedRevision) 期望 arity 3，实测 ${contract.mutate}`)
  }
  return { generation: detected, expectedGen: expected, contract, reasons, ok: reasons.length === 0 }
}

/**
 * cordis 世代：插件依赖注入式 API（plugin/inject/provide/get/effect/on/emit），
 * 这些需要从真实 Context 实例上探测（原型上只有基础方法，其余靠 mixin 挂载）。
 */
function evaluateCordis(mod) {
  const reasons = []
  const Ctx = mod.Context
  const contract = { exportKeys: Object.keys(mod).sort(), hasContext: typeof Ctx === 'function', methods: {} }
  if (!contract.hasContext) {
    reasons.push('导出缺少 Context 构造器')
    return { generation: 'cordis', contract, reasons, ok: false }
  }
  let ctx
  try { ctx = new Ctx() } catch (e) {
    reasons.push(`Context 无法实例化：${e.message}`)
    return { generation: 'cordis', contract, reasons, ok: false }
  }
  const required = ['plugin', 'inject', 'provide', 'get', 'effect', 'on', 'emit']
  for (const k of required) {
    contract.methods[k] = typeof ctx[k] === 'function'
    if (!contract.methods[k]) reasons.push(`Context 缺少方法 ${k}()`)
  }
  return { generation: 'cordis', contract, reasons, ok: reasons.length === 0 }
}

const EVALUATORS = {
  '@deepseek-ai/dsh-settings': evaluateSettings,
  '@deepseek-ai/cordis': evaluateCordis,
}

// ---------------------------------------------------------------------------
// 发现：扫描所有 dsh-* 插件的 peerDependencies，聚合成「包 -> 版本集合」
// ---------------------------------------------------------------------------
async function discoverPeers() {
  const entries = await fs.readdir(ROOT, { withFileTypes: true })
  const dirs = entries.filter((e) => e.isDirectory() && e.name.startsWith('dsh-')).map((e) => e.name)
  const targets = new Map() // pkg -> { ranges: Set, plugins: Set }
  for (const dir of dirs) {
    const pj = path.join(ROOT, dir, 'package.json')
    let json
    try { json = JSON.parse(await fs.readFile(pj, 'utf8')) } catch { continue }
    for (const [pkg, range] of Object.entries(json.peerDependencies || {})) {
      if (!pkg.startsWith('@deepseek-ai/')) continue
      // --pkg 只过滤待验目标，不能过滤同伴 peer：dsh-settings 的真实入口依赖
      // cordis，否则单包验证会因沙箱缺少 cordis 产生伪不兼容结果。
      if (!targets.has(pkg)) targets.set(pkg, { ranges: new Set(), plugins: new Set() })
      targets.get(pkg).ranges.add(range)
      targets.get(pkg).plugins.add(json.name)
    }
  }
  return targets
}

async function fetchJSON(url, attempts = 3) {
  let last
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return await res.json()
    } catch (e) {
      last = e
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, 500 * (i + 1)))
    }
  }
  throw last
}

/** 版本是否落在任一声明范围内（prerelease 必须 includePrerelease，否则漏验） */
function inRanges(version, ranges) {
  for (const r of ranges) {
    if (semver.satisfies(version, r, { includePrerelease: true })) return r
  }
  return null
}

/**
 * 把一个版本装进共享缓存并真实 import。
 * @param companions 同伴 peer 包（如 dsh-settings 依赖 cordis）——必须一起装进沙箱，
 *   否则 lib/index.js 里的 `import '@deepseek-ai/cordis'` 会在真机 import 时抛 MODULE_NOT_FOUND。
 *   用 --legacy-peer-deps 装主包会跳过 peer 自动安装，所以这里显式带上。
 */
async function installAndLoad(pkg, version, companions = []) {
  const safe = pkg.replace(/[\/@]/g, '_')
  const dir = path.join(PKGS_DIR, `${safe}@${version}`)
  const pkgJson = path.join(dir, 'node_modules', pkg, 'package.json')
  let installedNow = false
  try {
    await fs.access(pkgJson)
  } catch {
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'dsh-check-env-sandbox', private: true, version: '1.0.0' }, null, 2),
      'utf8',
    )
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    await execFileP(
      npmBin,
      ['install', `${pkg}@${version}`, ...companions, '--registry=' + REGISTRY, '--legacy-peer-deps',
        '--ignore-scripts', '--no-save', '--no-audit', '--no-fund'],
      { cwd: dir, shell: process.platform === 'win32', timeout: 180000, maxBuffer: 8 * 1024 * 1024 },
    )
    installedNow = true
  }
  const pkgRoot = path.dirname(pkgJson)
  // 入口：优先 lib/index.js（DSH 生态约定），再退到 package.json 的 main/exports
  let entry = path.join(pkgRoot, 'lib', 'index.js')
  try { await fs.access(entry) } catch {
    const meta = JSON.parse(await fs.readFile(pkgJson, 'utf8'))
    entry = path.join(pkgRoot, meta.main || 'index.js')
  }
  const mod = await import(pathToFileURL(entry).href)
  const installedVersion = JSON.parse(await fs.readFile(pkgJson, 'utf8')).version
  return { mod, installedVersion, dir: path.relative(ROOT, dir), installedNow }
}

async function loadState() {
  try { return JSON.parse(await fs.readFile(STATE_PATH, 'utf8')) } catch {
    return { schema: 1, lastRun: null, verified: {}, incompatible: [] }
  }
}
async function saveState(state) {
  await fs.mkdir(CACHE, { recursive: true })
  const tmp = STATE_PATH + '.tmp'
  await fs.writeFile(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8')
  await fs.rename(tmp, STATE_PATH)
}

async function pool(items, size, worker) {
  const out = new Array(items.length)
  let i = 0
  async function run() {
    while (i < items.length) {
      const idx = i++
      out[idx] = await worker(items[idx], idx)
    }
  }
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, run))
  return out
}

async function main() {
  const t0 = Date.now()
  const targets = await discoverPeers()
  if (targets.size === 0) {
    console.error('未发现任何 dsh-* 插件的 @deepseek-ai peerDependencies')
    process.exit(2)
  }

  // 1) 拉取每个包的全量版本，筛出落在声明范围内的（含 prerelease）
  const todo = []
  const registryErrors = []
  /** pkg -> 范围内最高稳定版（作为其他包沙箱里的同伴 peer） */
  const companionVersion = new Map()
  for (const [pkg, info] of targets) {
    let versions
    try {
      const meta = await fetchJSON(REGISTRY + encodeURIComponent(pkg))
      versions = Object.keys(meta.versions)
    } catch (e) {
      registryErrors.push(`${pkg}: ${e.message}`)
      continue
    }
    const inScope = versions.filter((v) => inRanges(v, info.ranges))
    if (inScope.length) {
      // 优先最高稳定版，没有则取最高版
      const stable = inScope.filter((v) => semver.prerelease(v) === null)
      companionVersion.set(pkg, stable.length ? semver.maxSatisfying(stable, '*') : inScope.sort(semver.rcompare)[0])
    }
    for (const v of inScope) {
      if (PKG_FILTER && pkg !== PKG_FILTER) continue
      todo.push({ pkg, version: v, range: inRanges(v, info.ranges), plugins: [...info.plugins] })
    }
  }
  if (registryErrors.length) {
    console.error('registry 拉取失败：' + registryErrors.join('; '))
    process.exit(2)
  }

  const state = await loadState()
  const check = (t) => `${t.pkg}@${t.version}`
  // 已标记为不兼容的版本必须重跑：失败可能源于网络抖动等偶发因素，
  // 只有重试成功才能确认它真的不兼容，否则陈旧的失败记录会一直误报。
  const incompatibleKeys = new Set((state.incompatible || []).map((x) => x.key))
  const need = FORCE_ALL
    ? todo
    : todo.filter((t) => !state.verified[check(t)]?.ok || incompatibleKeys.has(check(t)))

  if (!JSON_OUT) {
    console.log('dsh-check-env 共享真机验证器')
    console.log('缓存目录：' + path.relative(ROOT, CACHE))
    console.log('发现 ' + targets.size + ' 个 @deepseek-ai peer 包，范围内版本 ' + todo.length + ' 个，本次验证 ' + need.length + ' 个')
    console.log('插件声明范围：')
    for (const [pkg, info] of targets) {
      console.log(`  ${pkg}: ${[...info.ranges].join(' | ')}  (${[...info.plugins].join(', ')})`)
    }
    console.log('')
  }

  // 2) 真机装包 + import + 契约判定
  const results = await pool(need, 4, async (t) => {
    try {
      const companions = [...companionVersion]
        .filter(([p]) => p !== t.pkg)
        .map(([p, v]) => `${p}@${v}`)
      const { mod, installedVersion, dir, installedNow } = await installAndLoad(t.pkg, t.version, companions)
      const evaluator = EVALUATORS[t.pkg]
      const verdict = evaluator
        ? evaluator(mod, t.version)
        : { generation: 'opaque', contract: { exportKeys: Object.keys(mod).sort() }, reasons: [], ok: Object.keys(mod).length > 0 }
      if (!verdict.ok && Object.keys(mod).length === 0) verdict.reasons.push('包无任何导出')
      return { ...t, installedVersion, dir, installedNow, ...verdict }
    } catch (e) {
      return { ...t, ok: false, generation: 'ERROR', reasons: [`真机加载失败：${e.message}`], contract: {} }
    }
  })

  // 3) 合并缓存、更新 state
  const byKey = new Map()
  for (const t of todo) byKey.set(check(t), t)
  for (const r of results) {
    if (r.ok) {
      state.verified[check(r)] = {
        generation: r.generation, expectedGen: r.expectedGen || null,
        contract: r.contract, dir: r.dir, plugins: r.plugins, at: new Date().toISOString(),
      }
      // 验证通过时必须清掉历史遗留的不兼容记录。
      // 之前只在失败分支清理，导致一次网络抖动留下的失败记录会永久滞留，
      // 使后续每次运行都误报「发现不兼容版本」，即使该版本早已验证通过。
      state.incompatible = (state.incompatible || []).filter((x) => x.key !== check(r))
    } else {
      state.incompatible = (state.incompatible || []).filter((x) => x.key !== check(r))
      state.incompatible.push({ key: check(r), version: r.version, pkg: r.pkg, reasons: r.reasons, at: new Date().toISOString() })
    }
  }
  state.lastRun = new Date().toISOString()
  await saveState(state)

  const report = {
    startedAt: new Date(t0).toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - t0,
    cacheDir: path.relative(ROOT, CACHE),
    targets: Object.fromEntries([...targets].map(([k, v]) => [k, { ranges: [...v.ranges], plugins: [...v.plugins] }])),
    verifiedThisRun: results.map((r) => ({
      pkg: r.pkg, version: r.version, ok: r.ok, generation: r.generation,
      expectedGen: r.expectedGen || null, installedNow: !!r.installedNow, reasons: r.reasons,
    })),
    incompatible: state.incompatible,
    allOk: results.every((r) => r.ok) && (state.incompatible || []).length === 0,
  }

  if (JSON_OUT) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    if (need.length) {
      console.log('── 本次真机结果（真实 npm install + import + 契约探测）')
      for (const r of results) {
        const gen = (r.generation || 'ERROR').padEnd(15)
        console.log(`  ${r.pkg.replace('@deepseek-ai/', '').padEnd(16)} ${r.version.padEnd(16)} ${gen} ${r.ok ? 'OK' : 'FAIL'}${r.installedNow ? '  (新装)' : ''}`)
        if (!r.ok) for (const reason of r.reasons) console.log(`      - ${reason}`)
      }
      console.log('')
    }
    console.log(`缓存累计 ${Object.keys(state.verified).length} 个已验证版本；目录 ${path.relative(ROOT, CACHE)}`)
    if (report.allOk) {
      console.log(`✓ 全部 ${todo.length} 个 peer 范围内版本真机兼容，插件探测逻辑与真实契约一致。`)
    } else {
      console.log(`✗ 发现 ${state.incompatible.length} 个不兼容版本，需修插件探测逻辑或收紧 peer 范围。`)
    }
  }

  process.exit(report.allOk ? 0 : 1)
}

main().catch((e) => {
  console.error('verify-dsh-env 异常：', e)
  process.exit(2)
})
