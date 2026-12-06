#!/usr/bin/env node
/**
 * 双 registry 发布脚本
 *
 * 把插件发布到 npmjs 和 / 或 GitHub Packages，两边使用同一个 scoped 包名。
 *
 * 用法：
 *   node scripts/publish.mjs --npmjs            # 只发 npmjs
 *   node scripts/publish.mjs --github           # 只发 GitHub Packages
 *   node scripts/publish.mjs --all              # 两边都发（默认）
 *   node scripts/publish.mjs --all --dry-run    # 预演，不实际发布、不需要 token
 *
 * 认证（环境变量，不要写进仓库）：
 *   NPM_TOKEN      npmjs automation token
 *   GITHUB_TOKEN   GitHub PAT，需 write:packages 权限
 *
 * 用临时 npmrc 承载 token 与 registry 绑定，不改动仓库根 .npmrc。
 */

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const packageDir = resolve(here, '..', 'dsh-wall-mdb-manager')
const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'))

const argv = process.argv.slice(2)
const dryRun = argv.includes('--dry-run')
const targets = argv.includes('--npmjs')
  ? ['npmjs']
  : argv.includes('--github')
    ? ['github']
    : ['npmjs', 'github']

const scope = pkg.name.slice(0, pkg.name.indexOf('/') + 1)

const registries = {
  npmjs: {
    url: 'https://registry.npmjs.org/',
    tokenEnv: 'NPM_TOKEN',
    npmrc: (token) =>
      `registry=${registries.npmjs.url}\n//registry.npmjs.org/:_authToken=${token}\n`,
  },
  github: {
    url: 'https://npm.pkg.github.com/',
    tokenEnv: 'GITHUB_TOKEN',
    npmrc: (token) =>
      `${scope}:registry=${registries.github.url}\n//npm.pkg.github.com/:_authToken=${token}\n`,
  },
}

console.log(`包: ${pkg.name}@${pkg.version}`)
console.log(`目标: ${targets.join(', ')}${dryRun ? ' (dry-run)' : ''}\n`)

const tmp = mkdtempSync(join(tmpdir(), 'dsh-publish-'))
try {
  for (const target of targets) {
    const { url, tokenEnv, npmrc } = registries[target]
    const token = dryRun ? 'DRY_RUN_PLACEHOLDER' : process.env[tokenEnv]
    if (!token) {
      throw new Error(`缺少环境变量 ${tokenEnv}，无法发布到 ${target}`)
    }

    const npmrcPath = join(tmp, `.npmrc-${target}`)
    writeFileSync(npmrcPath, npmrc(token), { mode: 0o600 })

    const args = ['publish', '--registry', url, '--access', 'public']
    if (dryRun) args.push('--dry-run')
    console.log(`--- ${target}: npm ${args.join(' ')} ---`)
    execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
      cwd: packageDir,
      shell: process.platform === 'win32',
      stdio: 'inherit',
      env: { ...process.env, NPM_CONFIG_USERCONFIG: npmrcPath },
    })
  }
  console.log('\n发布完成。')
} catch (error) {
  console.error(`\n发布失败: ${error.message}`)
  process.exitCode = 1
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
