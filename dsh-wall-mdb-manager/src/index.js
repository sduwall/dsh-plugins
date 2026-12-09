import Schema from '@deepseek-ai/schemastery'
import Redis from 'ioredis'
import { DEFAULT_BLOCKED_COMMANDS, decideRedisCommand, normalizeCommandList } from './redis-guard.js'
import { closeClient, createRedisClient, ensureConnected, probeRedis } from './redis-client.js'
import { collectServerInfo } from './redis-info.js'
import { serializeRedisValue } from './redis-value.js'
import { commandCatalogView, toRedisCommand, validateCommandParts, validateCommandSyntax } from './commands.js'
import {
  MAX_HASH_FIELDS,
  MAX_LIST_ITEMS,
  MAX_SET_MEMBERS,
  MAX_STREAM_ITEMS,
  MAX_STRING_BYTES,
  MAX_ZSET_ITEMS,
  DEFAULT_ESCAPE_CHARS,
  buildWriteCommand,
  collectKeyTypes,
  collectScanPage,
  formatTtl,
  groupKeys,
  normalizePageOptions,
  normalizePattern,
  scanBudgetFor,
  scanReachedLimit,
} from './key-browser.js'
import { registerBridgeRoutes, BRIDGE_NAMESPACE } from './settings-bridge.js'
import { CredentialStore } from './credential-store.js'
import { credentialKeyFor } from './credential-key.js'
import {
  DEFAULT_DB_TYPE,
  expandFolderPaths,
  normalizeConnections,
  toPublicConnections,
  unwrap,
} from './connections.js'

export const name = '@sduwall/dsh-wall-mdb-manager'

export const inject = []

/** DSH 0.2.x 可编辑配置字段必须标记为 volatile。 */
const volatile = (schema) => schema.volatile()

// 父级 connections 数组整体标 volatile；cordis 要求 volatile 字段必须是固定对象路径，
// 因此数组内部字段不能再标 volatile（可写性由父级 volatile 覆盖，见 dsh-settings.isVolatilePath）。
const ConnectionSchema = Schema.object({
  id: Schema.string().default(''),
  name: Schema.string().default(''),
  // 数据库类型：默认 redis；后续接入新类型时在 connections.DB_TYPES 登记。
  type: Schema.string().default(DEFAULT_DB_TYPE),
  // 所在目录路径（'' = 根目录），层级不限；目录本身存在 Config.folders。
  group: Schema.string().default(''),
  host: Schema.string().default('127.0.0.1'),
  port: Schema.number().default(6379).min(1).max(65535),
  username: Schema.string().default(''),
  // 凭据引用名：指向凭据库里的记录，配置层只存引用，不存密码原文。
  // 实际密码通过 credentialKeyFor(id) 在凭据服务中查得。
  credentialRef: Schema.string().default(''),
  // 旧版明文密码字段：仅用于读取历史配置，迁移进凭据库后即从配置层移除。
  password: Schema.string().role('secret').default(undefined),
  db: Schema.number().default(0).min(0),
  tls: Schema.boolean().default(false),
  connectTimeout: Schema.number().default(5000).min(100),
  commandTimeout: Schema.number().default(5000).min(100),
  maxRetriesPerRequest: Schema.number().default(1).min(0).max(10),
  readOnly: Schema.boolean().default(true),
  blockedCommands: Schema.array(String).default([...DEFAULT_BLOCKED_COMMANDS]),
  allowedCommands: Schema.array(String).default([]),
})

/** 旧版单连接字段，保留以兼容已保存的 profile，运行时自动迁移到 connections。 */
const LegacyRedisSchema = Schema.object({
  host: volatile(Schema.string().default('127.0.0.1')),
  port: volatile(Schema.number().default(6379).min(1).max(65535)),
  username: volatile(Schema.string().default('')),
  password: volatile(Schema.string().role('secret').default(undefined)),
  db: volatile(Schema.number().default(0).min(0)),
  tls: volatile(Schema.boolean().default(false)),
  connectTimeout: volatile(Schema.number().default(5000).min(100)),
  commandTimeout: volatile(Schema.number().default(5000).min(100)),
  maxRetriesPerRequest: volatile(Schema.number().default(1).min(0).max(10)),
  readOnly: volatile(Schema.boolean().default(true)),
  blockedCommands: volatile(Schema.array(String).default([...DEFAULT_BLOCKED_COMMANDS])),
  allowedCommands: volatile(Schema.array(String).default([])),
})

