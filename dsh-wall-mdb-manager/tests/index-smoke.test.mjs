import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '../src/index.js'
import { FakeCredentialService, assertValidCredentialKey } from './fake-credentials.mjs'

/**
 * 插件装配冒烟测试：不需要真的 Redis。
 * 被拒的命令会在建连之前就被网关挡住，因此这里不会触碰网络。
 *
 * 凭据服务是可选依赖：默认注入一个假实现，让密码走凭据库；
 * 也允许不注入，用来验证「宿主没有凭据服务时插件仍可加载」。
 */
async function withPlugin(config, fn, options = {}) {
  const root = new Context()
  const credentials = options.credentials ?? new FakeCredentialService()
  if (options.withCredentials !== false) {
    root.provide('credentials', credentials)
  }
  await root.plugin(plugin, config)
  try {
    await fn(root.get('@sduwall/dsh-wall-mdb-manager'), credentials)
  } finally {
    await root.fiber.dispose()
  }
}

const conn = (overrides = {}) => ({
  id: 'c1', name: '测试连接', host: '127.0.0.1', port: 6379, db: 0,
  username: '', readOnly: true, blockedCommands: [], allowedCommands: [],
  ...overrides,
})

test('插件提供 @sduwall/dsh-wall-mdb-manager 服务，只读模式拒绝写命令且不建连', async () => {
  await withPlugin(
    { enabled: true, connections: [conn({ readOnly: true })] },
    async (service) => {
      assert.equal(typeof service.execute, 'function')
      assert.equal(typeof service.listConnections, 'function')
      await assert.rejects(() => service.execute('c1', 'SET', ['k', 'v']), /只读模式/)
      const status = service.status('c1')
      assert.equal(status.enabled, true)
      assert.equal(status.connectionCount, 1)
      assert.equal(status.connected, false)
      assert.equal(JSON.stringify(status).includes('password'), false)
    },
  )
})

test('服务端语法闸门在建连前拦住拼错命令与参数错误', async () => {
  await withPlugin(
    { enabled: true, connections: [conn({ readOnly: true })] },
    async (service) => {
      // 拼错的命令不应被当作写命令下发，而应被语法闸门明确拒绝。
      await assert.rejects(() => service.execute('c1', 'SETT', ['k', 'v']), /未知命令 SETT/)
      // 参数个数不对的命令在建连前就被拦住，不会发给 Redis 自己报错。
      await assert.rejects(() => service.execute('c1', 'GET'), /至少需要 1 个参数/)
      const status = service.status('c1')
      assert.equal(status.connected, false, '被语法闸门拒绝时不应建立连接')
    },
  )
})

test('只读关闭时高危命令仍被黑名单拒绝', async () => {
  await withPlugin(
    {
      enabled: true,
      connections: [conn({ readOnly: false, blockedCommands: ['FLUSHALL'] })],
    },
    async (service) => {
      await assert.rejects(() => service.execute('c1', 'FLUSHALL'), /高危指令/)
    },
  )
})

test('插件未启用时即使命令合法也不会建连', async () => {
  await withPlugin(
    { enabled: false, connections: [conn()] },
    async (service) => {
      await assert.rejects(() => service.execute('c1', 'GET', ['k']), /未启用/)
    },
  )
})

test('不存在的连接被明确拒绝', async () => {
  await withPlugin(
    { enabled: true, connections: [conn()] },
    async (service) => {
      await assert.rejects(() => service.execute('missing', 'GET', ['k']), /连接不存在/)
    },
  )
})

test('listConnections 脱敏：password 原文不出现', async () => {
  await withPlugin(
    { enabled: true, connections: [conn({ password: 'super-secret-value' })] },
    async (service) => {
      const list = await service.listConnections()
      const text = JSON.stringify(list)
      assert.equal(text.includes('super-secret-value'), false)
      assert.equal(list.connections.length, 1)
      assert.equal(list.connections[0].passwordSet, true, '明文密码仍在配置中时应报告已设置')
    },
  )
})

test('mergeConnectionSecrets 把密码写进凭据库，配置层只留引用', async () => {
  await withPlugin(
    { enabled: true, connections: [conn({ password: 'kept-secret' })] },
    async (service, credentials) => {
      const publicList = [{ id: 'c1', name: '改名', host: 'new-host', port: 6379 }]
      const merged = await service.mergeConnectionSecrets(publicList)
      assert.equal(merged.length, 1)
      assert.equal(merged[0].name, '改名')
      assert.equal(merged[0].host, 'new-host')
      assert.equal('passwordSet' in merged[0], false)
      // 密码原文不进配置层。
      assert.equal('password' in merged[0], false)
      assert.equal(JSON.stringify(merged).includes('kept-secret'), false)
      // 配置层只留凭据引用。
      assert.equal(merged[0].credentialRef, 'sduwall--dsh-wall-mdb-manager/c1')
      assertValidCredentialKey(merged[0].credentialRef)
      // 密码确实进了凭据库。
      const record = await credentials.readRecord('sduwall--dsh-wall-mdb-manager/c1')
      assert.equal(record.payload.password, 'kept-secret')
    },
  )
})

