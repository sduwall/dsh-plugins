import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CONNECTION_DEFAULTS,
  DB_TYPES,
  DEFAULT_DB_TYPE,
  connectionsOfType,
  expandFolderPaths,
  folderAncestors,
  folderParent,
  folderPathOf,
  MAX_FOLDER_SEGMENTS,
  normalizeConnection,
  normalizeConnections,
  normalizeDbType,
  normalizeFolderPath,
  nextConnectionId,
  toPublicConnections,
  buildAddOps,
  unwrap,
} from '../src/connections.js'

test('unwrap 解包 volatile 引用与普通值', () => {
  assert.equal(unwrap({ get: () => 42 }, 0), 42)
  assert.equal(unwrap({ get: () => undefined }, 7), 7)
  assert.equal(unwrap(5, 0), 5)
  assert.equal(unwrap(undefined, 9), 9)
})

test('数据库类型归一化：未知类型回退 redis，缺失回退 redis', () => {
  assert.equal(normalizeDbType('redis'), 'redis')
  assert.equal(normalizeDbType(undefined), DEFAULT_DB_TYPE)
  assert.equal(normalizeDbType('mysql'), DEFAULT_DB_TYPE)
  assert.equal(normalizeDbType(null), DEFAULT_DB_TYPE)
  assert.deepEqual(DB_TYPES, ['redis'])
})

test('normalizeConnection 归一化 type 字段：合法值保留，非法值回退', () => {
  assert.equal(normalizeConnection({ id: 'a', type: 'redis' }, 0).type, 'redis')
  assert.equal(normalizeConnection({ id: 'a' }, 0).type, 'redis')
  assert.equal(normalizeConnection({ id: 'a', type: 'mysql' }, 0).type, 'redis')
})

test('connectionsOfType 按类型过滤连接', () => {
  const list = [
    { id: 'a', type: 'redis' },
    { id: 'b', type: 'redis' },
    { id: 'c', type: 'mysql' },
    { id: 'd' },
  ]
  assert.deepEqual(connectionsOfType(list, 'redis').map((c) => c.id), ['a', 'b', 'd'])
  assert.deepEqual(connectionsOfType(list, 'mysql').map((c) => c.id), ['c'])
})

test('normalizeConnection 补齐默认值并规范化命令列表', () => {
  const c = normalizeConnection({
    id: 'a', name: 'A', host: '10.0.0.1', port: '6380', db: '2',
    blockedCommands: 'flushall\nkeys', allowedCommands: 'GET, MGET',
  }, 3)
  assert.equal(c.id, 'a')
  assert.equal(c.name, 'A')
  assert.equal(c.port, 6380)
  assert.equal(c.db, 2)
  assert.equal(c.readOnly, true)
  assert.deepEqual(c.blockedCommands, ['FLUSHALL', 'KEYS'])
  assert.deepEqual(c.allowedCommands, ['GET', 'MGET'])
  assert.equal(c.password, undefined)
})

test('normalizeConnection 缺省 id/name 按序号生成', () => {
  const c = normalizeConnection({}, 1)
  assert.equal(c.id, 'conn-2')
  assert.equal(c.name, '连接 2')
  assert.equal(c.host, '127.0.0.1')
  assert.equal(c.port, 6379)
  assert.deepEqual(c.blockedCommands, [...CONNECTION_DEFAULTS.blockedCommands])
})

test('normalizeConnections 优先使用 connections 数组', () => {
  const list = normalizeConnections({
    connections: [{ id: 'x', name: 'X', host: 'h1' }, { id: 'y', host: 'h2' }],
    redis: { host: 'legacy' },
  })
  assert.equal(list.length, 2)
  assert.equal(list[0].host, 'h1')
  assert.equal(list[1].name, '连接 2')
})

test('normalizeConnections 在无 connections 时迁移旧版 redis 单连接', () => {
  const list = normalizeConnections({
    redis: { host: 'legacy-host', port: 7000, password: 'pw', readOnly: false },
  })
  assert.equal(list.length, 1)
  assert.equal(list[0].id, 'default')
  assert.equal(list[0].name, '默认连接')
  assert.equal(list[0].host, 'legacy-host')
  assert.equal(list[0].port, 7000)
  assert.equal(list[0].password, 'pw')
  assert.equal(list[0].readOnly, false)
})

