/**
 * 凭据服务假实现，接口契约对齐 @deepseek-ai/dsh-credentials。
 *
 * 关键点：
 *   - key 必须是 `<scope>/<id>` 两段，且每段匹配 `^[a-z][a-z0-9-]*$`；
 *     违反时插件侧的 credentialKey 会抛 TypeError，这里如实复现该行为。
 *   - modifyRecord 是唯一写入路径；返回 undefined 表示不改动。
 *   - record 有两种 kind：api-key 与 grant；我们用 grant 存密码载荷。
 *   - 值永不进入 describe / list 的返回值。
 *
 * 这里刻意不 import 宿主包：@deepseek-ai/dsh-credentials 不是本插件的依赖，
 * 测试不应为了校验一个语法常量而引入宿主私有依赖。
 */

/** 凭据 key 的段语法，与宿主 KEY_SEGMENT_PATTERN 一致。 */
export const KEY_SEGMENT_PATTERN = /^[a-z][a-z0-9-]*$/

/**
 * 断言某个 key 是合法的凭据 key（两段 + 每段语法合规）。
 * 用于验证插件生成的 key 符合宿主语法，而不是随手拼的字符串。
 */
export function assertValidCredentialKey(key) {
  const segments = String(key).split('/')
  if (segments.length !== 2) throw new Error(`凭据 key "${key}" 必须是 "<scope>/<id>"`)
  for (const segment of segments) {
    if (!KEY_SEGMENT_PATTERN.test(segment)) {
      throw new Error(`凭据 key 段 "${segment}" 不符合 ${KEY_SEGMENT_PATTERN}`)
    }
  }
}

export class FakeCredentialService {
  constructor() {
    /** @type {Map<string, object>} */
    this.records = new Map()
    /** 记录所有写入调用，便于断言「密码确实写进了凭据库」。 */
    this.writes = []
  }

  async readRecord(key) {
    return this.records.get(key)
  }

  async describeRecord(key) {
    const record = this.records.get(key)
    return {
      configured: record !== undefined,
      kind: record?.kind,
      writable: true,
    }
  }

  async listRecords() {
    return [...this.records.keys()].map((key) => ({ key, kind: this.records.get(key)?.kind }))
  }

  async modifyRecord(key, mutator) {
    const next = await mutator(this.records.get(key))
    if (next === undefined) return
    this.records.set(key, next)
    this.writes.push({ key, record: next })
  }

  async deleteRecord(key) {
    this.records.delete(key)
  }

  // 下面这些是 ref 空间的接口，本插件不用，但保持假实现完整。
  async resolve() {
    return undefined
  }

  async describe() {
    return { configured: false, writable: true }
  }

  async set() {
    throw new Error('本插件不应使用 ref 空间')
  }

  async unset() {
    throw new Error('本插件不应使用 ref 空间')
  }
}
