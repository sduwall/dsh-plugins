/**
 * Redis 命令目录与语法校验（纯逻辑）。
 *
 * 两个用途：
 * 1. 工作台输入框的联想提示——前端从 /commands 路由拿到同一份 catalog；
 * 2. 执行前的语法闸门——拦住拼写错误和参数个数不对的命令，避免误执行。
 *
 * 安全定位：这里的语法校验只是「防手误」的 UX 层，绝不能替代服务端网关
 * （redis-guard.decideRedisCommand）。execute() 会先过语法闸门，再过安全网关，
 * 两道都在服务端，前端禁用按钮仅供提示。
 */

/** maxArgs=null 表示参数个数不限。 */
export const COMMAND_CATALOG = Object.freeze([
  // 连接 / 服务
  { name: 'PING', group: 'server', minArgs: 0, maxArgs: 1, hint: 'PING [message]' },
  { name: 'ECHO', group: 'server', minArgs: 1, maxArgs: 1, hint: 'ECHO message' },
  { name: 'INFO', group: 'server', minArgs: 0, maxArgs: 1, hint: 'INFO [section]' },
  { name: 'DBSIZE', group: 'server', minArgs: 0, maxArgs: 0, hint: 'DBSIZE' },
  { name: 'TIME', group: 'server', minArgs: 0, maxArgs: 0, hint: 'TIME' },
  { name: 'COMMAND DOCS', group: 'server', minArgs: 0, maxArgs: null, hint: 'COMMAND DOCS [command…]' },
  // string
  { name: 'GET', group: 'string', minArgs: 1, maxArgs: 1, hint: 'GET key' },
  { name: 'SET', group: 'string', minArgs: 2, maxArgs: null, hint: 'SET key value [EX sec] [PX ms] [NX|XX]' },
  { name: 'MGET', group: 'string', minArgs: 1, maxArgs: null, hint: 'MGET key [key…]' },
  { name: 'MSET', group: 'string', minArgs: 2, maxArgs: null, hint: 'MSET key value [key value…]' },
  { name: 'APPEND', group: 'string', minArgs: 2, maxArgs: 2, hint: 'APPEND key value' },
  { name: 'STRLEN', group: 'string', minArgs: 1, maxArgs: 1, hint: 'STRLEN key' },
  { name: 'GETRANGE', group: 'string', minArgs: 3, maxArgs: 3, hint: 'GETRANGE key start end' },
  { name: 'INCR', group: 'string', minArgs: 1, maxArgs: 1, hint: 'INCR key' },
  { name: 'DECR', group: 'string', minArgs: 1, maxArgs: 1, hint: 'DECR key' },
  { name: 'INCRBY', group: 'string', minArgs: 2, maxArgs: 2, hint: 'INCRBY key increment' },
  { name: 'SETEX', group: 'string', minArgs: 3, maxArgs: 3, hint: 'SETEX key seconds value' },
  { name: 'SETNX', group: 'string', minArgs: 2, maxArgs: 2, hint: 'SETNX key value' },
  // key
  { name: 'EXISTS', group: 'key', minArgs: 1, maxArgs: null, hint: 'EXISTS key [key…]' },
  { name: 'TYPE', group: 'key', minArgs: 1, maxArgs: 1, hint: 'TYPE key' },
  { name: 'TTL', group: 'key', minArgs: 1, maxArgs: 1, hint: 'TTL key' },
  { name: 'PTTL', group: 'key', minArgs: 1, maxArgs: 1, hint: 'PTTL key' },
  { name: 'EXPIRE', group: 'key', minArgs: 2, maxArgs: 3, hint: 'EXPIRE key seconds [NX|XX]' },
  { name: 'PEXPIRE', group: 'key', minArgs: 2, maxArgs: 3, hint: 'PEXPIRE key ms [NX|XX]' },
  { name: 'PERSIST', group: 'key', minArgs: 1, maxArgs: 1, hint: 'PERSIST key' },
  { name: 'DEL', group: 'key', minArgs: 1, maxArgs: null, hint: 'DEL key [key…]' },
  { name: 'UNLINK', group: 'key', minArgs: 1, maxArgs: null, hint: 'UNLINK key [key…]' },
  { name: 'RENAME', group: 'key', minArgs: 2, maxArgs: 2, hint: 'RENAME key newkey' },
  { name: 'SCAN', group: 'key', minArgs: 1, maxArgs: null, hint: 'SCAN cursor [MATCH pattern] [COUNT n]' },
  { name: 'RANDOMKEY', group: 'key', minArgs: 0, maxArgs: 0, hint: 'RANDOMKEY' },
  // hash
  { name: 'HGET', group: 'hash', minArgs: 2, maxArgs: 2, hint: 'HGET key field' },
  { name: 'HSET', group: 'hash', minArgs: 3, maxArgs: null, hint: 'HSET key field value [field value…]' },
  { name: 'HMGET', group: 'hash', minArgs: 2, maxArgs: null, hint: 'HMGET key field [field…]' },
  { name: 'HGETALL', group: 'hash', minArgs: 1, maxArgs: 1, hint: 'HGETALL key' },
  { name: 'HKEYS', group: 'hash', minArgs: 1, maxArgs: 1, hint: 'HKEYS key' },
  { name: 'HVALS', group: 'hash', minArgs: 1, maxArgs: 1, hint: 'HVALS key' },
  { name: 'HLEN', group: 'hash', minArgs: 1, maxArgs: 1, hint: 'HLEN key' },
  { name: 'HEXISTS', group: 'hash', minArgs: 2, maxArgs: 2, hint: 'HEXISTS key field' },
  { name: 'HDEL', group: 'hash', minArgs: 2, maxArgs: null, hint: 'HDEL key field [field…]' },
  { name: 'HSCAN', group: 'hash', minArgs: 2, maxArgs: null, hint: 'HSCAN key cursor [MATCH pattern] [COUNT n]' },
  // list
  { name: 'LRANGE', group: 'list', minArgs: 3, maxArgs: 3, hint: 'LRANGE key start stop' },
  { name: 'LLEN', group: 'list', minArgs: 1, maxArgs: 1, hint: 'LLEN key' },
  { name: 'LINDEX', group: 'list', minArgs: 2, maxArgs: 2, hint: 'LINDEX key index' },
  { name: 'LPUSH', group: 'list', minArgs: 2, maxArgs: null, hint: 'LPUSH key value [value…]' },
  { name: 'RPUSH', group: 'list', minArgs: 2, maxArgs: null, hint: 'RPUSH key value [value…]' },
  { name: 'LSET', group: 'list', minArgs: 3, maxArgs: 3, hint: 'LSET key index value' },
  { name: 'LREM', group: 'list', minArgs: 3, maxArgs: 3, hint: 'LREM key count value' },
  { name: 'LPOP', group: 'list', minArgs: 1, maxArgs: 2, hint: 'LPOP key [count]' },
  { name: 'RPOP', group: 'list', minArgs: 1, maxArgs: 2, hint: 'RPOP key [count]' },
  // set
  { name: 'SMEMBERS', group: 'set', minArgs: 1, maxArgs: 1, hint: 'SMEMBERS key' },
  { name: 'SISMEMBER', group: 'set', minArgs: 2, maxArgs: 2, hint: 'SISMEMBER key member' },
  { name: 'SCARD', group: 'set', minArgs: 1, maxArgs: 1, hint: 'SCARD key' },
  { name: 'SADD', group: 'set', minArgs: 2, maxArgs: null, hint: 'SADD key member [member…]' },
  { name: 'SREM', group: 'set', minArgs: 2, maxArgs: null, hint: 'SREM key member [member…]' },
  { name: 'SSCAN', group: 'set', minArgs: 2, maxArgs: null, hint: 'SSCAN key cursor [MATCH pattern] [COUNT n]' },
  // sorted set
  { name: 'ZRANGE', group: 'zset', minArgs: 3, maxArgs: null, hint: 'ZRANGE key start stop [WITHSCORES]' },
  { name: 'ZREVRANGE', group: 'zset', minArgs: 3, maxArgs: null, hint: 'ZREVRANGE key start stop [WITHSCORES]' },
  { name: 'ZCARD', group: 'zset', minArgs: 1, maxArgs: 1, hint: 'ZCARD key' },
  { name: 'ZSCORE', group: 'zset', minArgs: 2, maxArgs: 2, hint: 'ZSCORE key member' },
  { name: 'ZADD', group: 'zset', minArgs: 3, maxArgs: null, hint: 'ZADD key score member [score member…]' },
  { name: 'ZREM', group: 'zset', minArgs: 2, maxArgs: null, hint: 'ZREM key member [member…]' },
  { name: 'ZSCAN', group: 'zset', minArgs: 2, maxArgs: null, hint: 'ZSCAN key cursor [MATCH pattern] [COUNT n]' },
  // stream（仅查看与整键删除）
  { name: 'XLEN', group: 'stream', minArgs: 1, maxArgs: 1, hint: 'XLEN key' },
  { name: 'XRANGE', group: 'stream', minArgs: 3, maxArgs: 5, hint: 'XRANGE key start end [COUNT n]' },
  // 管理 / 只读信息
  { name: 'CONFIG GET', group: 'admin', minArgs: 1, maxArgs: 1, hint: 'CONFIG GET parameter' },
  { name: 'CONFIG SET', group: 'admin', minArgs: 2, maxArgs: null, hint: 'CONFIG SET parameter value' },
  { name: 'CLIENT LIST', group: 'admin', minArgs: 0, maxArgs: 0, hint: 'CLIENT LIST' },
  { name: 'MEMORY STATS', group: 'admin', minArgs: 0, maxArgs: 0, hint: 'MEMORY STATS' },
  { name: 'MEMORY USAGE', group: 'admin', minArgs: 1, maxArgs: 2, hint: 'MEMORY USAGE key [SAMPLES n]' },
  { name: 'SLOWLOG GET', group: 'admin', minArgs: 0, maxArgs: 1, hint: 'SLOWLOG GET [count]' },
  { name: 'COMMAND INFO', group: 'admin', minArgs: 1, maxArgs: null, hint: 'COMMAND INFO cmd [cmd…]' },
  // 高危（默认黑名单，仍列出以便联想时能即时提示风险）
  { name: 'FLUSHALL', group: 'danger', minArgs: 0, maxArgs: 1, hint: 'FLUSHALL [ASYNC]' },
  { name: 'FLUSHDB', group: 'danger', minArgs: 0, maxArgs: 1, hint: 'FLUSHDB [ASYNC]' },
  { name: 'KEYS', group: 'danger', minArgs: 1, maxArgs: 1, hint: 'KEYS pattern' },
  { name: 'SHUTDOWN', group: 'danger', minArgs: 0, maxArgs: 2, hint: 'SHUTDOWN [NOSAVE|SAVE]' },
  { name: 'SCRIPT FLUSH', group: 'danger', minArgs: 0, maxArgs: 1, hint: 'SCRIPT FLUSH [ASYNC|SYNC]' },
  { name: 'SCRIPT KILL', group: 'danger', minArgs: 0, maxArgs: 0, hint: 'SCRIPT KILL' },
])

