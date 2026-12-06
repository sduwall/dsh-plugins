import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CREDENTIAL_SCOPE,
  PLUGIN_PACKAGE,
  credentialKeyFor,
  decodeScope,
  isOwnCredentialKey,
  normalizeCredentialId,
  parseCredentialKey,
} from '../src/credential-key.js'
import { KEY_SEGMENT_PATTERN } from './fake-credentials.mjs'

test('scope 段符合凭据 key 的段语法', () => {
  assert.equal(KEY_SEGMENT_PATTERN.test(CREDENTIAL_SCOPE), true)
})

test('scope 段由 scoped 包名编码而来，双连字符作为分隔符', () => {
  // @sduwall/dsh-wall-mdb-manager → sduwall--dsh-wall-mdb-manager
  assert.equal(CREDENTIAL_SCOPE, 'sduwall--dsh-wall-mdb-manager')
  assert.equal(CREDENTIAL_SCOPE.includes(PLUGIN_PACKAGE.slice(1).split('/')[0]), true)
})

test('scope 段能反解回 npm scoped 包名', () => {
  const decoded = decodeScope(CREDENTIAL_SCOPE)
  assert.deepEqual(decoded, {
    scoped: 'sduwall',
    name: 'dsh-wall-mdb-manager',
    package: '@sduwall/dsh-wall-mdb-manager',
  })
})

test('包名自身的连字符不会干扰反解', () => {
  // 反解走的是最后一个 '--'，包名内部的单连字符不影响边界判定。
  const scope = 'sduwall--dsh-wall-mdb-manager'
  assert.equal(decodeScope(scope).name, 'dsh-wall-mdb-manager')
  // 没有分隔符时无法还原。
  assert.equal(decodeScope('sduwalldshwallmdbmanager'), null)
  assert.equal(decodeScope(''), null)
})

test('凭据 key 形态为 <scope>/<id> 且两段都合规', () => {
  const key = credentialKeyFor('conn-0001')
  assert.equal(key, 'sduwall--dsh-wall-mdb-manager/conn-0001')
  const segments = key.split('/')
  assert.equal(segments.length, 2)
  for (const segment of segments) {
    assert.equal(KEY_SEGMENT_PATTERN.test(segment), true)
  }
})

test('连接 id 归一化后总能满足段语法', () => {
  const cases = [
    ['conn-1', 'conn-1'],
    ['Conn_1', 'conn-1'],
    ['CONN 2', 'conn-2'],
    ['123', 'c-123'],
    ['', 'conn'],
    ['   ', 'conn'],
    ['---', 'conn'],
  ]
  for (const [input, expected] of cases) {
    assert.equal(normalizeCredentialId(input), expected, `输入 ${JSON.stringify(input)}`)
    assert.equal(KEY_SEGMENT_PATTERN.test(normalizeCredentialId(input)), true)
  }
})

test('parseCredentialKey 切分两段', () => {
  assert.deepEqual(parseCredentialKey('sduwall--dsh-wall-mdb-manager/c1'), {
    scope: 'sduwall--dsh-wall-mdb-manager',
    id: 'c1',
  })
  assert.equal(parseCredentialKey('no-slash'), null)
  assert.equal(parseCredentialKey('/leading'), null)
  assert.equal(parseCredentialKey('trailing/'), null)
})

test('只认本插件 scope 前缀的记录', () => {
  assert.equal(isOwnCredentialKey('sduwall--dsh-wall-mdb-manager/c1'), true)
  assert.equal(isOwnCredentialKey('other--plugin/c1'), false)
  assert.equal(isOwnCredentialKey('sduwall--dsh-wall-mdb-manager-other/c1'), false)
})