export const Config = Schema.object({
  enabled: volatile(Schema.boolean().default(false)),
  redis: LegacyRedisSchema,
  // 整段标 volatile，使数组内字段（含 password）可通过桥 mutate。
  connections: volatile(Schema.array(ConnectionSchema).default([])),
  // 目录路径集合（含空目录）。连接只用 group 记录自己所在路径，
  // 目录树由两者共同还原；数组整体 volatile 以便整体替换。
  folders: volatile(Schema.array(String).default([])),
  // 键值浏览匹配模式里按字面量转义的符号串（如 "[]{}"）。
  // Redis glob 的 [ ] 是字符类语法，键名里的字面方括号/花括号需转义才能搜到。
  // 做成可配置项：遇到别的符号只需在这里追加，不必改代码。
  patternEscapeChars: volatile(Schema.string().default(DEFAULT_ESCAPE_CHARS)),
})

/** 读取配置快照（解包 volatile）。 */
function makeSnapshot(source) {
  const current = source() ?? {}
  const connections = normalizeConnections(current)
  // 连接所在目录即使没登记也要出现在树里（老配置升级/手改数据的兜底）。
  const folders = expandFolderPaths([
    ...(unwrap(current.folders, []) ?? []),
    ...connections.map((conn) => conn.group),
  ])
  return {
    enabled: unwrap(current.enabled, false) === true,
    connections,
    folders,
    patternEscapeChars: unwrap(current.patternEscapeChars, DEFAULT_ESCAPE_CHARS),
  }
}

function findConnection(snapshot, id) {
  return snapshot.connections.find((item) => item.id === id)
}

/** 连接参数指纹；安全策略变化不触发重连。 */
function connectionKey(conn) {
  return JSON.stringify({
    host: conn.host, port: conn.port, username: conn.username,
    password: conn.password, db: conn.db, tls: conn.tls,
    connectTimeout: conn.connectTimeout, commandTimeout: conn.commandTimeout,
    maxRetriesPerRequest: conn.maxRetriesPerRequest,
  })
}

function policyOf(conn) {
  return {
    readOnly: conn.readOnly !== false,
    blockedCommands: conn.blockedCommands ?? DEFAULT_BLOCKED_COMMANDS,
    allowedCommands: conn.allowedCommands ?? [],
  }
}