const CATALOG_BY_NAME = new Map(COMMAND_CATALOG.map((item) => [item.name, item]))

/** 供前端联想使用的精简目录（不含校验字段以外的内部信息）。 */
export function commandCatalogView() {
  return COMMAND_CATALOG.map(({ name, group, minArgs, maxArgs, hint }) => ({
    name, group, minArgs, maxArgs, hint,
  }))
}

/**
 * 解析命令文本，优先匹配带子命令的名字（如 `CONFIG GET`），再匹配主命令。
 * 大小写不敏感，参数原样保留（值大小写有意义）。
 */
export function parseCommandText(text) {
  const tokens = String(text ?? '').trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return null
  const upper = tokens.map((token) => token.toUpperCase())
  let name = upper[0]
  let consumed = 1
  if (upper.length >= 2) {
    const two = `${upper[0]} ${upper[1]}`
    if (CATALOG_BY_NAME.has(two)) {
      name = two
      consumed = 2
    }
  }
  return { name, args: tokens.slice(consumed) }
}

/**
 * 把输入框文本转成实际下发 Redis 的 [命令名, 参数…]。
 * 命令名（含子命令）归一为大写以匹配目录/安全网关；参数必须原样保留，
 * 因为 Redis 的键名与值大小写敏感，整体 toUpperCase 会把 MyKey 变成 MYKEY。
 */