test('normalizeConnections 空数组就是「没有连接」，不能被旧版 redis 复活', () => {
  // 回归：用户删掉最后一个连接后 connections 为 []，旧实现会走迁移分支
  // 再生成一条「默认连接」，表现为「提示已删除但列表里还在」。
  const list = normalizeConnections({
    connections: [],
    redis: { host: 'legacy-host', port: 7000, password: 'pw' },
  })
  assert.deepEqual(list, [])
})

test('nextConnectionId 生成不重复 id', () => {
  const list = [{ id: 'conn-1' }, { id: 'conn-2' }]
  assert.equal(nextConnectionId(list), 'conn-3')
  assert.equal(nextConnectionId([]), 'conn-1')
})

test('toPublicConnections 去除密码原文并报告 configured 状态', () => {
  const list = [{
    id: 'c1', name: 'A', host: 'h', port: 6379, password: 'secret-abc',
    username: '', db: 0, tls: false, readOnly: true,
    blockedCommands: [], allowedCommands: [],
  }]
  const view = toPublicConnections(list, [{ path: ['connections', '0', 'password'], set: true }])
  const text = JSON.stringify(view)
  assert.equal(text.includes('secret-abc'), false)
  assert.equal(view[0].passwordSet, true)
  assert.equal('password' in view[0], false)
})

test('buildAddOps 跳过空密码并生成 connections 路径', () => {
  const ops = buildAddOps({ id: 'c1', name: 'A', host: 'h', password: '' }, 2)
  assert.deepEqual(ops[0], { op: 'set', path: ['connections', '2', 'id'], value: 'c1' })
  assert.equal(ops.some((op) => op.path[2] === 'password'), false)
})

/* ---------------- 目录（任意层级） ---------------- */

test('folderPathOf 丢弃空段与 . / ..，保留任意层级', () => {
  assert.equal(folderPathOf(''), '')
  assert.equal(folderPathOf(undefined), '')
  assert.equal(folderPathOf(' 订单服务 / 生产 / 主库 '), '订单服务/生产/主库')
  assert.equal(folderPathOf('/a//b/./c/../d/'), 'a/b/c/d')
  assert.equal(folderPathOf('a/b/c/d/e'), 'a/b/c/d/e')
})

test('normalizeFolderPath 严格校验层数与长度', () => {
  assert.equal(normalizeFolderPath('svc/prod'), 'svc/prod')
  assert.equal(normalizeFolderPath('   '), '')
  assert.throws(() => normalizeFolderPath('a/../b'), /\.\./)
  assert.throws(() => normalizeFolderPath(Array.from({ length: MAX_FOLDER_SEGMENTS + 1 }, (_, i) => `l${i}`).join('/')), /层/)
  assert.throws(() => normalizeFolderPath('x'.repeat(41)), /40/)
})

test('folderParent / folderAncestors 支持任意深度', () => {
  assert.equal(folderParent('a'), '')
  assert.equal(folderParent('a/b/c'), 'a/b')
  assert.deepEqual(folderAncestors('a/b/c'), ['a', 'a/b', 'a/b/c'])
  assert.deepEqual(folderAncestors(''), [])
})

test('expandFolderPaths 自动补祖先、去重并排序', () => {
  assert.deepEqual(
    expandFolderPaths(['svc/prod/db1', 'svc/prod', 'other']),
    ['other', 'svc', 'svc/prod', 'svc/prod/db1'],
  )
  assert.deepEqual(expandFolderPaths([undefined, '', '.']), [])
})

test('normalizeConnection 归一化 group：保留多层路径，脏值降级为根目录', () => {
  assert.equal(normalizeConnection({ id: 'a', group: 'svc/prod' }, 0).group, 'svc/prod')
  assert.equal(normalizeConnection({ id: 'a' }, 0).group, '')
  assert.equal(normalizeConnection({ id: 'a', group: '../etc' }, 0).group, 'etc')
})
