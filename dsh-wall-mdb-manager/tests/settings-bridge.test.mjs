import test from 'node:test'
import assert from 'node:assert/strict'
import {
  BRIDGE_NAMESPACE,
  BRIDGE_PREFIX,
  isLoopbackRequest,
  registerBridgeRoutes,
  validateOps,
} from '../src/settings-bridge.js'

/**
 * 桥路由测试不依赖具体的 settings 实现：只要提供 describe/mutate 的对象即可。
 * 这样测试盯住的是桥自己的契约（脱敏透传、来源校验、路径操作），
 * 而不是 DSH 某个版本的 SettingsForms 内部实现。
 */
function applyOps(section, ops) {
  const result = structuredClone(section)
  for (const op of ops) {
    let cursor = result
    for (const part of op.path.slice(0, -1)) {
      if (cursor[part] === undefined || cursor[part] === null) cursor[part] = {}
      cursor = cursor[part]
    }
    const last = op.path.at(-1)
    if (op.op === 'set') cursor[last] = op.value
    else delete cursor[last]
  }
  return result
}

function startHarness(options = {}) {
  const routes = new Map()
  let section = { ...(options.section ?? {}) }
  let revision = 1
  const mutations = []
  const settings = {
    writable: options.writable !== false,
    describe() {
      // 模拟宿主已经做过脱敏：value 里没有 password，只留 secrets 标记。
      const { redis, ...rest } = section
      const { password, ...safeRedis } = redis ?? {}
      return [
        {
          ns: BRIDGE_NAMESPACE,
          value: { ...rest, redis: safeRedis },
          base: {},
          user: {},
          secrets: [{ path: 'redis.password', set: password !== undefined }],
          revision,
          schema: {},
        },
      ]
    },
    async mutate(ns, ops, expected) {
      assert.equal(ns, BRIDGE_NAMESPACE)
      if (typeof expected === 'number' && expected !== revision) throw new Error('revision conflict')
      section = applyOps(section, ops)
      revision += 1
      mutations.push(ops)
    },
  }
  const ctx = {
    get: (name) => (name === 'settings' ? settings : undefined),
    webServer: {
      register({ path, handler }) {
        routes.set(path, handler)
        return () => routes.delete(path)
      },
    },
  }
  const dispose = registerBridgeRoutes(ctx, options.hooks ?? {})

  const call = async (path, body = {}, init = {}) => {
    const handler = routes.get(`${BRIDGE_PREFIX}${path}`)
    assert.ok(handler, `route ${path} should be registered`)
    const req = {
      method: init.method ?? 'POST',
      socket: { remoteAddress: init.remoteAddress ?? '127.0.0.1' },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify(body))
      },
    }
    let parsed
    const res = {
      status: undefined,
      writeHead(status) {
        this.status = status
      },
      end(payload) {
        this.body = payload
        parsed = JSON.parse(payload)
      },
    }
    await handler(req, res)
    return { status: res.status, json: parsed }
  }

  return { call, dispose, mutations, settings }
}

test('describe 回传脱敏视图：密码原文不出现，只报告是否已配置', async () => {
  const { call, dispose } = startHarness({
    section: {
      enabled: true,
      redis: { host: '10.0.0.5', port: 6379, password: 'super-secret', readOnly: false },
    },
  })
  try {
    const { status, json } = await call('/describe')
    assert.equal(status, 200)
    assert.equal(json.ok, true)
    assert.equal(JSON.stringify(json).includes('super-secret'), false)
    assert.equal(json.value.value.redis.host, '10.0.0.5')
    assert.equal(json.value.secrets.find((item) => item.path === 'redis.password')?.set, true)
    assert.equal(typeof json.value.revision, 'number')
  } finally {
    dispose()
  }
})

test('mutate 支持嵌套路径并携带 expectedRevision', async () => {
  const { call, dispose, mutations } = startHarness()
  try {
    const before = await call('/describe')
    const write = await call('/mutate', {
      ops: [
        { op: 'set', path: ['enabled'], value: true },
        { op: 'set', path: ['redis', 'host'], value: 'redis.example.com' },
        { op: 'set', path: ['redis', 'readOnly'], value: false },
      ],
      expectedRevision: before.json.value.revision,
    })
    assert.equal(write.json.ok, true)
    assert.equal(write.json.value.value.enabled, true)
    assert.equal(write.json.value.value.redis.host, 'redis.example.com')
    assert.equal(write.json.value.value.redis.readOnly, false)
    assert.equal(mutations.length, 1)
  } finally {
    dispose()
  }
})

