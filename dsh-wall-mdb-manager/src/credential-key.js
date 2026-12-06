/**
 * 凭据键（credential key）的构造与解析。
 *
 * DSH 凭据服务的 key 语法是 `<scope>/<id>`，两段各自必须匹配
 * `^[a-z][a-z0-9-]*$`（见 @deepseek-ai/dsh-credentials 的 KEY_SEGMENT_PATTERN）。
 * 这条语法不容纳 `@` 与 `/`，因此 npm 的 scoped 包名 `@sduwall/dsh-wall-mdb-manager`
 * 无法原样充当 scope。
 *
 * 这里把 scoped 包名编码成一个合法的 scope 段，并保留可反解性：
 *
 *   npm 包名        @sduwall/dsh-wall-mdb-manager
 *   scope 段        sduwall--dsh-wall-mdb-manager
 *   凭据 key        sduwall--dsh-wall-mdb-manager/<连接 id>
 *
 * 分隔符取双连字符 `--`，原因是唯一同时满足两个约束的选择：
 *   1. 合法：`-` 在字符集内，`--` 自然也合法；
 *   2. 无歧义：npm scope 本身不含 `--`，所以从右往左找最后一个 `--`
 *      必定是 scope 与包名之间的边界，不会被包名内部的连字符误导。
 *
 * 相比之下单连字符无法定位边界（包名自身就含 `-`），点号与下划线则直接违反字符集。
 *
 * 纯函数实现，不依赖宿主服务，便于单测。
 */

/** 本插件的 npm scoped 包名。 */
export const PLUGIN_PACKAGE = '@sduwall/dsh-wall-mdb-manager'

/** scope 段与包名之间的分隔符。 */
export const SCOPE_SEPARATOR = '--'

/**
 * 凭据 key 的 id 段（连接标识）允许的字符集，与 scope 段同源。
 * @see @deepseek-ai/dsh-credentials 的 KEY_SEGMENT_PATTERN
 */
const KEY_SEGMENT_PATTERN = /^[a-z][a-z0-9-]*$/

/** scope 段：sduwall--dsh-wall-mdb-manager。 */
export const CREDENTIAL_SCOPE = `${PLUGIN_PACKAGE.slice(1).replace('/', SCOPE_SEPARATOR)}`

/** 本插件占用记录的前缀，用于在凭据库里枚举自己的记录。 */
export const CREDENTIAL_SCOPE_PREFIX = `${CREDENTIAL_SCOPE}/`

/** 判断一段是否满足凭据 key 的段语法。 */
export function isValidKeySegment(segment) {
  return typeof segment === 'string' && KEY_SEGMENT_PATTERN.test(segment)
}

/**
 * 把连接 id 归一化成合法的凭据 key id 段。
 *
 * 连接 id 由前端生成（`conn-<时间戳>`），本身合法；但界面允许用户自定义，
 * 可能出现大写字母、下划线等非法字符。归一化规则：
 *   - 小写化；
 *   - 非法字符替换为单个连字符；
 *   - 去掉首尾连字符；
 *   - 空结果回退为 `conn`。
 *
 * 归一化后若与既有连接的 id 冲突，由调用方另行处理（本模块只保证语法合法）。
 */
export function normalizeCredentialId(connectionId) {
  const raw = String(connectionId ?? '').trim().toLowerCase()
  const cleaned = raw.replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
  if (cleaned === '') return 'conn'
  // 段必须以字母开头；纯数字前缀补一个字母头。
  return /^[a-z]/.test(cleaned) ? cleaned : `c-${cleaned}`
}

/**
 * 构造某条连接的凭据 key。
 * @param {string} connectionId 连接标识
 * @returns {string} `<scope>/<id>` 形态的凭据 key
 */
export function credentialKeyFor(connectionId) {
  return `${CREDENTIAL_SCOPE}/${normalizeCredentialId(connectionId)}`
}

/**
 * 反解凭据 key 的 scope 段，还原 npm scoped 包名。
 *
 * 用于把凭据库里的记录映射回所有者：`sduwall--dsh-wall-mdb-manager` → `@sduwall/dsh-wall-mdb-manager`。
 * 段里不含分隔符时返回 null（无法还原）。
 */
export function decodeScope(scope) {
  const raw = String(scope ?? '')
  const at = raw.lastIndexOf(SCOPE_SEPARATOR)
  if (at <= 0) return null
  const scoped = raw.slice(0, at)
  const name = raw.slice(at + SCOPE_SEPARATOR.length)
  if (scoped === '' || name === '') return null
  return { scoped, name, package: `@${scoped}/${name}` }
}

/**
 * 解析凭据 key，取出 scope 与 id 两段。
 * @returns {{scope: string, id: string} | null}
 */
export function parseCredentialKey(key) {
  const raw = String(key ?? '')
  const at = raw.indexOf('/')
  if (at <= 0 || at === raw.length - 1) return null
  return { scope: raw.slice(0, at), id: raw.slice(at + 1) }
}

/**
 * 判断某个凭据 key 是否属于本插件。
 * 凭据库是全局共享的，别人的记录不能被本插件读写。
 */
export function isOwnCredentialKey(key) {
  return String(key ?? '').startsWith(CREDENTIAL_SCOPE_PREFIX)
}
