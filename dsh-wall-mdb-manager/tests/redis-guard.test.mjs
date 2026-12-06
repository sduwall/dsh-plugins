import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_BLOCKED_COMMANDS,
  decideRedisCommand,
  normalizeCommandList,
} from '../src/redis-guard.js'

test('只读模式允许读命令，拒绝写命令', () => {
  const policy = { readOnly: true, blockedCommands: [], allowedCommands: [] }
  assert.equal(decideRedisCommand('GET', ['k'], policy).allowed, true)
  assert.equal(decideRedisCommand('MGET', ['a', 'b'], policy).allowed, true)
  assert.equal(decideRedisCommand('SCAN', ['0'], policy).allowed, true)

  const set = decideRedisCommand('SET', ['k', 'v'], policy)
  assert.equal(set.allowed, false)
  assert.match(set.reason, /只读模式/)
})

test('黑名单拒绝高危指令，包括子命令形式', () => {
  const policy = {
    readOnly: false,
    blockedCommands: DEFAULT_BLOCKED_COMMANDS,
    allowedCommands: [],
  }
  assert.equal(decideRedisCommand('FLUSHALL', [], policy).allowed, false)
  assert.equal(decideRedisCommand('CONFIG SET', ['maxmemory', '1gb'], policy).allowed, false)
  assert.equal(decideRedisCommand('config', ['set', 'maxmemory', '1gb'], policy).allowed, false)
  assert.equal(decideRedisCommand('SCRIPT', ['FLUSH'], policy).allowed, false)
})

test('白名单非空时只允许名单内命令，且不能越过黑名单', () => {
  const policy = {
    readOnly: false,
    blockedCommands: ['FLUSHDB'],
    allowedCommands: ['GET', 'PING', 'FLUSHDB'],
  }
  assert.equal(decideRedisCommand('GET', ['k'], policy).allowed, true)
  assert.equal(decideRedisCommand('SET', ['k', 'v'], policy).allowed, false)
  assert.equal(decideRedisCommand('FLUSHDB', [], policy).allowed, false)
})

test('命令列表规范化接受数组与换行/逗号分隔字符串', () => {
  assert.deepEqual(normalizeCommandList(['get', ' GET ', 'ping']), ['GET', 'PING'])
  assert.deepEqual(normalizeCommandList('set\n del, hset'), ['SET', 'DEL', 'HSET'])
  assert.deepEqual(normalizeCommandList(undefined), [])
})

test('空命令与未知子命令不会误放行', () => {
  const policy = { readOnly: false, blockedCommands: [], allowedCommands: [] }
  assert.equal(decideRedisCommand('', [], policy).allowed, false)
  assert.equal(decideRedisCommand(undefined, [], policy).allowed, false)
})
