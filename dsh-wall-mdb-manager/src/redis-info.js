/**
 * Redis 服务器信息采集与解析（纯逻辑）。
 *
 * 安全定位：采集函数只执行**固定的只读命令**（INFO / CONFIG GET maxclients），
 * 命令名写死在代码里，不接受任何用户输入，因此不经过用户命令网关也不会
 * 带来写入风险。返回给浏览器的字段经过白名单挑选，绝不回传原始 INFO 文本
 * （原始文本可能包含受管服务的连接串等敏感信息）。
 */

/** 关注字段：section.key → 输出别名。 */
const FIELD_MAP = Object.freeze({
  'server.redis_version': 'version',
  'server.redis_mode': 'mode',
  'server.uptime_in_seconds': 'uptimeSeconds',
  'server.uptime_in_days': 'uptimeDays',
  'server.tcp_port': 'tcpPort',
  'server.process_id': 'processId',
  'clients.connected_clients': 'connectedClients',
  'clients.blocked_clients': 'blockedClients',
  'clients.maxclients': 'maxClientsFromInfo',
  'clients.client_recent_max_input_buffer': 'clientMaxInputBuffer',
  'memory.used_memory': 'usedMemoryBytes',
  'memory.used_memory_human': 'usedMemory',
  'memory.used_memory_peak_human': 'usedMemoryPeak',
  'memory.maxmemory': 'maxMemoryBytes',
  'memory.maxmemory_human': 'maxMemory',
  'memory.maxmemory_policy': 'maxMemoryPolicy',
  'stats.total_connections_received': 'totalConnectionsReceived',
  'stats.total_commands_processed': 'totalCommandsProcessed',
  'stats.keyspace_hits': 'keyspaceHits',
  'stats.keyspace_misses': 'keyspaceMisses',
  'stats.expired_keys': 'expiredKeys',
  'stats.evicted_keys': 'evictedKeys',
  'persistence.rdb_last_save_time': 'rdbLastSaveTime',
  'persistence.rdb_bgsave_in_progress': 'rdbBgsaveInProgress',
  'replication.role': 'role',
  'replication.connected_slaves': 'connectedSlaves',
  'keyspace.db0': 'keyspaceDb0',
})

/** INFO 文本按段解析为扁平的 `section.key` 映射。 */
export function parseInfo(text) {
  const result = {}
  let section = ''
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '') continue
    if (line.startsWith('#')) {
      section = line.replace(/^#+\s*/, '').trim().toLowerCase()
      continue
    }
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim()
    const value = line.slice(colon + 1).trim()
    result[section ? `${section}.${key}` : key] = value
  }
  return result
}

/** 把数值字符串转成数字；非数字原样返回字符串（如 `master`、`noeviction`）。 */
function coerce(value) {
  if (value === undefined || value === '') return undefined
  if (/^-?\d+$/.test(value)) {
    const num = Number(value)
    return Number.isSafeInteger(num) ? num : value
  }
  if (/^-?\d+\.\d+$/.test(value)) return Number(value)
  return value
}

/**
 * 把 INFO 扁平映射 + CONFIG GET maxclients 结果整理成浏览器可展示的安全摘要。
 * 只输出 FIELD_MAP 里列出的字段，其他任何内容（含未知字段、原始文本）都不回传。
 */
export function buildInfoSummary(infoText, configGetResult) {
  const flat = parseInfo(infoText)
  const summary = {}
  for (const [sourceKey, alias] of Object.entries(FIELD_MAP)) {
    const value = coerce(flat[sourceKey])
    if (value !== undefined) summary[alias] = value
  }
  // CONFIG GET maxclients 返回 ['maxclients', '10000']；INFO 段有时也带该值。
  let maxClients
  if (Array.isArray(configGetResult)) {
    const idx = configGetResult.findIndex((item) => String(item).toLowerCase() === 'maxclients')
    if (idx >= 0 && idx + 1 < configGetResult.length) maxClients = coerce(configGetResult[idx + 1])
  } else if (configGetResult && typeof configGetResult === 'object') {
    maxClients = coerce(configGetResult.maxclients)
  }
  if (maxClients === undefined) maxClients = summary.maxClientsFromInfo
  if (maxClients !== undefined) summary.maxClients = maxClients
  delete summary.maxClientsFromInfo

  // 命中率：hits / (hits + misses)，保留 1 位小数百分比。
  const hits = summary.keyspaceHits
  const misses = summary.keyspaceMisses
  if (typeof hits === 'number' && typeof misses === 'number' && hits + misses > 0) {
    summary.hitRatePercent = Math.round((hits / (hits + misses)) * 1000) / 10
  }
  return summary
}

/** 采集固定只读信息。client 由调用方提供，命令全程写死，无用户输入。 */
export async function collectServerInfo(client) {
  const results = await Promise.allSettled([
    client.info(),
    client.config('GET', 'maxclients'),
    client.dbsize(),
  ])
  const info = results[0].status === 'fulfilled' ? results[0].value : ''
  const config = results[1].status === 'fulfilled' ? results[1].value : undefined
  const dbsize = results[2].status === 'fulfilled' ? results[2].value : undefined
  const summary = buildInfoSummary(info, config)
  if (typeof dbsize === 'number') summary.dbSize = dbsize
  summary.infoAvailable = results[0].status === 'fulfilled' && String(info).length > 0
  return summary
}
