/**
 * 键值浏览的纯逻辑：键树分组、TTL 展示、按类型读取与写操作命令构造。
 *
 * 这里不碰 ioredis，也不读取配置，目的是让「浏览器里的键管理」在没有 Redis
 * 的环境里也能完整测试。实际执行仍由 src/index.js 的服务层负责，并且所有
 * 写操作都要经过 enable 总开关、浏览器编辑开关与连接安全网关三道闸。
 */

export const DEFAULT_SCAN_LIMIT = 500
export const MAX_SCAN_LIMIT = 5000
/**
 * 默认按字面量转义的符号：Redis glob 的 `[` `]` 字符类，以及键名常见的花括号。
 * 用户可在插件设置里改成任意符号串（如 `[]{}()`），无需改代码即可扩展。
 */
export const DEFAULT_ESCAPE_CHARS = '[]{}'
/** 键值浏览翻页时每页默认条数，避免一次扫描返回过多键。 */
export const DEFAULT_PAGE_SIZE = 200
/**
 * 渐进扫描：搜索模式（pattern 含通配符，或非 `*` 的精确键名）不再一次请求扫到底，
 * 而是每批只扫一小段就返回，前端边显示边自动续扫，直到游标归零或用户点停止。
 * 这样单次请求始终很快、界面不卡死，且用户能随时中断。
 *
 * SEARCH_CHUNK_ROUNDS / SEARCH_CHUNK_MAX_KEYS 是「每批」预算，保证单批耗时可控；
 * SEARCH_SCAN_MAX_ROUNDS / SEARCH_SCAN_MAX_KEYS 是「整轮搜索累计」硬上限，由前端
 * 跨批累加判断，防止病态库游标永不归零时无限续扫。触顶提示用户收窄匹配模式。
 */
/** 搜索模式每批最多 SCAN 轮数（约 25 轮 × COUNT 200 ≈ 5000 键），单批快速返回。 */
export const SEARCH_CHUNK_ROUNDS = 25
/** 搜索模式每批累计扫描键数上限，防止单批 COUNT 偏大时耗时过长。 */
export const SEARCH_CHUNK_MAX_KEYS = 5000
/** 整轮搜索累计 SCAN 轮数硬上限（跨批，由前端累加判断）。 */
export const SEARCH_SCAN_MAX_ROUNDS = 5000
/** 整轮搜索累计扫描键数硬上限（跨批，由前端累加判断）。 */
export const SEARCH_SCAN_MAX_KEYS = 2_000_000
export const MAX_HASH_FIELDS = 500
export const MAX_LIST_ITEMS = 300
export const MAX_SET_MEMBERS = 500
export const MAX_ZSET_ITEMS = 300
export const MAX_STREAM_ITEMS = 100
export const MAX_STRING_BYTES = 512 * 1024

/**
 * 把用户配置的转义符号串整理成去重字符数组。
 *
 * 配置允许写成 `[]{}`、`[] {}`、`[]{}()` 等：空白只是可读分隔符，不作为符号；
 * 反斜杠自身是转义符，不能当作待转义对象（否则会把 `\x` 变成 `\\x`）。
 * 未配置时回退到 DEFAULT_ESCAPE_CHARS；显式配空串表示「不转义任何符号」。
 */
export function normalizeEscapeChars(value) {
  if (value === undefined || value === null) return [...DEFAULT_ESCAPE_CHARS]
  const chars = []
  for (const ch of String(value)) {
    if (ch === '\\' || /\s/.test(ch)) continue
    if (!chars.includes(ch)) chars.push(ch)
  }
  return chars
}

/**
 * 把用户输入的匹配模式收敛成 Redis glob 里安全的 SCAN 参数。
 *
 * Redis glob 里 `[` `]` 是字符类语法（如 `[a-c]`），而实际键名常带字面方括号
 * （Harbor / npm scope 等，如 `[artifact]:...`）或花括号（模板变量、分组键等，
 * 如 `{tenant}:...`）。用户输直觉的 `[artifact]*` 会被当成「匹配 a/r/t/i/f/c
 * 单字符」从而匹配不到字面方括号键。
 *
 * 因此把「配置里列出的符号」中未转义的出现自动转义为字面字符；已转义的
 * （前面带 `\`）保持原样。默认符号表为 `[]{}`，可在插件设置里改成任意符号串
 * （如 `[]{}()`）以适配其它键名；通配符 `*` `?` 是否转义完全由配置决定。
 */