test('键值浏览写操作：总开关与编辑开关均未打开时不建连', async () => {
  await withPlugin(
    { enabled: false, connections: [conn()] },
    async (service) => {
      assert.equal(typeof service.browseKeys, 'function')
      assert.equal(typeof service.keyDetail, 'function')
      assert.equal(typeof service.writeKey, 'function')
      await assert.rejects(() => service.writeKey('c1', { payload: { key: 'k' } }), /允许编辑/)
      await assert.rejects(
        () => service.writeKey('c1', { allowWrite: true, op: 'delete', payload: { key: 'k' } }),
        /未启用/,
      )
      await assert.rejects(() => service.browseKeys('c1', {}), /未启用/)
      assert.equal(service.status('c1').connected, false)
    },
  )
})

test('键值浏览写操作：即使开关打开，只读连接仍被安全网关拒绝', async () => {
  await withPlugin(
    { enabled: true, connections: [conn({ readOnly: true })] },
    async (service) => {
      await assert.rejects(
        () => service.writeKey('c1', { allowWrite: true, op: 'delete', payload: { key: 'k' } }),
        /只读模式/,
      )
      assert.equal(service.status('c1').connected, false)
    },
  )
})

test('execute 的独立参数写法不会被拆词，带空格的值语法合法', async () => {
  await withPlugin(
    { enabled: true, connections: [conn({ readOnly: true })] },
    async (service) => {
      // 建连前就会因只读被拒，但不应先报「参数过多」这类语法错误。
      await assert.rejects(
        () => service.execute('c1', 'SET', ['my key', 'a b c']),
        /只读模式/,
      )
    },
  )
})

test('mergeConnectionSecrets 尊重浏览器提交的新密码', async () => {
  await withPlugin(
    { enabled: true, connections: [conn({ password: 'old-secret' })] },
    async (service, credentials) => {
      const merged = await service.mergeConnectionSecrets([{ id: 'c1', password: 'new-secret' }])
      // 配置层不含密码原文，只留引用。
      assert.equal('password' in merged[0], false)
      assert.equal(JSON.stringify(merged).includes('new-secret'), false)
      assert.equal(merged[0].credentialRef, 'sduwall--dsh-wall-mdb-manager/c1')
      // 凭据库里是新密码，不是旧的。
      const record = await credentials.readRecord('sduwall--dsh-wall-mdb-manager/c1')
      assert.equal(record.payload.password, 'new-secret')
    },
  )
})

test('浏览器未提交密码时沿用凭据库里已存的值', async () => {
  await withPlugin(
    { enabled: true, connections: [conn({ password: 'old-secret' })] },
    async (service, credentials) => {
      await service.mergeConnectionSecrets([{ id: 'c1', password: 'first-secret' }])
      // 第二次保存留空表示「不修改」。
      const merged = await service.mergeConnectionSecrets([{ id: 'c1', name: '改名' }])
      assert.equal('password' in merged[0], false)
      const record = await credentials.readRecord('sduwall--dsh-wall-mdb-manager/c1')
      assert.equal(record.payload.password, 'first-secret', '留空不应清掉已存密码')
    },
  )
})

test('删除连接时凭据记录一并清理', async () => {
  await withPlugin(
    { enabled: true, connections: [conn({ password: 'to-be-removed' })] },
    async (service, credentials) => {
      await service.mergeConnectionSecrets([{ id: 'c1', password: 'to-be-removed' }])
      assert.equal(credentials.records.size, 1)
      // 只剩另一条连接时，c1 的记录应被清理。
      await service.pruneCredentialOrphans(['c2'])
      assert.equal(credentials.records.size, 0)
    },
  )
})

test('宿主没有凭据服务时插件仍可加载', async () => {
  await withPlugin(
    { enabled: true, connections: [conn({ password: 'plain-fallback' })] },
    async (service) => {
      const list = await service.listConnections()
      assert.equal(list.connections.length, 1)
      // 凭据服务缺席时，配置里的明文密码仍视为已设置（运行时兜底可用）。
      assert.equal(list.connections[0].passwordSet, true)
    },
    { withCredentials: false },
  )
})
