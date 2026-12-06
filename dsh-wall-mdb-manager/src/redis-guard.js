/**
 * Redis 命令安全网关（纯逻辑，不依赖 ioredis）。
 *
 * 职责是回答一个问题：给定当前安全策略，这条命令能不能执行。
 * 把它做成纯函数有两个好处：
 * 1. 宿主服务和连接测试共用同一套判定，不会出现「测试能连、实际被拒」的偏差；
 * 2. 可以在没有 Redis 的环境里完整测试只读、黑名单与白名单行为。
 */

/** 默认高危指令。用户可以在界面上增删，但删掉后风险由用户自行承担。 */
export const DEFAULT_BLOCKED_COMMANDS = Object.freeze([
  'FLUSHALL',
  'FLUSHDB',
  'SHUTDOWN',
  'DEBUG',
  'SCRIPT FLUSH',
  'SCRIPT KILL',
  'CONFIG SET',
  'CONFIG REWRITE',
  'SLAVEOF',
  'REPLICAOF',
  'MIGRATE',
  'RESTORE',
  'SELECT',
  'SWAPDB',
  'KEYS',
])

/** 只读模式下允许的命令。写命令一律不在此列，包括带副作用的管理命令。 */
export const READ_COMMANDS = Object.freeze(
  new Set([
    'PING',
    'ECHO',
    'GET',
    'MGET',
    'STRLEN',
    'GETRANGE',
    'TYPE',
    'EXISTS',
    'TTL',
    'PTTL',
    'EXPIRETIME',
    'PEXPIRETIME',
    'HGET',
    'HMGET',
    'HGETALL',
    'HKEYS',
    'HVALS',
    'HLEN',
    'HEXISTS',
    'HSTRLEN',
    'LRANGE',
    'LLEN',
    'LINDEX',
    'SMEMBERS',
    'SISMEMBER',
    'SCARD',
    'SRANDMEMBER',
    'ZRANGE',
    'ZREVRANGE',
    'ZRANGEBYSCORE',
    'ZREVRANGEBYSCORE',
    'ZCARD',
    'ZCOUNT',
    'ZSCORE',
    'ZRANK',
    'ZREVRANK',
    'ZLEXCOUNT',
    'ZRANGEBYLEX',
    'ZREVRANGEBYLEX',
    'SCAN',
    'HSCAN',
    'SSCAN',
    'ZSCAN',
    'DBSIZE',
    'INFO',
    'RANDOMKEY',
  ]),
)

/** 这些命令的语义由子命令决定， therefore 需要把子命令并进身份一起匹配。 */
const SUBCOMMAND_COMMANDS = new Set([
  'CONFIG',
  'SCRIPT',
  'CLUSTER',
  'DEBUG',
  'CLIENT',
  'MEMORY',
  'OBJECT',
  'XINFO',
  'PUBSUB',
  'COMMAND',
  'ACL',
  'LATENCY',
])

/**
 * 把用户填写的命令列表规范化为大写去重数组。
 * 接受数组，也接受以逗号 / 换行分隔的字符串（便于界面里直接粘一串）。
 */
export function normalizeCommandList(value) {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[\n,;]+/)
      : []
  const seen = new Set()
  const result = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const text = item.trim().toUpperCase().replace(/\s+/g, ' ')
    if (text === '' || seen.has(text)) continue
    seen.add(text)
    result.push(text)
  }
  return result
}

/**
 * 解析命令身份。
 *
 * 支持两种写法：
 * - `execute('CONFIG SET', ['maxmemory', '1gb'])`
 * - `execute('CONFIG', ['SET', 'maxmemory', '1gb'])`
 * 两者都归一到 key=`CONFIG SET`，避免用户用连写形式绕过黑名单。
 */
export function commandIdentity(command, args = []) {
  if (typeof command !== 'string') return null
  const tokens = command.trim().toUpperCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return null
  const base = tokens[0]
  const inlineSub = tokens.length > 1 ? tokens.slice(1).join(' ') : undefined
  const argSub = Array.isArray(args) && typeof args[0] === 'string' ? args[0].trim().toUpperCase() : undefined
  const sub = SUBCOMMAND_COMMANDS.has(base) ? (inlineSub ?? argSub) : undefined
  return { base, sub, key: sub === undefined ? base : `${base} ${sub}` }
}

/**
 * 按策略判定一条命令是否可执行。
 *
 * @param {string} command 命令名
 * @param {unknown[]} args 参数数组
 * @param {{ readOnly?: boolean, blockedCommands?: string[], allowedCommands?: string[] }} policy
 * @returns {{ allowed: boolean, reason?: string, key?: string }}
 */
export function decideRedisCommand(command, args = [], policy = {}) {
  const identity = commandIdentity(command, args)
  if (identity === null) return { allowed: false, reason: '命令不能为空' }

  const blocked = normalizeCommandList(policy.blockedCommands)
  const allowed = normalizeCommandList(policy.allowedCommands)
  const readOnly = policy.readOnly !== false

  // 白名单非空时是「只允许这些」；命中白名单之后仍要过黑名单与只读两道闸，
  // 因此把误填进白名单的高危指令挡在外面。
  if (allowed.length > 0 && !allowed.includes(identity.base) && !allowed.includes(identity.key)) {
    return {
      allowed: false,
      reason: `命令 ${identity.key} 不在白名单中`,
      key: identity.key,
    }
  }
  if (blocked.includes(identity.base) || blocked.includes(identity.key)) {
    return {
      allowed: false,
      reason: `命令 ${identity.key} 属于高危指令，已被黑名单拒绝`,
      key: identity.key,
    }
  }
  if (readOnly && !READ_COMMANDS.has(identity.base)) {
    return {
      allowed: false,
      reason: `只读模式已开启，禁止执行写命令 ${identity.key}`,
      key: identity.key,
    }
  }
  return { allowed: true, key: identity.key }
}