export function toRedisCommand(text, extraArgs = []) {
  const parsed = parseCommandText(text)
  if (parsed === null) return null
  const extra = Array.isArray(extraArgs) ? extraArgs : (extraArgs === undefined ? [] : [extraArgs])
  return { base: parsed.name, args: [...parsed.args, ...extra] }
}

/**
 * 语法闸门：命令是否属于目录、参数个数是否合规。
 * 不做安全策略判定——那是 decideRedisCommand 的职责，二者在 execute() 里串联。
 */
export function validateCommandSyntax(text) {
  const parsed = parseCommandText(text)
  if (parsed === null) return { ok: false, reason: '命令不能为空' }
  const meta = CATALOG_BY_NAME.get(parsed.name)
  if (meta === undefined) {
    return { ok: false, reason: `未知命令 ${parsed.name}（请从联想列表选择）`, name: parsed.name }
  }
  const count = parsed.args.length
  if (count < meta.minArgs) {
    return { ok: false, reason: `${parsed.name} 至少需要 ${meta.minArgs} 个参数`, name: parsed.name, meta }
  }
  if (meta.maxArgs !== null && count > meta.maxArgs) {
    return { ok: false, reason: `${parsed.name} 最多 ${meta.maxArgs} 个参数`, name: parsed.name, meta }
  }
  return { ok: true, name: parsed.name, args: parsed.args, meta }
}

