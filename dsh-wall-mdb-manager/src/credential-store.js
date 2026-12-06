/**
 * 凭据存储：把连接密码放进宿主的凭据服务，配置层只留引用。
 *
 * 依据 DSH 凭据服务的分工约定（@deepseek-ai/dsh-credentials）：
 *   - 配置承载引用，不承载密钥；
 *   - 凭据记录由 owner 独占寻址（`<scope>/<id>`）；
 *   - 值永不进入配置界面，界面只呈现「是否已设置」。
 *
 * 本模块用 record（而非 ref）保存密码：ref 走的是 POSIX 标识符的扁平命名空间，
 * 面向环境变量；而连接密码属于「插件自己的一个寻址单位」，record 的
 * `<scope>/<id>` 语义更贴切，也天然隔离了其他插件的记录。
 *
 * 依赖注入的凭据服务可缺席（宿主未组合 credentials 时），此时所有操作
 * 退化为「未设置」，插件照常加载，不阻塞配置界面。
 */

import {
  CREDENTIAL_SCOPE,
  credentialKeyFor,
  isOwnCredentialKey,
  normalizeCredentialId,
} from './credential-key.js'

/** record 的载荷格式：grant 类型，payload 由本插件独占解释。 */
const RECORD_KIND = 'grant'

/**
 * 从 ctx 取凭据服务。
 *
 * 凭据服务不是插件的硬依赖，所以不能用 inject 声明（否则宿主没组合该服务时
 * 插件无法加载）。这里按需惰性获取，缺席时返回 undefined。
 */
export function resolveCredentialsService(ctx) {
  try {
    return ctx.get('credentials', false)
  } catch {
    return undefined
  }
}

/** 密码载荷在 record 里的存放位置。 */
function passwordOf(record) {
  const payload = record?.payload
  if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
    const value = payload.password
    return typeof value === 'string' && value !== '' ? value : undefined
  }
  return undefined
}

/**
 * 凭据存储句柄。所有方法在凭据服务缺席时都安全返回「未设置」，
 * 不会抛错——插件仍可加载，只是密码无处安放。
 */
export class CredentialStore {
  /**
   * @param {object} ctx cordis 上下文
   */
  constructor(ctx) {
    this.ctx = ctx
  }

  /** 凭据服务是否可用。 */
  get available() {
    return resolveCredentialsService(this.ctx) !== undefined
  }

  /**
   * 读出某条连接的密码。
   * @param {string} connectionId 连接标识
   * @returns {Promise<string | undefined>} 未设置或服务缺席时为 undefined
   */
  async readPassword(connectionId) {
    const service = resolveCredentialsService(this.ctx)
    if (service === undefined) return undefined
    const key = credentialKeyFor(connectionId)
    try {
      const record = await service.readRecord(key)
      return passwordOf(record)
    } catch {
      // 记录不存在或格式非法：视为未设置，不让读密码失败拖垮整条链路。
      return undefined
    }
  }

  /**
   * 查询某条连接的密码是否已设置。
   * 界面用它显示「已设置」标记，而不暴露值本身。
   */
  async hasPassword(connectionId) {
    const service = resolveCredentialsService(this.ctx)
    if (service === undefined) return false
    const key = credentialKeyFor(connectionId)
    try {
      const info = await service.describeRecord(key)
      return info?.configured === true
    } catch {
      return false
    }
  }

  /**
   * 写入某条连接的密码。
   *
   * @param {string} connectionId 连接标识
   * @param {string} password 明文密码（仅在服务端与凭据服务之间流转）
   * @returns {Promise<boolean>} 是否写入成功
   */
  async writePassword(connectionId, password) {
    const service = resolveCredentialsService(this.ctx)
    if (service === undefined) return false
    if (typeof password !== 'string' || password === '') return false
    const key = credentialKeyFor(connectionId)
    try {
      await service.modifyRecord(key, async () => ({
        kind: RECORD_KIND,
        payload: { password },
      }))
      return true
    } catch {
      return false
    }
  }

  /**
   * 删除某条连接的密码记录。
   * 删除连接时同步调用，避免凭据库里留下孤儿记录。
   */
  async deletePassword(connectionId) {
    const service = resolveCredentialsService(this.ctx)
    if (service === undefined) return false
    const key = credentialKeyFor(connectionId)
    try {
      await service.deleteRecord(key)
      return true
    } catch {
      return false
    }
  }

  /**
   * 列出本插件在凭据库里的记录 key。
   * 凭据库是全局共享的，这里只取本插件 scope 前缀的记录。
   */
  async listOwnKeys() {
    const service = resolveCredentialsService(this.ctx)
    if (service === undefined) return []
    try {
      const entries = await service.listRecords()
      return (entries ?? [])
        .map((entry) => entry?.key)
        .filter((key) => typeof key === 'string' && isOwnCredentialKey(key))
    } catch {
      return []
    }
  }

  /**
   * 清理不再对应任何连接的孤儿记录。
   *
   * @param {Iterable<string>} liveConnectionIds 当前仍存在的连接标识
   * @returns {Promise<number>} 清理掉的记录数
   */
  async pruneOrphans(liveConnectionIds) {
    const live = new Set(
      [...(liveConnectionIds ?? [])].map((id) => normalizeCredentialId(id)),
    )
    const keys = await this.listOwnKeys()
    let removed = 0
    for (const key of keys) {
      const id = key.slice(CREDENTIAL_SCOPE.length + 1)
      if (live.has(id)) continue
      await this.deletePassword(id)
      removed++
    }
    return removed
  }
}