export function normalizePattern(pattern, escapeChars = DEFAULT_ESCAPE_CHARS) {
  if (pattern === undefined || pattern === null) return '*'
  const text = String(pattern).trim()
  if (text === '' || text.length > 256) return '*'
  // 逐字符扫描，避免把符号拼进正则（符号本身可能是 \ ] ^ - 等元字符）。
  const escapeSet = new Set(normalizeEscapeChars(escapeChars))
  if (escapeSet.size === 0) return text
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    // 已在转义序列里（前一个字符是反斜杠）的符号保持原样，不重复转义。
    if (escapeSet.has(ch) && text[i - 1] !== '\\') out += '\\'
    out += ch
  }
  return out
}

/** 限制一次浏览的规模，避免误点「刷新」把大库全扫一遍。 */
export function clampLimit(value, fallback = DEFAULT_SCAN_LIMIT, max = MAX_SCAN_LIMIT) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(1, Math.min(max, Math.floor(parsed)))
}

/**
 * 归一化为 SCAN 分页参数。cursor 是 Redis 返回的不透明游标（'0' 表示已扫完），
 * 原样透传给下一次 SCAN；只有空串/非字符串才回退到 '0'。
 */
export function normalizePageOptions(options = {}) {
  const cursor = typeof options.cursor === 'string' && options.cursor !== '' ? options.cursor : '0'
  return {
    cursor,
    limit: clampLimit(options.limit, DEFAULT_PAGE_SIZE, MAX_SCAN_LIMIT),
    count: clampLimit(options.count, 200, 1000),
  }
}

/**
 * 判定匹配模式属于「浏览」还是「搜索」，据此选择 SCAN 预算。
 *
 * - 空 / `*` → 浏览：用小预算（每页 25 轮左右），一次一批，用户手动翻页；
 * - 其它（含 `*`/`?` 通配，或精确键名）→ 搜索：每批也用小预算快速返回，
 *   由前端连续请求、累加结果、显示累计进度并可中断，直到游标归零或触顶。
 *   这样既有原生 SCAN 的低延迟，又能找到排在大库后段的稀有键。
 *
 * 注意：这里收到的是已经 normalizePattern 转义后的 pattern（如 `\[artifact\]*`），
 * 反斜杠转义不影响通配符判定——`*` `?` 仍按通配符处理。
 *
 * @returns mode 模式；maxRounds/maxScanned 是「每批」预算；limits 是整轮累计上限。
 */
export function scanBudgetFor(pattern) {
  const text = String(pattern ?? '').trim()
  if (text === '' || text === '*') {
    return {
      mode: 'browse',
      maxRounds: undefined,
      maxScanned: undefined,
      limits: { maxRounds: SEARCH_SCAN_MAX_ROUNDS, maxScanned: SEARCH_SCAN_MAX_KEYS },
    }
  }
  return {
    mode: 'search',
    maxRounds: SEARCH_CHUNK_ROUNDS,
    maxScanned: SEARCH_CHUNK_MAX_KEYS,
    limits: { maxRounds: SEARCH_SCAN_MAX_ROUNDS, maxScanned: SEARCH_SCAN_MAX_KEYS },
  }
}

/**
 * 判断整轮搜索累计进度是否触到硬上限。
 * 纯函数，供服务端回显与前端本地判断共用；任一项达到或超过上限即为触顶。
 */
export function scanReachedLimit(totals = {}, limits = {}) {
  const scanned = Number(totals.scannedKeys)
  const rounds = Number(totals.rounds)
  const maxScanned = Number(limits.maxScanned)
  const maxRounds = Number(limits.maxRounds)
  if (Number.isFinite(maxScanned) && maxScanned > 0 && Number.isFinite(scanned) && scanned >= maxScanned) return true
  if (Number.isFinite(maxRounds) && maxRounds > 0 && Number.isFinite(rounds) && rounds >= maxRounds) return true
  return false
}