export async function apply(ctx, config) {
  let source = () => config
  /** @type {Map<string, {client: any, key: string}>} */
  const clients = new Map()
  let closed = false
  const credentialStore = new CredentialStore(ctx)

  async function disconnectOne(id) {
    const entry = clients.get(id)
    clients.delete(id)
    if (entry) await closeClient(entry.client)
  }

  async function disconnectAll() {
    for (const id of [...clients.keys()]) await disconnectOne(id)
  }

  /**
   * 解析某条连接实际使用的密码。
   *
   * 密码存在宿主凭据库里，配置层只留引用；这里按需取出。
   * 旧配置可能仍把密码明文写在配置中（尚未迁移），此时以明文为准兜底。
   */
  async function resolvePassword(conn) {
    const stored = await credentialStore.readPassword(conn.id)
    if (stored !== undefined) return stored
    return conn.password
  }

  /** 取得某连接的可用客户端。 */
  async function ensureClient(conn) {
    const password = await resolvePassword(conn)
    const effective = password === undefined ? conn : { ...conn, password }
    const key = connectionKey(effective)
    const cached = clients.get(conn.id)
    if (cached && cached.key === key) {
      await ensureConnected(cached.client)
      return cached.client
    }
    await disconnectOne(conn.id)
    const client = createRedisClient(effective, Redis)
    clients.set(conn.id, { client, key })
    try {
      await ensureConnected(client)
    } catch (error) {
      await disconnectOne(conn.id)
      throw error
    }
    return client
  }

  /**
   * 列出连接（脱敏视图）与目录树。
   *
   * 「密码是否已设置」改由凭据库判定：配置层已不再存放密码原文，
   * settings 的 secrets 列表对它没有意义。
   */
  async function listConnections() {
    const snapshot = makeSnapshot(source)
    const configured = new Set()
    for (const conn of snapshot.connections) {
      if (await credentialStore.hasPassword(conn.id)) configured.add(conn.id)
    }
    return {
      enabled: snapshot.enabled,
      connections: toPublicConnections(snapshot.connections, configured),
      folders: snapshot.folders,
    }
  }

  /**
   * 把浏览器传来的脱敏连接数组合并成可写入配置的数组。
   *
   * 密码的处理分两步：
   *   1. 浏览器提交了新密码 → 写进宿主凭据库，配置层只留 credentialRef；
   *   2. 浏览器没提交密码（留空表示不修改）→ 沿用凭据库里已存的值。
   *
   * 返回的数组里不含密码原文，因此整条链路
   * 「浏览器 → 桥路由 → 凭据库」都不会把明文写进配置层。
   */
  async function mergeConnectionSecrets(publicConnections = []) {
    const current = makeSnapshot(source).connections
    const byId = new Map(current.map((c) => [c.id, c]))
    const merged = []
    for (const [index, item] of publicConnections.entries()) {
      const existing = byId.get(item?.id)
      const result = { ...item }
      // 浏览器可为已有连接提交新密码；留空或未提交则沿用已存密码。
      const submitted = typeof item?.password === 'string' && item.password !== ''
      if (submitted) {
        // 明确提交了新密码：以提交值为准。
        const ok = await credentialStore.writePassword(item.id, item.password)
        if (ok) result.credentialRef = credentialKeyFor(item.id)
      } else {
        // 未提交密码：先看凭据库里有没有。凭据库是权威来源，
        // 已有值时不能被配置里的旧明文覆盖。
        const stored = await credentialStore.readPassword(item.id)
        if (stored !== undefined) {
          result.credentialRef = credentialKeyFor(item.id)
        } else if (existing?.password !== undefined && existing.password !== '') {
          // 旧配置里的明文密码：首次保存时迁进凭据库。
          const ok = await credentialStore.writePassword(item.id, existing.password)
          if (ok) result.credentialRef = credentialKeyFor(item.id)
        }
      }
      // 密码原文一律不进配置层。
      delete result.password
      // 清理仅用于浏览器展示的字段。
      delete result.passwordSet
      const normalized = normalizeConnections({ connections: [result] }, index)[0]
      // 归一化会补出 password 键（值为 undefined）；这里连键一起去掉，
      // 让写进配置的连接对象完全不出现 password 字段。
      delete normalized.password
      merged.push(normalized)
    }
    return merged
  }

  /** 试连指定连接。 */
  async function probeConnection(id) {
    const snapshot = makeSnapshot(source)
    const conn = findConnection(snapshot, id ?? snapshot.connections[0]?.id)
    if (conn === undefined) return { reachable: false, message: '连接不存在' }
    // 试连是 Redis 专属能力；其他类型接入前先挡住，给出明确提示。
    if (conn.type !== 'redis') return { reachable: false, message: `暂不支持 ${conn.type} 类型的连接测试` }
    const password = await resolvePassword(conn)
    const effective = password === undefined ? conn : { ...conn, password }
    const result = await probeRedis(effective, Redis)
    return {
      ...result,
      id: conn.id,
      readOnly: conn.readOnly !== false,
      blockedCount: (conn.blockedCommands ?? []).length,
      allowedCount: (conn.allowedCommands ?? []).length,
    }
  }

  /**
   * 采集服务器信息：只执行固定只读命令（INFO / CONFIG GET maxclients / DBSIZE），
   * 不接受用户输入，因此不需要过用户命令网关。字段白名单见 redis-info.js。
   */
  async function serverInfo(connectionId) {
    if (closed) throw new Error('插件正在卸载')
    const snapshot = makeSnapshot(source)
    if (snapshot.enabled !== true) throw new Error('插件未启用，请先在设置界面打开总开关')
    const conn = findConnection(snapshot, connectionId ?? snapshot.connections[0]?.id)
    if (conn === undefined) throw new Error('连接不存在')
    if (conn.type !== 'redis') throw new Error(`服务器信息目前仅支持 redis，当前连接类型为 ${conn.type}`)
    const client = await ensureClient(conn)
    const info = await collectServerInfo(client)
    return { id: conn.id, ...info, collectedAt: Date.now() }
  }

  /** 键值浏览的公共前置检查：总开关 + 连接 + 类型守卫。 */
  function requireBrowserConnection(connectionId) {
    if (closed) throw new Error('插件正在卸载')
    const snapshot = makeSnapshot(source)
    if (snapshot.enabled !== true) throw new Error('插件未启用，请先在设置界面打开总开关')
    const conn = findConnection(snapshot, connectionId ?? snapshot.connections[0]?.id)
    if (conn === undefined) throw new Error('连接不存在')
    if (conn.type !== 'redis') throw new Error(`键值浏览目前仅支持 redis，当前连接类型为 ${conn.type}`)
    return conn
  }

  /**
   * 用 SCAN 游标翻页遍历键（KEYS 在默认黑名单里，且会阻塞服务）。
   * 每次从调用方传来的 cursor 开始扫描，把下一页的 cursor 原样返回给前端，
   * 这样「搜索 *」时可以一页一页看完全部键，而不是一次性把大库扫一遍。
   *
   * 关键约束（踩过的坑）：不能在 SCAN 返回的 batch 中间因为收满 limit 就 break。
   * SCAN 的 cursor 只能定位到「批边界」，无法定位到批内第几条；一旦在批内截断，
   * 批里剩下的键就永久取不回来了。因此让 COUNT 约等于 limit，并把整批处理完；
   * 一页可能略多或略少于 limit（COUNT 本就是提示值），但绝不丢键。
   * cursor 是不透明字符串，不能当数字偏移做加减。
   */
  async function browseKeys(connectionId, options = {}) {
    const conn = requireBrowserConnection(connectionId)
    const snapshot = makeSnapshot(source)
    const pattern = normalizePattern(options.pattern, snapshot.patternEscapeChars)
    const { cursor: startCursor, limit } = normalizePageOptions(options)
    // 渐进扫描：无论浏览还是搜索，每次请求只扫一批（小预算）快速返回。
    // 搜索模式由前端连续请求、累加进度，直到游标归零或触顶；浏览模式用户手动翻页。
    const budget = scanBudgetFor(pattern)
    const client = await ensureClient(conn)
    const page = await collectScanPage(
      (cursor, scanCount) => client.scan(cursor, 'MATCH', pattern, 'COUNT', String(scanCount))
        .then(([next, batch]) => [String(next), batch.map(serializeRedisValue)]),
      { ...options, maxRounds: budget.maxRounds, maxScanned: budget.maxScanned },
    )
    const types = await collectKeyTypes(client, page.keys)

    // 累计进度由前端跨批带回，服务端据此回显整轮总量与是否触顶。
    const scannedTotal = Number(options.scannedTotal) || 0
    const roundsTotal = Number(options.roundsTotal) || 0
    const totals = {
      scannedKeys: scannedTotal + page.scannedKeys,
      rounds: roundsTotal + page.rounds,
    }
    const limitReached = page.hasMore && scanReachedLimit(totals, budget.limits)

    return {
      id: conn.id,
      db: conn.db,
      pattern,
      mode: budget.mode,
      keys: page.keys,
      tree: groupKeys(page.keys, ':', types),
      limit,
      cursor: startCursor,
      nextCursor: page.nextCursor,
      // 触顶时即使游标未归零也停止续扫，避免病态库无限请求。
      hasMore: page.hasMore && !limitReached,
      // 本批增量：供调试与「本批扫描量」提示。
      scannedKeys: page.scannedKeys,
      rounds: page.rounds,
      exhausted: page.exhausted,
      // 整轮累计：前端据此显示进度并判断是否收窄。
      totals,
      limits: budget.limits,
      limitReached,
      // 兼容旧前端字段：语义变为「这一页后面还有更多」，不再是「已截断丢弃」。
      truncated: page.hasMore && !limitReached,
      collectedAt: Date.now(),
    }
  }

  /**
   * 按类型读取一个键的值。命令名全部固定，键名作为独立参数传给 ioredis，
   * 因此不存在用户字符串被拼进命令行的风险；列表 / 集合等限量读取，避免大 key 拖垮界面。
   */
  async function keyDetail(connectionId, key) {
    const conn = requireBrowserConnection(connectionId)
    if (typeof key !== 'string' || key === '') throw new Error('键名不能为空')
    const client = await ensureClient(conn)
    const type = String(await client.type(key))
    const base = { id: conn.id, db: conn.db, key, type, collectedAt: Date.now() }
    if (type === 'none') {
      return { ...base, ttlMs: -2, ttlText: formatTtl(-2), value: null, entries: [], total: 0, truncated: false }
    }

    const ttlMs = Number(await client.pttl(key))
    const meta = { ...base, ttlMs, ttlText: formatTtl(ttlMs) }
    let entries = []
    let total = 0
    let truncated = false

    switch (type) {
      case 'string': {
        const raw = await client.get(key)
        const text = serializeRedisValue(raw)
        total = text === null ? 0 : Buffer.byteLength(text, 'utf8')
        truncated = total > MAX_STRING_BYTES
        const value = truncated ? text.slice(0, MAX_STRING_BYTES) : text
        return { ...meta, value, entries: [], total, truncated, unit: 'bytes' }
      }
      case 'hash': {
        let cursor = '0'
        do {
          const [next, batch] = await client.hscan(key, cursor, 'MATCH', '*', 'COUNT', String(MAX_HASH_FIELDS))
          cursor = String(next)
          for (let i = 0; i < batch.length && entries.length < MAX_HASH_FIELDS; i += 2) {
            entries.push([serializeRedisValue(batch[i]), serializeRedisValue(batch[i + 1])])
          }
        } while (cursor !== '0' && entries.length < MAX_HASH_FIELDS)
        total = Number(await client.hlen(key))
        truncated = total > entries.length
        break
      }
      case 'list': {
        const raw = await client.lrange(key, 0, MAX_LIST_ITEMS - 1)
        entries = raw.map(serializeRedisValue)
        total = Number(await client.llen(key))
        truncated = total > entries.length
        break
      }
      case 'set': {
        let cursor = '0'
        do {
          const [next, batch] = await client.sscan(key, cursor, 'MATCH', '*', 'COUNT', String(MAX_SET_MEMBERS))
          cursor = String(next)
          for (const item of batch) {
            if (entries.length >= MAX_SET_MEMBERS) break
            entries.push(serializeRedisValue(item))
          }
        } while (cursor !== '0' && entries.length < MAX_SET_MEMBERS)
        total = Number(await client.scard(key))
        truncated = total > entries.length
        break
      }
      case 'zset': {
        const raw = await client.zrange(key, 0, MAX_ZSET_ITEMS - 1, 'WITHSCORES')
        for (let i = 0; i < raw.length; i += 2) {
          entries.push([serializeRedisValue(raw[i]), serializeRedisValue(raw[i + 1])])
        }
        total = Number(await client.zcard(key))
        truncated = total > entries.length
        break
      }
      case 'stream': {
        const raw = await client.xrange(key, '-', '+', 'COUNT', MAX_STREAM_ITEMS)
        entries = raw.map((item) => {
          const [id, fields] = Array.isArray(item) ? item : []
          const pairs = Array.isArray(fields) ? fields : []
          const normalized = []
          for (let i = 0; i < pairs.length; i += 2) {
            normalized.push([serializeRedisValue(pairs[i]), serializeRedisValue(pairs[i + 1])])
          }
          return { id: serializeRedisValue(id), fields: normalized }
        })
        total = Number(await client.xlen(key))
        truncated = total > entries.length
        break
      }
      default:
        return { ...meta, value: null, entries: [], total: 0, truncated: false, unsupported: true }
    }

    return { ...meta, value: entries, entries, total, truncated }
  }

  /**
   * 键值浏览的写操作。除了连接自身的安全网关，还要求请求显式带 allowWrite=true：
   * 这是「允许编辑/删除」开关在服务端的对应物，避免误触按钮直接改数据。
   */
  async function writeKey(connectionId, body = {}) {
    if (body.allowWrite !== true) throw new Error('请先打开「允许编辑/删除」开关')
    const conn = requireBrowserConnection(connectionId)
    const built = buildWriteCommand(body.op, body.payload ?? {})
    const verdict = decideRedisCommand(built.command, built.args, policyOf(conn))
    if (!verdict.allowed) throw new Error(verdict.reason)
    const syntax = validateCommandParts(built.command, built.args)
    if (!syntax.ok) throw new Error(syntax.reason)
    const client = await ensureClient(conn)
    const raw = await client.call(built.command, ...built.args)
    return {
      id: conn.id,
      key: body.payload.key,
      op: body.op,
      label: built.label,
      value: serializeRedisValue(raw),
      at: Date.now(),
    }
  }

  /** 工作台命令目录：联想与语法闸门共用同一份数据来源。 */
  function commandCatalog() {
    return commandCatalogView()
  }

  /** 工作台语法预检：只校验语法，不替代 execute 里的安全网关。 */
  function validateCommand(text) {
    return validateCommandSyntax(text)
  }

  /** 执行命令：所有命令先过网关（白名单→黑名单→只读）。 */
  async function execute(connectionId, command, args = []) {
    if (closed) throw new Error('插件正在卸载')
    const snapshot = makeSnapshot(source)
    if (snapshot.enabled !== true) throw new Error('插件未启用，请先在设置界面打开总开关')
    const conn = findConnection(snapshot, connectionId ?? snapshot.connections[0]?.id)
    if (conn === undefined) throw new Error('连接不存在')
    if (conn.type !== 'redis') throw new Error(`命令工作台目前仅支持 redis，当前连接类型为 ${conn.type}`)

    // 只把命令名归一为大写；键名/值大小写敏感，参数必须原样下发。
    const parsed = toRedisCommand(command, args)
    if (parsed === null) throw new Error('命令不能为空')
    const { base, args: fullArgs } = parsed
    const extraArgs = Array.isArray(args) ? args : (args === undefined ? [] : [args])

    // 第一道闸门（服务端硬校验，前端按钮禁用不可信）：语法与拼写的防手误检查。
    // command 与 args 分开校验，值里的空格 / 换行不会被当成新的参数。
    const syntax = validateCommandParts(command, extraArgs)
    if (!syntax.ok) {
      // 目录外命令并非一律拒绝：白名单里显式列出的命令视为用户授权，放行后仍过安全网关。
      const allowed = normalizeCommandList(policyOf(conn).allowedCommands)
      const unknown = syntax.reason?.startsWith('未知命令')
      if (!(unknown && allowed.includes(syntax.name))) throw new Error(syntax.reason)
    }

    // 第二道闸门：白名单 → 黑名单 → 只读，安全底线。
    const verdict = decideRedisCommand(base, fullArgs, policyOf(conn))
    if (!verdict.allowed) throw new Error(verdict.reason)
    const active = await ensureClient(conn)
    return active.call(base, ...fullArgs)
  }

  /** 运行状态摘要（不含凭据）。 */
  function status(id) {
    const snapshot = makeSnapshot(source)
    const conn = findConnection(snapshot, id ?? snapshot.connections[0]?.id)
    const entry = conn ? clients.get(conn.id) : undefined
    return {
      enabled: snapshot.enabled,
      connectionCount: snapshot.connections.length,
      id: conn?.id,
      connected: entry?.client?.status === 'ready',
      clientStatus: entry?.client?.status ?? 'offline',
      host: conn?.host,
      port: conn?.port,
      db: conn?.db,
      readOnly: conn?.readOnly !== false,
    }
  }

  /** 配置变化：连接参数变了就断开对应连接，下次使用时按新配置重建。 */
  function onChange() {
    if (closed) return
    const snapshot = makeSnapshot(source)
    const liveIds = new Set(snapshot.connections.map((c) => c.id))
    for (const id of [...clients.keys()]) {
      if (!liveIds.has(id)) void disconnectOne(id)
    }
  }

  /**
   * 迁移旧配置：把仍留在配置层的明文密码搬进凭据库，然后清空配置里的明文。
   *
   * 触发时机是插件加载后拿到 settings 服务时；只有确实存在明文密码才会写配置，
   * 正常情况下这是一次性动作，之后配置层不再有密码原文。
   *
   * 迁移失败不阻塞插件：明文仍在配置里，运行时照样能用（见 resolvePassword）。
   */
  async function migratePlaintextPasswords(settings) {
    if (closed) return
    const snapshot = makeSnapshot(source)
    const withPlaintext = snapshot.connections.filter(
      (conn) => typeof conn.password === 'string' && conn.password !== '',
    )
    if (withPlaintext.length === 0) return

    let changed = false
    const next = []
    for (const conn of snapshot.connections) {
      if (typeof conn.password !== 'string' || conn.password === '') {
        next.push(conn)
        continue
      }
      const ok = await credentialStore.writePassword(conn.id, conn.password)
      if (!ok) {
        next.push(conn)
        continue
      }
      changed = true
      // 配置层只留引用，不再留明文；连 password 键一起去掉。
      const { password, ...rest } = conn
      void password
      next.push({ ...rest, credentialRef: credentialKeyFor(conn.id) })
    }
    if (!changed) return
    try {
      await settings.mutate(BRIDGE_NAMESPACE, [
        { op: 'set', path: ['connections'], value: next },
      ])
    } catch {
      // 写入失败（例如与他人改动冲突）：保留明文，运行时仍可连接。
    }
  }

  /** 清理凭据库里已无对应连接的孤儿记录。 */
  async function pruneCredentialOrphans(liveConnectionIds) {
    await credentialStore.pruneOrphans(liveConnectionIds)
  }

  ctx.provide('@sduwall/dsh-wall-mdb-manager', {
    execute,
    probe: probeConnection,
    status,
    listConnections,
    mergeConnectionSecrets,
    pruneCredentialOrphans,
    serverInfo,
    browseKeys,
    keyDetail,
    writeKey,
    commandCatalog,
    validateCommand,
  })

  ctx.inject(['settings'], (sctx) => {
    sctx.on('settings/document-updated', (ns) => {
      if (ns === BRIDGE_NAMESPACE) onChange()
    })
    // 旧配置里的明文密码一次性搬进凭据库。
    void migratePlaintextPasswords(sctx.settings)
  })

  ctx.inject(['webServer'], (wctx) => {
    wctx.effect(() => registerBridgeRoutes(wctx, {
      probe: (id) => probeConnection(id),
      status: (id) => status(id),
      listConnections,
      mergeConnectionSecrets,
      pruneCredentialOrphans,
      // 目录列表统一由服务端补齐祖先并排序，前端不需要重复这套规则。
      normalizeFolders: (list) => expandFolderPaths(list),
      serverInfo: (id) => serverInfo(id),
      browseKeys: (body) => browseKeys(body.connectionId, body),
      keyDetail: (body) => keyDetail(body.connectionId, body.key),
      writeKey: (body) => writeKey(body.connectionId, body),
      commandCatalog,
      execute: (body) => execute(body.connectionId, body.command, body.args),
    }))
  })

  return async () => {
    closed = true
    await disconnectAll()
  }
}
