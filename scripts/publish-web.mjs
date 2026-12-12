#!/usr/bin/env node
/**
 * 通过 npm Web 认证（浏览器登录）发布插件到 npmjs。
 *
 * 与 publish.mjs 的区别：不需要 NPM_TOKEN 环境变量，改用 `npm login --auth-type=web`
 * 打开浏览器完成认证，适合只能走浏览器登录、拿不到 automation token 的场景。
 *
 * 用法（在仓库根目录执行）：
 *   node scripts/publish-web.mjs              # 登录（如未登录）+ 发布 + 验证
 *   node scripts/publish-web.mjs --check-only # 只检查登录状态与版本，不发布
 *   node scripts/publish-web.mjs --login-only # 只做浏览器登录并确认身份，不发布
 *
 * 认证信息写进 npm 的用户配置（默认 ~/.npmrc），不会写进仓库。
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const rootDir = resolve(here, '..')
const packageDir = resolve(rootDir, 'dsh-wall-mdb-manager')
const REGISTRY = 'https://registry.npmjs.org/'

const argv = process.argv.slice(2)
const checkOnly = argv.includes('--check-only')
const loginOnly = argv.includes('--login-only')

const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm'

/** 同步等待指定毫秒（用于轮询发布结果，避免引入异步流程改动）。 */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** 执行 npm 命令，返回 stdout；失败时抛错。 */
function runNpm(args, opts = {}) {
  return execFileSync(npmBin, [...args, '--registry', REGISTRY], {
    cwd: opts.cwd ?? rootDir,
    shell: process.platform === 'win32',
    encoding: 'utf8',
    stdio: opts.stdio ?? ['ignore', 'pipe', 'pipe'],
  })
}

/** 交互式命令（登录），透传 stdin/stdout 让浏览器认证可用。 */
function runNpmInteractive(args, opts = {}) {
  const r = spawnSync(npmBin, [...args, '--registry', REGISTRY], {
    cwd: opts.cwd ?? rootDir,
    shell: process.platform === 'win32',
    stdio: 'inherit',
  })
  if (r.status !== 0) throw new Error(`命令失败（退出码 ${r.status}）: npm ${args.join(' ')}`)
}

function readPackage() {
  return JSON.parse(
    execFileSync('node', ['-e', "console.log(JSON.stringify(require('./package.json')))"],
      { cwd: packageDir, encoding: 'utf8', shell: process.platform === 'win32' }),
  )
}

console.log(`目标 registry: ${REGISTRY}`)
const pkg = readPackage()
const name = pkg.name
const version = pkg.version
console.log(`包: ${name}@${version}\n`)

try {
  // 1. 检查登录状态
  let who = ''
  try {
    who = runNpm(['whoami']).trim()
    console.log(`已登录为: ${who}`)
  } catch {
    console.log('当前未登录，需要浏览器认证。')
    if (checkOnly) throw new Error('未登录（--check-only 模式不执行登录）')
    console.log('即将打开浏览器进行 npm Web 认证，请在浏览器中完成登录。\n')
    runNpmInteractive(['login', '--auth-type=web'])
    who = runNpm(['whoami']).trim()
    console.log(`\n登录成功: ${who}`)
  }

  if (loginOnly) {
    console.log('\n（--login-only：仅登录，不发布）')
  } else {
    // 2. 检查该版本是否已发布（避免重复发布报错）
    let published = false
    try {
      const existing = runNpm(['view', `${name}@${version}`, 'version', '--prefer-online']).trim()
      if (existing) published = true
    } catch {
      // npm view 对不存在的版本会报错，属正常情况
    }
    if (published) {
      throw new Error(`${name}@${version} 在 npmjs 上已存在，跳过发布（版本不可复用）`)
    }
    console.log(`${name}@${version} 尚未发布，可以发布。`)

    if (checkOnly) {
      console.log('\n（--check-only：仅检查，不发布）')
    } else {
      // 3. 发布
      console.log('\n开始发布...')
      runNpm(['publish', '--access', 'public'], { cwd: packageDir, stdio: 'inherit' })

      // 4. 验证
      // npm 发布返回 202 后是异步处理，包需数分钟才对所有查询可见；
      // 且 npm view 默认走缓存，刚发布的版本可能查不到。这里强制在线并轮询重试，
      // 避免把「发布成功但尚未同步」误报成失败（误报会诱导重复发布）。
      console.log('\n验证发布结果（npm 异步处理，可能需要几分钟）...')
      let live = ''
      const attempts = 18 // 最多约 3 分钟
      for (let i = 1; i <= attempts; i++) {
        try {
          live = runNpm(['view', `${name}@${version}`, 'version', '--prefer-online']).trim()
          if (live) break
        } catch {
          // 尚未可见，继续等待
        }
        if (i < attempts) {
          console.log(`  第 ${i} 次查询暂不可见，10 秒后重试...`)
          sleepSync(10_000)
        }
      }
      if (!live) {
        throw new Error(
          `发布已提交，但等待约 3 分钟后仍查不到 ${name}@${version}；` +
          '请稍后手动确认，不要重复执行发布。',
        )
      }
      console.log(`npmjs 上现可查到: ${name}@${live}`)
    }
  }
  console.log('\n完成。')
} catch (error) {
  console.error(`\n失败: ${error.message}`)
  process.exitCode = 1
}