/**
 * 用一批可控的 SCAN 结果验证翻页语义，供服务端与测试共用。
 *
 * 核心规则：SCAN 的 cursor 只能定位到「批边界」，不能在批内截断后继续——
 * 批内剩下的键会因游标已推进而永久丢失。因此这里整批处理每一批，
 * 直到收够 limit、游标归零或触及预算上限；返回下一页游标、hasMore 与扫描进度。
 *
 * 预算：options.maxRounds / options.maxScanned 可由服务端传入（每批预算）；
 * 未传时沿用浏览模式的小预算（每页 25 轮左右）。渐进扫描由前端连续请求
 * 多批并累加进度，单批只求快速返回，因此这里统一用每批小预算；整轮累计
 * 上限由前端用 scanReachedLimit 跨批判断。
 *
 * @param scanPage 形如 async (cursor, count) => [nextCursor, keys[]]
 * @returns { keys, nextCursor, hasMore, scannedKeys, rounds, exhausted }
 */
export async function collectScanPage(scanPage, options = {}) {
  const { cursor: startCursor, limit, count } = normalizePageOptions(options)
  const found = []
  const seen = new Set()
  let cursor = startCursor
  const scanCount = Math.max(1, Math.min(limit, count))
  const defaultMaxRounds = Math.max(20, Math.ceil(MAX_SCAN_LIMIT / scanCount))
  const maxRounds = Number.isFinite(options.maxRounds) && options.maxRounds > 0
    ? Math.floor(options.maxRounds) : defaultMaxRounds
  const maxScanned = Number.isFinite(options.maxScanned) && options.maxScanned > 0
    ? Math.floor(options.maxScanned) : undefined
  let rounds = 0
  let scannedKeys = 0
  do {
    const [next, batch] = await scanPage(cursor, scanCount)
    cursor = String(next)
    for (const raw of batch ?? []) {
      scannedKeys += 1
      const key = typeof raw === 'string' ? raw : (raw?.key ?? null)
      if (typeof key !== 'string' || key === '' || seen.has(key)) continue
      seen.add(key)
      found.push(key)
    }
    rounds += 1
    if (cursor === '0') {
      return { keys: found, nextCursor: cursor, hasMore: false, scannedKeys, rounds, exhausted: false }
    }
    if (found.length >= limit) {
      return { keys: found, nextCursor: cursor, hasMore: true, scannedKeys, rounds, exhausted: false }
    }
    if (rounds >= maxRounds || (maxScanned !== undefined && scannedKeys >= maxScanned)) {
      // 触到硬上限：还有数据没扫完，但主动收手。exhausted=true 提示用户收窄模式。
      return { keys: found, nextCursor: cursor, hasMore: true, scannedKeys, rounds, exhausted: true }
    }
  } while (true)
}

