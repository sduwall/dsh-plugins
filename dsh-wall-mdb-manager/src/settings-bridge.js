import { serializeRedisValue } from './redis-value.js'

/**
 * 回环配置桥：把本插件的 settings 命名空间与运行状态暴露给同源的设置界面。
 *
 * DSH 官方 settings RPC 有命名空间白名单，仓库外插件无法直接读写自己的段，
 * 所以这里自建路由。该桥能写入 Redis 密码，默认只接受本机回环来源。
 */
export const BRIDGE_PREFIX = '/api/@sduwall/dsh-wall-mdb-manager'
export const BRIDGE_NAMESPACE = '@sduwall/dsh-wall-mdb-manager'

/** 配置体很小，64KB 足够；限制长度避免无界读取。 */
const MAX_BODY_BYTES = 64 * 1024

/** 判断请求是否来自回环地址（兼容 IPv4-mapped IPv6）。 */
export function isLoopbackRequest(req) {
  const address = req.socket?.remoteAddress
  if (typeof address !== 'string' || address === '') return false
  if (address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1') return true
  if (address.startsWith('::ffff:')) return address.slice(7).startsWith('127.')
  return address.startsWith('127.')
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json;charset=UTF-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

/** settings.describe 的描述符 → 浏览器安全视图（已脱敏）。 */
export function toWireView(descriptor) {
  return {
    ns: descriptor.ns,
    value: descriptor.value,
    user: descriptor.user,
    base: descriptor.base,
    secrets: descriptor.secrets ?? [],
    revision: descriptor.revision,
    schema: descriptor.schema,
  }
}

/** 校验 mutate 操作：只允许 set/unset，路径必须是非空字符串数组。 */
export function validateOps(ops) {
  if (!Array.isArray(ops) || ops.length === 0) return { ok: false, message: 'ops 不能为空' }
  for (const op of ops) {
    if (op?.op !== 'set' && op?.op !== 'unset') {
      return { ok: false, message: `不支持的操作：${op?.op}` }
    }
    if (!Array.isArray(op.path) || op.path.length === 0) {
      return { ok: false, message: 'path 必须是非空的字段名数组' }
    }
    if (op.path.some((segment) => typeof segment !== 'string' || segment === '')) {
      return { ok: false, message: 'path 的每一段都必须是非空字符串' }
    }
  }
  return { ok: true, ops }
}

/**
 * 注册桥路由。
 * - POST /describe → 脱敏配置视图
 * - POST /mutate   → 按 ops + expectedRevision 精确改字段
 * - POST /probe    → 用已保存配置试连 Redis
 * - POST /status   → 当前服务状态与生效策略摘要
 */
export function registerBridgeRoutes(ctx, hooks = {}) {
  /** 来源 + 方法 + 错误收敛 */
  const base = (handler) => async (req, res) => {
    if (!isLoopbackRequest(req)) {
      return sendJson(res, 403, { ok: false, code: 'forbidden', message: '仅允许本机访问' })
    }
    if (req.method !== 'POST') {
      return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 POST' })
    }
    try {
      await handler(req, res)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      sendJson(res, 200, { ok: false, code: 'rejected', message })
    }
  }

  /** 需要 settings 的路由再过一道服务存在性检查 */
  const guard = (handler) =>
    base(async (req, res) => {
      const settings = ctx.get('settings')
      if (settings === undefined) {
        return sendJson(res, 200, {
          ok: false,
          code: 'settings-absent',
          message: '当前部署未组合 settings 服务，无法通过界面保存配置',
        })
      }
      await handler(req, res, settings)
    })

  const readDescriptor = (settings) =>
    settings.describe({ redactSecrets: true }).find((item) => item.ns === BRIDGE_NAMESPACE)

  const disposeDescribe = ctx.webServer.register({
    kind: 'exact',
    path: `${BRIDGE_PREFIX}/describe`,
    handler: guard(async (req, res, settings) => {
      const descriptor = readDescriptor(settings)
      if (descriptor === undefined) {
        return sendJson(res, 200, {
          ok: false,
          code: 'namespace-unregistered',
          message: '插件尚未注册配置命名空间',
        })
      }
      sendJson(res, 200, { ok: true, value: toWireView(descriptor), writable: settings.writable })
    }),
  })

  const disposeMutate = ctx.webServer.register({
    kind: 'exact',
    path: `${BRIDGE_PREFIX}/mutate`,
    handler: guard(async (req, res, settings) => {
      const body = await readJsonBody(req)
      const verdict = validateOps(body.ops)
      if (!verdict.ok) {
        return sendJson(res, 200, { ok: false, code: 'rejected', message: verdict.message })
      }
      await settings.mutate(
        BRIDGE_NAMESPACE,
        verdict.ops,
        typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined,
      )
      const descriptor = readDescriptor(settings)
      sendJson(res, 200, {
        ok: true,
        value: descriptor ? toWireView(descriptor) : undefined,
        writable: settings.writable,
      })
    }),
  })

  const disposeProbe =
    hooks.probe === undefined
      ? undefined
      : ctx.webServer.register({
          kind: 'exact',
          path: `${BRIDGE_PREFIX}/probe`,
          handler: base(async (req, res) => {
            const body = await readJsonBody(req)
            sendJson(res, 200, { ok: true, value: await hooks.probe(body.connectionId) })
          }),
        })

  const disposeStatus =
    hooks.status === undefined
      ? undefined
      : ctx.webServer.register({
          kind: 'exact',
          path: `${BRIDGE_PREFIX}/status`,
          handler: base(async (req, res) => {
            const body = await readJsonBody(req)
            sendJson(res, 200, { ok: true, value: hooks.status(body.connectionId) })
          }),
        })

  /** 连接列表：脱敏视图，供工作台的连接下拉使用。 */
  const disposeConnections =
    hooks.listConnections === undefined
      ? undefined
      : ctx.webServer.register({
          kind: 'exact',
          path: `${BRIDGE_PREFIX}/connections`,
          handler: base(async (req, res) => {
            sendJson(res, 200, { ok: true, value: await hooks.listConnections() })
          }),
        })

  /**
   * 保存连接列表：浏览器提交脱敏数组，服务端把密码写进凭据库，
   * 配置层只保留引用。走整体替换而非逐字段 ops，
   * 因为 settings.mutate 对新增数组索引有严格校验。
   * 请求体可带 folders（目录路径数组）：与连接列表在同一次 mutate 里写入，
   * 避免「连接已存、目录没存」这种中间态。
   */
  const disposeSaveConnections =
    hooks.mergeConnectionSecrets === undefined
      ? undefined
      : ctx.webServer.register({
          kind: 'exact',
          path: `${BRIDGE_PREFIX}/save-connections`,
          handler: guard(async (req, res, settings) => {
            const body = await readJsonBody(req)
            if (!Array.isArray(body.connections)) {
              return sendJson(res, 200, { ok: false, code: 'rejected', message: 'connections 必须是数组' })
            }
            const real = await hooks.mergeConnectionSecrets(body.connections)
            const ops = [{ op: 'set', path: ['connections'], value: real }]
            if (body.folders !== undefined) {
              if (!Array.isArray(body.folders)) {
                return sendJson(res, 200, { ok: false, code: 'rejected', message: 'folders 必须是数组' })
              }
              const folders = hooks.normalizeFolders === undefined
                ? body.folders
                : hooks.normalizeFolders(body.folders)
              ops.push({ op: 'set', path: ['folders'], value: folders })
            }
            await settings.mutate(
              BRIDGE_NAMESPACE,
              ops,
              typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined,
            )
            // 被删除的连接，其凭据记录一并清理，避免凭据库里留下孤儿。
            if (hooks.pruneCredentialOrphans !== undefined) {
              await hooks.pruneCredentialOrphans(real.map((item) => item?.id).filter(Boolean))
            }
            const descriptor = readDescriptor(settings)
            sendJson(res, 200, { ok: true, value: descriptor ? toWireView(descriptor) : undefined, writable: settings.writable })
          }),
        })

  /** 服务器信息：固定只读采集，不走用户命令网关。 */
  const disposeServerInfo =
    hooks.serverInfo === undefined
      ? undefined
      : ctx.webServer.register({
          kind: 'exact',
          path: `${BRIDGE_PREFIX}/server-info`,
          handler: base(async (req, res) => {
            const body = await readJsonBody(req)
            sendJson(res, 200, { ok: true, value: await hooks.serverInfo(body.connectionId) })
          }),
        })

  /** 键值浏览：SCAN 键列表与左侧键树。 */
  const disposeBrowseKeys =
    hooks.browseKeys === undefined
      ? undefined
      : ctx.webServer.register({
          kind: 'exact',
          path: `${BRIDGE_PREFIX}/key-browser/keys`,
          handler: base(async (req, res) => {
            const body = await readJsonBody(req)
            sendJson(res, 200, { ok: true, value: await hooks.browseKeys(body) })
          }),
        })

  /** 键值浏览：按类型读取单个键的 TTL 与内容。 */
  const disposeKeyDetail =
    hooks.keyDetail === undefined
      ? undefined
      : ctx.webServer.register({
          kind: 'exact',
          path: `${BRIDGE_PREFIX}/key-browser/detail`,
          handler: base(async (req, res) => {
            const body = await readJsonBody(req)
            sendJson(res, 200, { ok: true, value: await hooks.keyDetail(body) })
          }),
        })

  /** 键值浏览：编辑/删除。必须显式携带 allowWrite，服务端再做安全网关判定。 */
  const disposeKeyWrite =
    hooks.writeKey === undefined
      ? undefined
      : ctx.webServer.register({
          kind: 'exact',
          path: `${BRIDGE_PREFIX}/key-browser/write`,
          handler: base(async (req, res) => {
            const body = await readJsonBody(req)
            try {
              sendJson(res, 200, { ok: true, value: await hooks.writeKey(body) })
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              sendJson(res, 200, { ok: false, code: 'write-rejected', message })
            }
          }),
        })

  /** 命令目录：供输入框联想与语法预检使用。 */
  const disposeCommands =
    hooks.commandCatalog === undefined
      ? undefined
      : ctx.webServer.register({
          kind: 'exact',
          path: `${BRIDGE_PREFIX}/commands`,
          handler: base(async (req, res) => {
            sendJson(res, 200, { ok: true, value: hooks.commandCatalog() })
          }),
        })

  /** 执行命令：命令与参数来自请求体，网关判定在 hooks.execute 内部完成。 */
  const disposeExecute =
    hooks.execute === undefined
      ? undefined
      : ctx.webServer.register({
          kind: 'exact',
          path: `${BRIDGE_PREFIX}/execute`,
          handler: base(async (req, res) => {
            const body = await readJsonBody(req)
            try {
              const value = await hooks.execute(body)
              sendJson(res, 200, { ok: true, value: serializeRedisValue(value) })
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              sendJson(res, 200, { ok: false, code: 'command-rejected', message })
            }
          }),
        })

  return () => {
    disposeDescribe()
    disposeMutate()
    disposeProbe?.()
    disposeStatus?.()
    disposeConnections?.()
    disposeSaveConnections?.()
    disposeServerInfo?.()
    disposeBrowseKeys?.()
    disposeKeyDetail?.()
    disposeKeyWrite?.()
    disposeCommands?.()
    disposeExecute?.()
  }
}
