/**
 * 多连接配置模型：归一化、增删改、凭据脱敏。
 *
 * 纯逻辑，不依赖 ioredis 或宿主 settings，便于单测。
 * 配置形态：Config.connections = [{ id, name, host, port, username, password,
 *   db, tls, connectTimeout, commandTimeout, maxRetriesPerRequest,
 *   readOnly, blockedCommands, allowedCommands }]
 */

import { DEFAULT_BLOCKED_COMMANDS, normalizeCommandList } from './redis-guard.js'

/**
 * 支持的数据库类型。目前只有 redis；后续接入 mysql / postgres 等
 * 时在 DB_TYPES 里登记并补对应适配层即可，UI 与配置模型已就绪。
 */
export const DB_TYPES = Object.freeze(['redis'])
export const DEFAULT_DB_TYPE = 'redis'

/** 归一化数据库类型：未知值一律回退 redis，避免脏配置进入运行时。 */
export function normalizeDbType(value) {
  return DB_TYPES.includes(value) ? value : DEFAULT_DB_TYPE
}

/**
 * 连接目录（虚拟分组）。
 *
 * 目录不是独立实体，而是「路径字符串」：连接用 group 字段记录自己所在目录，
 * Config.folders 记录所有目录路径（含空目录）。这样任意层级都是一样的字符串
 * 前缀关系，重命名/移动只需改写前缀，不需要维护父子 id 和环检测。
 *
 * 上限不是"只允许两层"，而是防止配置被无限撑大：12 层、每段 40 字、整路径 200 字。
 */
export const MAX_FOLDER_SEGMENTS = 12
export const MAX_FOLDER_NAME_LENGTH = 40
export const MAX_FOLDER_PATH_LENGTH = 200

/**
 * 宽松读取：任何脏值都不抛错，非法段直接丢弃。
 * 用于已保存配置的归一化——旧版本、手改配置、历史脏数据都不该让插件起不来。
 */
export function folderPathOf(value) {
  const raw = typeof value === 'string' ? value : String(value ?? '')
  const segments = raw
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment !== '' && segment !== '.' && segment !== '..')
  // 超限时按「从头保留」截断，保证父目录链仍然成立。
  return segments
    .slice(0, MAX_FOLDER_SEGMENTS)
    .map((segment) => segment.slice(0, MAX_FOLDER_NAME_LENGTH))
    .join('/')
    .slice(0, MAX_FOLDER_PATH_LENGTH)
}

/** 严格校验用户输入：返回规范化路径，非法时抛出可直接展示的错误。 */
export function normalizeFolderPath(value) {
  const raw = String(value ?? '').trim()
  if (raw === '') return ''
  const segments = raw.split('/').map((segment) => segment.trim()).filter((segment) => segment !== '')
  if (segments.length > MAX_FOLDER_SEGMENTS) throw new Error(`目录最多 ${MAX_FOLDER_SEGMENTS} 层`)
  for (const segment of segments) {
    if (segment === '.' || segment === '..') throw new Error('目录名不能是 . 或 ..')
    if (segment.length > MAX_FOLDER_NAME_LENGTH) throw new Error(`目录名不能超过 ${MAX_FOLDER_NAME_LENGTH} 个字符`)
  }
  const path = segments.join('/')
  if (path.length > MAX_FOLDER_PATH_LENGTH) throw new Error('目录路径过长')
  return path
}

/** 父目录；根目录返回 ''。 */
export function folderParent(path) {
  const value = folderPathOf(path)
  const index = value.lastIndexOf('/')
  return index === -1 ? '' : value.slice(0, index)
}

/** 祖先链（含自身），如 a/b/c → ['a', 'a/b', 'a/b/c']。 */
export function folderAncestors(path) {
  const value = folderPathOf(path)
  if (value === '') return []
  const result = []
  let current = ''
  for (const segment of value.split('/')) {
    current = current === '' ? segment : `${current}/${segment}`
    result.push(current)
  }
  return result
}

/**
 * 补齐所有祖先并去重排序：外部只登记叶子目录，树也能完整。
 * 目录列表永远按路径字典序返回，前端可直接渲染。
 */
export function expandFolderPaths(list = []) {
  const paths = new Set()
  for (const item of list ?? []) {
    for (const ancestor of folderAncestors(item)) paths.add(ancestor)
  }
  return [...paths].sort((a, b) => a.localeCompare(b, 'zh-CN'))
}

/** 单连接默认值。与 src/index.js 的 Schema 保持一致。 */
export const CONNECTION_DEFAULTS = Object.freeze({
  name: '',
  type: DEFAULT_DB_TYPE,
  // 目录路径：'' 表示根目录，'a/b/c' 表示多层目录，层数不限（受下面上限保护）。
  group: '',
  host: '127.0.0.1',
  port: 6379,
  username: '',
  db: 0,
  tls: false,
  connectTimeout: 5000,
  commandTimeout: 5000,
  maxRetriesPerRequest: 1,
  readOnly: true,
  blockedCommands: [...DEFAULT_BLOCKED_COMMANDS],
  allowedCommands: [],
})

/** 旧版单连接配置字段（Config.redis），用于迁移。 */
const LEGACY_FIELDS = [
  'host', 'port', 'username', 'password', 'db', 'tls',
  'connectTimeout', 'commandTimeout', 'maxRetriesPerRequest',
  'readOnly', 'blockedCommands', 'allowedCommands',
]