/** TTL（毫秒）转成人话；Redis 约定 -1 永不过期，-2 键不存在。 */
export function formatTtl(ttlMs) {
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs)) return '未知'
  if (ttlMs === -2) return '已过期或不存在'
  if (ttlMs === -1) return '永不过期'
  if (ttlMs < 0) return '未知'
  if (ttlMs < 1000) return `${ttlMs} 毫秒`
  if (ttlMs < 60_000) return `${(ttlMs / 1000).toFixed(1)} 秒`
  const seconds = Math.floor(ttlMs / 1000)
  if (ttlMs < 3_600_000) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`
  if (ttlMs < 86_400_000) return `${Math.floor(seconds / 3600)} 小时 ${Math.floor((seconds % 3600) / 60)} 分`
  return `${Math.floor(seconds / 86400)} 天 ${Math.floor((seconds % 86400) / 3600)} 小时`
}

/**
 * 用一次 pipeline 批量取键类型，供左侧键树显示 string/hash/set 等标签。
 * TYPE 是 O(1) 操作；单个键过期或取类型失败时只跳过该键，不影响键列表。
 */
export async function collectKeyTypes(client, keys = []) {
  const types = new Map()
  const list = Array.isArray(keys) ? keys : []
  if (list.length === 0 || typeof client?.pipeline !== 'function') return types
  try {
    const pipeline = client.pipeline()
    for (const key of list) pipeline.type(key)
    const replies = await pipeline.exec()
    replies.forEach((reply, index) => {
      const [error, value] = Array.isArray(reply) ? reply : [null, undefined]
      if (error === null && typeof value === 'string' && value !== 'none') types.set(list[index], value)
    })
  } catch {
    // 类型标签只是增强信息，取不到时键树仍可正常浏览。
  }
  return types
}

/**
 * 按分隔符把平铺的键名组织成树（仿 Redis Desktop Manager 的左侧键树）。
 * 节点形态：folder 有 children；key 有 key（完整键名）与可选的 redisType。
 * 同名文件夹与键可共存。
 */
export function groupKeys(keys, separator = ':', types) {
  const sep = typeof separator === 'string' && separator !== '' ? separator : ':'
  const root = { folders: new Map(), keys: new Set() }
  for (const item of keys) {
    const key = typeof item === 'string' ? item : item?.key
    if (typeof key !== 'string' || key === '') continue
    const parts = key.split(sep).filter((part) => part !== '')
    if (parts.length <= 1) {
      root.keys.add(key)
      continue
    }
    let cursor = root
    for (const part of parts.slice(0, -1)) {
      if (!cursor.folders.has(part)) cursor.folders.set(part, { folders: new Map(), keys: new Set() })
      cursor = cursor.folders.get(part)
    }
    cursor.keys.add(key)
  }

  const walk = (node, prefix) => {
    const folders = [...node.folders.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([label, child]) => {
        const path = prefix === '' ? label : `${prefix}${sep}${label}`
        return { type: 'folder', label, path, children: walk(child, path) }
      })
    const leaves = [...node.keys]
      .sort((a, b) => a.localeCompare(b))
      .map((key) => {
        const redisType = types instanceof Map ? types.get(key) : undefined
        return redisType === undefined
          ? { type: 'key', label: key, key }
          : { type: 'key', label: key, key, redisType }
      })
    return [...folders, ...leaves]
  }

  return walk(root, '')
}

/** 收集树里所有键，便于「展开全部」时用。 */
export function flattenTree(nodes) {
  const result = []
  const walk = (list) => {
    for (const node of list) {
      if (node.type === 'key') result.push(node.key)
      else if (Array.isArray(node.children)) walk(node.children)
    }
  }
  walk(nodes)
  return result
}

function requireString(value, label) {
  if (typeof value !== 'string' || value === '') throw new Error(`${label}不能为空`)
  return value
}

function requireStringList(value, label) {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${label}至少需要一项`)
  return value.map((item) => requireString(item, label))
}

/** TTL 编辑：-1 表示 PERSIST，正数表示 PEXPIRE 毫秒。 */
function ttlArgs(payload) {
  const ttlMs = Number(payload.ttlMs)
  if (!Number.isFinite(ttlMs)) throw new Error('过期时间必须是数字')
  if (ttlMs === -1) return ['PERSIST']
  if (ttlMs <= 0) throw new Error('过期时间必须大于 0，或填 -1 表示永不过期')
  return ['PEXPIRE', String(Math.floor(ttlMs))]
}

/**
 * 根据编辑动作构造一条确定的 Redis 命令。
 * 只接受白名单内的 op，字段/成员全部作为独立参数传给 ioredis，不做字符串拼接，
 * 避免值里带空格、换行或引号时被误解析成多条命令。
 */