/**
 * 按「命令文本 + 独立参数数组」校验语法。
 *
 * 与 validateCommandSyntax 的区别：参数不再拼回字符串重新切词，所以值里带空格、
 * 换行或引号也不会被拆成多个参数。供键值浏览的写操作与 execute(args) 共用。
 */
export function validateCommandParts(command, args = []) {
  const text = String(command ?? '').trim()
  if (text === '') return { ok: false, reason: '命令不能为空' }
  const tokens = text.split(/\s+/).filter(Boolean)
  const upper = tokens.map((token) => token.toUpperCase())
  let name = upper[0]
  let consumed = 1
  if (upper.length >= 2) {
    const two = `${upper[0]} ${upper[1]}`
    if (CATALOG_BY_NAME.has(two)) {
      name = two
      consumed = 2
    }
  }
  const extra = Array.isArray(args) ? args : []
  let extraConsumed = 0
  // execute('CONFIG', ['GET', 'maxmemory']) 这类写法：子命令在 args[0]。
  if (consumed === 1 && CATALOG_BY_NAME.has(`${name} ${String(extra[0] ?? '').toUpperCase()}`)) {
    name = `${name} ${String(extra[0]).toUpperCase()}`
    extraConsumed = 1
  }
  const meta = CATALOG_BY_NAME.get(name)
  if (meta === undefined) return { ok: false, reason: `未知命令 ${name}（请从联想列表选择）`, name }
  // command 文本里的剩余 token 已经被 parseCommandText 当成参数；这里只数实际参数。
  const count = tokens.length - consumed + extra.length - extraConsumed
  if (count < meta.minArgs) {
    return { ok: false, reason: `${name} 至少需要 ${meta.minArgs} 个参数`, name, meta }
  }
  if (meta.maxArgs !== null && count > meta.maxArgs) {
    return { ok: false, reason: `${name} 最多 ${meta.maxArgs} 个参数`, name, meta }
  }
  return { ok: true, name, args: [...tokens.slice(consumed), ...extra.slice(extraConsumed)], meta }
}
