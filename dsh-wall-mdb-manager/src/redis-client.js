/**
 * ioredis 客户端工厂与连接测试。
 *
 * 这里刻意把 Redis 构造函数作为参数传入：宿主侧用真正的 ioredis，
 * 单元测试可以传一个假构造函数，不需要为了测生命周期去起 Redis 服务。
 */

/** 由配置生成 ioredis 选项；敏感字段只在有值时才放进对象。 */
export function buildRedisOptions(config = {}) {
  const options = {
    host: config.host || '127.0.0.1',
    port: Number(config.port ?? 6379),
    db: Number(config.db ?? 0),
    lazyConnect: true,
    // 连接断开时宁可让调用方拿到明确错误，也不要把命令静默排进离线队列，
    // 否则「只读配置」会在重连期间出现行为不一致。
    enableOfflineQueue: false,
    connectTimeout: Number(config.connectTimeout ?? 5000),
    commandTimeout: Number(config.commandTimeout ?? 5000),
    maxRetriesPerRequest: Number(config.maxRetriesPerRequest ?? 1),
    retryStrategy: (times) => Math.min(times * 200, 2000),
  }
  if (config.username) options.username = config.username
  if (config.password) options.password = config.password
  if (config.tls) options.tls = {}
  return options
}

/** 创建客户端。RedisCtor 由调用方注入，便于测试替换。 */
export function createRedisClient(config, RedisCtor) {
  return new RedisCtor(buildRedisOptions(config))
}

/** 确保客户端处于可用状态；重复调用是安全的。 */
export async function ensureConnected(client) {
  const status = client.status
  if (status === 'ready') return
  if (status === 'connecting' || status === 'reconnecting') return
  await client.connect()
}

/** 关闭客户端。quit 失败时强制 disconnect，避免卸载时留下悬挂连接。 */
export async function closeClient(client) {
  if (client === undefined || client === null) return
  try {
    if (client.status === 'ready') await client.quit()
    else client.disconnect()
  } catch {
    try {
      client.disconnect()
    } catch {
      // 连接对象可能已被外部销毁，忽略即可
    }
  }
}

/**
 * 用当前已保存的配置试连一次 Redis。
 *
 * 连接测试只做 PING + INFO server：不写任何数据，也不执行用户配置的命令。
 * 返回里绝不包含 password / username 等凭据内容。
 */
export async function probeRedis(config, RedisCtor) {
  const client = createRedisClient(config, RedisCtor)
  const started = Date.now()
  try {
    await client.connect()
    const pong = await client.ping()
    if (String(pong).toUpperCase() !== 'PONG') {
      return { reachable: false, message: `PING 返回了意外结果：${String(pong)}` }
    }
    let version = ''
    try {
      const info = String(await client.info('server'))
      version = /redis_version:([^\r\n]+)/.exec(info)?.[1] ?? ''
    } catch {
      // 某些受管 Redis 禁用 INFO；PING 成功已经足够证明可连接
    }
    return {
      reachable: true,
      message: '连接成功',
      version,
      latencyMs: Date.now() - started,
      db: Number(config.db ?? 0),
    }
  } catch (error) {
    return {
      reachable: false,
      message: error instanceof Error ? error.message : String(error),
    }
  } finally {
    await closeClient(client)
  }
}