export function buildWriteCommand(op, payload = {}) {
  const key = requireString(payload.key, '键名')
  switch (op) {
    case 'delete':
      return { command: 'DEL', args: [key], label: `删除键 ${key}` }
    case 'expire': {
      const args = ttlArgs(payload)
      return { command: args[0], args: [key, ...args.slice(1)], label: '修改过期时间' }
    }
    case 'setString': {
      const value = typeof payload.value === 'string' ? payload.value : requireString(payload.value, '值')
      const ttl = Number(payload.ttlMs)
      const args = Number.isFinite(ttl) && ttl > 0
        ? [key, value, 'PX', String(Math.floor(ttl))]
        : [key, value]
      return { command: 'SET', args, label: '修改字符串值' }
    }
    case 'hashSet': {
      if (!Array.isArray(payload.fields) || payload.fields.length === 0) throw new Error('字段不能为空')
      const args = [key]
      for (const entry of payload.fields) {
        if (!Array.isArray(entry) || entry.length !== 2) throw new Error('字段格式应为 [字段名, 值]')
        args.push(requireString(entry[0], '字段名'), String(entry[1] ?? ''))
      }
      return { command: 'HSET', args, label: '修改哈希字段' }
    }
    case 'hashDelete':
      return { command: 'HDEL', args: [key, ...requireStringList(payload.fields, '字段名')], label: '删除哈希字段' }
    case 'listSet': {
      const index = Number(payload.index)
      if (!Number.isInteger(index) || index < 0) throw new Error('列表下标必须是非负整数')
      return { command: 'LSET', args: [key, String(index), String(payload.value ?? '')], label: '修改列表元素' }
    }
    case 'listPush':
      return { command: 'RPUSH', args: [key, String(payload.value ?? '')], label: '追加列表元素' }
    case 'listRemove':
      return { command: 'LREM', args: [key, '0', String(payload.value ?? '')], label: '删除列表元素' }
    case 'setAdd':
      return { command: 'SADD', args: [key, ...requireStringList(payload.members, '成员')], label: '添加集合成员' }
    case 'setRemove':
      return { command: 'SREM', args: [key, ...requireStringList(payload.members, '成员')], label: '删除集合成员' }
    case 'zsetAdd': {
      if (!Array.isArray(payload.items) || payload.items.length === 0) throw new Error('成员不能为空')
      const args = [key]
      for (const entry of payload.items) {
        if (!Array.isArray(entry) || entry.length !== 2) throw new Error('成员格式应为 [分数, 成员]')
        const score = Number(entry[0])
        if (!Number.isFinite(score)) throw new Error('分数必须是数字')
        args.push(String(score), requireString(entry[1], '成员'))
      }
      return { command: 'ZADD', args, label: '添加或修改有序集合成员' }
    }
    case 'zsetRemove':
      return { command: 'ZREM', args: [key, ...requireStringList(payload.members, '成员')], label: '删除有序集合成员' }
    default:
      throw new Error(`不支持的编辑操作：${String(op)}`)
  }
}

/** 按类型生成浏览值所需的只读命令描述，便于测试与服务端复用。 */
export function describeReadPlan(type, key) {
  const name = requireString(type, '类型')
  const target = requireString(key, '键名')
  switch (name) {
    case 'string': return { commands: [['GET', [target]]], kind: 'scalar' }
    case 'hash': return { commands: [['HSCAN', [target]]], kind: 'pairs', limit: MAX_HASH_FIELDS }
    case 'list': return { commands: [['LLEN', [target]], ['LRANGE', [target, '0', String(MAX_LIST_ITEMS - 1)]]], kind: 'items', limit: MAX_LIST_ITEMS }
    case 'set': return { commands: [['SCARD', [target]], ['SSCAN', [target]]], kind: 'items', limit: MAX_SET_MEMBERS }
    case 'zset': return { commands: [['ZCARD', [target]], ['ZRANGE', [target, '0', String(MAX_ZSET_ITEMS - 1), 'WITHSCORES']]], kind: 'pairs', limit: MAX_ZSET_ITEMS }
    case 'stream': return { commands: [['XLEN', [target]], ['XRANGE', [target, '-', '+', 'COUNT', String(MAX_STREAM_ITEMS)]]], kind: 'stream', limit: MAX_STREAM_ITEMS }
    case 'none': return { commands: [], kind: 'missing' }
    default: return { commands: [], kind: 'unsupported' }
  }
}
