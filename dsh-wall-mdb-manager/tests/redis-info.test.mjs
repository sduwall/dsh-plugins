import test from 'node:test'
import assert from 'node:assert/strict'
import { collectServerInfo, parseInfo, buildInfoSummary } from '../src/redis-info.js'

const SAMPLE = `
# Server
redis_version:7.4.10
redis_mode:standalone
uptime_in_seconds:1000
uptime_in_days:0
tcp_port:6379
# Clients
connected_clients:3
blocked_clients:0
# Memory
used_memory:1048576
used_memory_human:1.00M
maxmemory:2097152
maxmemory_human:2.00M
maxmemory_policy:noeviction
# Stats
total_connections_received:42
keyspace_hits:75
keyspace_misses:25
# Replication
role:master
connected_slaves:0
`

test('INFO 文本按段解析为扁平键值', () => {
  const flat = parseInfo(SAMPLE)
  assert.equal(flat['server.redis_version'], '7.4.10')
  assert.equal(flat['clients.connected_clients'], '3')
  assert.equal(flat['memory.used_memory_human'], '1.00M')
})

test('摘要只输出白名单字段，不回传原始 INFO 文本', () => {
  const summary = buildInfoSummary(SAMPLE, ['maxclients', '10000'])
  assert.equal(summary.version, '7.4.10')
  assert.equal(summary.connectedClients, 3)
  assert.equal(summary.maxClients, 10000)
  assert.equal(summary.maxMemory, '2.00M')
  assert.equal(summary.hitRatePercent, 75)
  const text = JSON.stringify(summary)
  assert.equal(text.includes('tcp_port'), false)
  assert.equal(text.includes('# Server'), false)
})

test('CONFIG GET 不可用时回退到 INFO 中的 maxclients', () => {
  const withInfoMax = `${SAMPLE}\nmaxclients:8888\n`
  const summary = buildInfoSummary(withInfoMax, undefined)
  // 无 section 的裸字段落在根路径，不在白名单映射里；回退应来自 clients 段。
  assert.equal(summary.maxClients, undefined)
  const inClients = SAMPLE.replace('connected_clients:3', 'connected_clients:3\nmaxclients:7777')
  assert.equal(buildInfoSummary(inClients, undefined).maxClients, 7777)
})

test('命中率在零样本时不产生除法错误', () => {
  const summary = buildInfoSummary('# Stats\nkeyspace_hits:0\nkeyspace_misses:0', undefined)
  assert.equal(summary.hitRatePercent, undefined)
})

test('collectServerInfo 用注入的假客户端采集，命令固定为只读', async () => {
  const calls = []
  const fake = {
    async info(...args) { calls.push(['INFO', ...args]); return SAMPLE },
    async config(...args) { calls.push(['CONFIG', ...args]); return ['maxclients', '10000'] },
    async dbsize(...args) { calls.push(['DBSIZE', ...args]); return 7 },
  }
  const result = await collectServerInfo(fake)
  assert.equal(result.dbSize, 7)
  assert.equal(result.maxClients, 10000)
  assert.equal(result.infoAvailable, true)
  assert.deepEqual(calls.map((c) => c[0]).sort(), ['CONFIG', 'DBSIZE', 'INFO'])
})

test('采集时单项命令失败不影响其他指标', async () => {
  const fake = {
    async info() { return SAMPLE },
    async config() { throw new Error('ACL denied') },
    async dbsize() { throw new Error('timeout') },
  }
  const result = await collectServerInfo(fake)
  assert.equal(result.version, '7.4.10')
  assert.equal(result.maxClients, undefined)
  assert.equal(result.dbSize, undefined)
})
