import test from 'node:test'
import assert from 'node:assert/strict'
import { CredentialStore } from '../src/credential-store.js'
import { FakeCredentialService } from './fake-credentials.mjs'

/** 造一个只提供凭据服务的最小 ctx。 */
function fakeCtx(service) {
  return {
    get(name, strict) {
      if (name === 'credentials') return service
      void strict
      return undefined
    },
  }
}

test('密码写入凭据库，key 形态为 <scope>/<id>', async () => {
  const service = new FakeCredentialService()
  const store = new CredentialStore(fakeCtx(service))
  const ok = await store.writePassword('c1', 'secret-value')
  assert.equal(ok, true)
  const record = await service.readRecord('sduwall--dsh-wall-mdb-manager/c1')
  assert.equal(record.kind, 'grant')
  assert.equal(record.payload.password, 'secret-value')
})

test('读回密码与写入的值一致', async () => {
  const service = new FakeCredentialService()
  const store = new CredentialStore(fakeCtx(service))
  await store.writePassword('c1', 'round-trip')
  assert.equal(await store.readPassword('c1'), 'round-trip')
})

test('未设置的连接读不到密码，也不报告已设置', async () => {
  const service = new FakeCredentialService()
  const store = new CredentialStore(fakeCtx(service))
  assert.equal(await store.readPassword('missing'), undefined)
  assert.equal(await store.hasPassword('missing'), false)
})

test('空密码不写入凭据库', async () => {
  const service = new FakeCredentialService()
  const store = new CredentialStore(fakeCtx(service))
  assert.equal(await store.writePassword('c1', ''), false)
  assert.equal(await store.writePassword('c1', undefined), false)
  assert.equal(service.records.size, 0)
})

test('删除密码记录', async () => {
  const service = new FakeCredentialService()
  const store = new CredentialStore(fakeCtx(service))
  await store.writePassword('c1', 'gone-soon')
  assert.equal(service.records.size, 1)
  await store.deletePassword('c1')
  assert.equal(service.records.size, 0)
})

test('宿主没有凭据服务时全部退化为未设置，且不抛错', async () => {
  const store = new CredentialStore(fakeCtx(undefined))
  assert.equal(store.available, false)
  assert.equal(await store.readPassword('c1'), undefined)
  assert.equal(await store.hasPassword('c1'), false)
  assert.equal(await store.writePassword('c1', 'x'), false)
  assert.equal(await store.deletePassword('c1'), false)
  assert.deepEqual(await store.listOwnKeys(), [])
})

test('孤儿清理只删本插件 scope 下、且已无对应连接的记录', async () => {
  const service = new FakeCredentialService()
  const store = new CredentialStore(fakeCtx(service))
  await store.writePassword('c1', 'a')
  await store.writePassword('c2', 'b')
  // 别的插件的记录不该被动。
  await service.modifyRecord('other--plugin/x', async () => ({ kind: 'grant', payload: { password: 'z' } }))

  const removed = await store.pruneOrphans(['c1'])
  assert.equal(removed, 1)
  assert.equal(service.records.has('sduwall--dsh-wall-mdb-manager/c1'), true)
  assert.equal(service.records.has('sduwall--dsh-wall-mdb-manager/c2'), false)
  assert.equal(service.records.has('other--plugin/x'), true, '他插件的记录必须保留')
})

test('连接 id 含非法字符时归一化后再寻址，仍能读回', async () => {
  const service = new FakeCredentialService()
  const store = new CredentialStore(fakeCtx(service))
  await store.writePassword('Conn_1', 'value')
  // 写入时已归一化为 conn-1。
  assert.equal(service.records.has('sduwall--dsh-wall-mdb-manager/conn-1'), true)
  assert.equal(await store.readPassword('Conn_1'), 'value')
})