test('revision 冲突返回业务失败而不是 HTTP 错误', async () => {
  const { call, dispose } = startHarness()
  try {
    const result = await call('/mutate', {
      ops: [{ op: 'set', path: ['enabled'], value: true }],
      expectedRevision: 999,
    })
    assert.equal(result.status, 200)
    assert.equal(result.json.ok, false)
    assert.match(result.json.message, /revision/)
  } finally {
    dispose()
  }
})

test('probe 与 status 使用宿主钩子，status 摘要不含凭据', async () => {
  const { call, dispose } = startHarness({
    hooks: {
      probe: async () => ({ reachable: true, version: '7.2.0' }),
      status: () => ({ enabled: true, connected: true, host: '127.0.0.1' }),
    },
  })
  try {
    const probe = await call('/probe')
    assert.equal(probe.json.ok, true)
    assert.equal(probe.json.value.version, '7.2.0')
    const status = await call('/status')
    assert.equal(status.json.ok, true)
    assert.equal(JSON.stringify(status.json).includes('password'), false)
  } finally {
    dispose()
  }
})

test('server-info 与 commands 走宿主钩子，且同样拒绝非回环来源', async () => {
  const { call, dispose } = startHarness({
    hooks: {
      serverInfo: async (id) => ({ id: id ?? 'default', connectedClients: 3, maxClients: 10000 }),
      commandCatalog: () => [{ name: 'GET', minArgs: 1, maxArgs: 1, hint: 'GET key', group: 'string' }],
    },
  })
  try {
    const info = await call('/server-info', { connectionId: 'c1' })
    assert.equal(info.json.ok, true)
    assert.equal(info.json.value.connectedClients, 3)
    assert.equal(info.json.value.id, 'c1')
    const cmds = await call('/commands')
    assert.equal(cmds.json.ok, true)
    assert.equal(cmds.json.value[0].name, 'GET')
    const remote = await call('/server-info', {}, { remoteAddress: '10.0.0.1' })
    assert.equal(remote.status, 403)
  } finally {
    dispose()
  }
})

test('键值浏览三条路由转发请求体，并拒绝非回环来源', async () => {
  const calls = []
  const { call, dispose } = startHarness({
    hooks: {
      browseKeys: async (body) => { calls.push(['keys', body]); return { keys: ['a'], tree: [] } },
      keyDetail: async (body) => { calls.push(['detail', body]); return { key: body.key, type: 'string' } },
      writeKey: async (body) => {
        calls.push(['write', body])
        if (body.allowWrite !== true) throw new Error('请先打开「允许编辑/删除」开关')
        return { key: body.payload.key }
      },
    },
  })
  try {
    const keys = await call('/key-browser/keys', { connectionId: 'c1', pattern: 'a*' })
    assert.equal(keys.json.ok, true)
    assert.deepEqual(keys.json.value.keys, ['a'])

    const detail = await call('/key-browser/detail', { connectionId: 'c1', key: 'a' })
    assert.equal(detail.json.value.type, 'string')

    const blocked = await call('/key-browser/write', {
      connectionId: 'c1', op: 'delete', payload: { key: 'a' },
    })
    assert.equal(blocked.json.ok, false)
    assert.match(blocked.json.message, /允许编辑/)

    const written = await call('/key-browser/write', {
      connectionId: 'c1', op: 'delete', payload: { key: 'a' }, allowWrite: true,
    })
    assert.equal(written.json.ok, true)
    assert.deepEqual(calls.map(([name]) => name), ['keys', 'detail', 'write', 'write'])

    const remote = await call('/key-browser/keys', {}, { remoteAddress: '10.1.1.1' })
    assert.equal(remote.status, 403)
  } finally {
    dispose()
  }
})

test('非回环来源被拒绝，非 POST 方法被拒绝', async () => {
  const { call, dispose } = startHarness()
  try {
    const remote = await call('/describe', {}, { remoteAddress: '192.168.1.10' })
    assert.equal(remote.status, 403)
    assert.equal(remote.json.code, 'forbidden')

    const get = await call('/describe', {}, { method: 'GET' })
    assert.equal(get.status, 405)
  } finally {
    dispose()
  }
})