/**
 * 按数据库类型过滤连接列表。
 * 注意不用 normalizeDbType：那会把未支持的类型（如 mysql）回退成 redis，
 * 过滤「mysql」时反而把 redis 连接全捞出来。这里缺省视为 redis，
 * 其余一律严格匹配，保证过滤器行为可预期。
 */
export function connectionsOfType(connections = [], type = DEFAULT_DB_TYPE) {
  const target = type || DEFAULT_DB_TYPE
  return (connections ?? []).filter((c) => (c?.type ?? DEFAULT_DB_TYPE) === target)
}

/** 把 volatile 引用或普通值还原为普通值。 */
export function unwrap(node, fallback) {
  if (node !== null && typeof node === 'object' && typeof node.get === 'function') {
    const value = node.get()
    return value === undefined ? fallback : value
  }
  return node === undefined ? fallback : node
}

function num(value, fallback) {
  const n = Number(unwrap(value, fallback))
  return Number.isFinite(n) ? n : fallback
}

/**
 * 把一条原始连接记录归一化成完整、普通的配置对象。
 * @param {object} raw
 * @param {number} index 用于生成默认 id/name
 */
export function normalizeConnection(raw = {}, index = 0) {
  const item = raw && typeof raw === 'object' ? raw : {}
  const id = String(unwrap(item.id, '') || '') || `conn-${index + 1}`
  const name = String(unwrap(item.name, '') || '') || `连接 ${index + 1}`
  const blockedRaw = unwrap(item.blockedCommands, undefined)
  const allowedRaw = unwrap(item.allowedCommands, undefined)
  return {
    id,
    name,
    type: normalizeDbType(unwrap(item.type, DEFAULT_DB_TYPE)),
    group: folderPathOf(unwrap(item.group, '')),
    host: String(unwrap(item.host, CONNECTION_DEFAULTS.host) || CONNECTION_DEFAULTS.host),
    port: num(item.port, CONNECTION_DEFAULTS.port),
    username: String(unwrap(item.username, '') || ''),
    // 凭据引用名：指向凭据库中的密码记录。旧配置没有此字段，属正常缺省。
    credentialRef: String(unwrap(item.credentialRef, '') || ''),
    // password 缺省保留 undefined，表示未设置，绝不回传
    password: unwrap(item.password, undefined),
    db: num(item.db, 0),
    tls: unwrap(item.tls, false) === true,
    connectTimeout: num(item.connectTimeout, 5000),
    commandTimeout: num(item.commandTimeout, 5000),
    maxRetriesPerRequest: num(item.maxRetriesPerRequest, 1),
    readOnly: unwrap(item.readOnly, true) !== false,
    blockedCommands: normalizeCommandList(
      blockedRaw === undefined ? CONNECTION_DEFAULTS.blockedCommands : blockedRaw,
    ),
    allowedCommands: normalizeCommandList(allowedRaw ?? []),
  }
}

/**
 * 从插件 Config 快照生成连接列表。
 *
 * 只有**完全没有** connections 字段（0.3 之前的老 profile）才从旧版 redis
 * 单连接迁移一条默认连接。注意不能用「数组为空」作为迁移条件：用户把最后一个
 * 连接删掉后 connections 就是 `[]`，若仍走迁移，界面会提示「连接已删除」却又
 * 立刻冒出一条「默认连接」，看起来像删除失败。
 */
export function normalizeConnections(snapshot = {}) {
  const rawConnections = unwrap(snapshot.connections, undefined)
  if (Array.isArray(rawConnections)) {
    return rawConnections.map((item, i) => normalizeConnection(item, i))
  }
  // 迁移旧版 Config.redis
  const legacy = snapshot.redis && typeof snapshot.redis === 'object' ? snapshot.redis : {}
  const migrated = { id: 'default', name: '默认连接' }
  for (const key of LEGACY_FIELDS) {
    if (key in legacy) migrated[key] = legacy[key]
  }
  return [normalizeConnection(migrated, 0)]
}

/** 生成不重复的连接 id。 */
export function nextConnectionId(connections) {
  const taken = new Set((connections ?? []).map((c) => c?.id))
  let n = 1
  while (taken.has(`conn-${n}`)) n++
  return `conn-${n}`
}

/**
 * 连接列表的脱敏视图：去掉 password 原文，只保留是否已设置。
 *
 * @param {object[]} connections 已归一化的连接列表
 * @param {Set<string>|Iterable<string>} configuredIds 已确认设置了密码的连接 id
 *   （由凭据库判定；旧配置里仍带明文密码的连接也会被计入）
 */
export function toPublicConnections(connections = [], configuredIds = new Set()) {
  const configured = configuredIds instanceof Set
    ? configuredIds
    : new Set(configuredIds ?? [])
  return connections.map((c) => {
    const { password, ...rest } = c
    return {
      ...rest,
      passwordSet: (password !== undefined && password !== '') || configured.has(c.id),
    }
  })
}

/** 生成一条新连接的 ops（供桥 mutate 使用）。 */
export function buildAddOps(connection, index) {
  const ops = []
  for (const [key, value] of Object.entries(connection)) {
    if (key === 'password' && (value === undefined || value === '')) continue
    ops.push({ op: 'set', path: ['connections', String(index), key], value })
  }
  return ops
}