test('来源判定兼容 IPv4 / IPv6 回环', () => {
  assert.equal(isLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' } }), true)
  assert.equal(isLoopbackRequest({ socket: { remoteAddress: '::1' } }), true)
  assert.equal(isLoopbackRequest({ socket: { remoteAddress: '192.168.1.10' } }), false)
  assert.equal(isLoopbackRequest({ socket: {} }), false)
})

test('validateOps 拒绝未知操作与空路径', () => {
  assert.equal(validateOps([]).ok, false)
  assert.equal(validateOps([{ op: 'delete', path: ['enabled'] }]).ok, false)
  assert.equal(validateOps([{ op: 'set', path: [], value: 1 }]).ok, false)
  assert.equal(validateOps([{ op: 'set', path: ['redis', ''], value: 1 }]).ok, false)
  assert.equal(validateOps([{ op: 'set', path: ['enabled'], value: true }]).ok, true)
})

test('save-connections 一次 mutate 同时写入连接与目录', async () => {
  const { call, dispose, mutations } = startHarness({
    hooks: {
      mergeConnectionSecrets: (list) => list.map((item) => ({ ...item, password: 'merged' })),
      normalizeFolders: (list) => [...new Set(list.flatMap((item) => {
        const segments = String(item).split('/')
        return segments.map((_, i) => segments.slice(0, i + 1).join('/'))
      }))].sort(),
    },
  })
  try {
    const before = await call('/describe')
    const saved = await call('/save-connections', {
      connections: [{ id: 'c1', name: '主库', group: 'svc/prod' }],
      folders: ['svc/prod/db1'],
      expectedRevision: before.json.value.revision,
    })
    assert.equal(saved.json.ok, true)
    // 两个 op 在同一个 mutate 里提交：连接 + 目录不会出现半保存。
    assert.equal(mutations.length, 1)
    assert.deepEqual(mutations[0].map((op) => op.path.join('.')), ['connections', 'folders'])
    assert.deepEqual(mutations[0][1].value, ['svc', 'svc/prod', 'svc/prod/db1'])
    assert.equal(mutations[0][0].value[0].password, 'merged')
  } finally {
    dispose()
  }
})

test('save-connections 走完整链路后配置层不含密码原文', async () => {
  // 这里用真实的 mergeConnectionSecrets 语义（密码进凭据库、配置只留引用），
  // 验证从桥路由出去的最终配置对象里没有密码原文。
  const { call, dispose, mutations } = startHarness({
    hooks: {
      mergeConnectionSecrets: async (list) => list.map((item) => {
        const { password, ...rest } = item
        void password
        return { ...rest, credentialRef: 'sduwall--dsh-wall-mdb-manager/c1' }
      }),
      pruneCredentialOrphans: async () => {},
    },
  })
  try {
    const before = await call('/describe')
    const saved = await call('/save-connections', {
      connections: [{ id: 'c1', name: '主库', password: 'never-in-config' }],
      expectedRevision: before.json.value.revision,
    })
    assert.equal(saved.json.ok, true)
    const written = mutations[0][0].value
    assert.equal(JSON.stringify(written).includes('never-in-config'), false, '配置层不得出现密码原文')
    assert.equal(written[0].credentialRef, 'sduwall--dsh-wall-mdb-manager/c1')
  } finally {
    dispose()
  }
})

test('save-connections 拒绝非数组 folders，且不带 folders 时不覆盖目录', async () => {
  const { call, dispose, mutations } = startHarness({
    section: { folders: ['keep/me'] },
    hooks: { mergeConnectionSecrets: (list) => list },
  })
  try {
    const bad = await call('/save-connections', { connections: [], folders: 'nope' })
    assert.equal(bad.json.ok, false)
    assert.match(bad.json.message, /folders/)

    const ok = await call('/save-connections', { connections: [] })
    assert.equal(ok.json.ok, true)
    assert.deepEqual(mutations[0].map((op) => op.path.join('.')), ['connections'])
    assert.deepEqual(ok.json.value.value.folders, ['keep/me'])
  } finally {
    dispose()
  }
})
