import test from 'node:test'
import assert from 'node:assert/strict'
import {
  COMMAND_CATALOG,
  commandCatalogView,
  parseCommandText,
  toRedisCommand,
  validateCommandSyntax,
} from '../src/commands.js'

test('目录覆盖常见命令且字段完整', () => {
  assert.ok(COMMAND_CATALOG.length >= 50)
  for (const item of COMMAND_CATALOG) {
    assert.equal(typeof item.name, 'string')
    assert.equal(typeof item.hint, 'string')
    assert.equal(typeof item.minArgs, 'number')
    assert.ok(item.maxArgs === null || typeof item.maxArgs === 'number')
  }
})

test('解析命令文本：大小写不敏感，参数原样保留', () => {
  assert.deepEqual(parseCommandText('  get   MyKey  '), { name: 'GET', args: ['MyKey'] })
  assert.deepEqual(parseCommandText('CONFIG GET maxmemory'), { name: 'CONFIG GET', args: ['maxmemory'] })
  assert.deepEqual(parseCommandText('HGETALL user:1'), { name: 'HGETALL', args: ['user:1'] })
  assert.equal(parseCommandText('   '), null)
})

test('toRedisCommand 只大写命令名，键名与值原样下发（Redis 键大小写敏感）', () => {
  assert.deepEqual(
    toRedisCommand('get dsh_client:session:8C:17:59:4C:D7:1E:20261205211911'),
    { base: 'GET', args: ['dsh_client:session:8C:17:59:4C:D7:1E:20261205211911'] },
  )
  assert.deepEqual(toRedisCommand('GET MyKey'), { base: 'GET', args: ['MyKey'] })
  assert.deepEqual(toRedisCommand('CONFIG GET maxmemory'), { base: 'CONFIG GET', args: ['maxmemory'] })
  assert.deepEqual(toRedisCommand('set', ['MixedKey', 'Value With Space']), {
    base: 'SET', args: ['MixedKey', 'Value With Space'],
  })
  assert.equal(toRedisCommand('   '), null)
})

test('语法闸门拦住拼错的命令（防手误）', () => {
  const verdict = validateCommandSyntax('SETT k v')
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /未知命令 SETT/)
})

test('语法闸门校验参数个数下限与上限', () => {
  assert.equal(validateCommandSyntax('GET').ok, false)
  assert.match(validateCommandSyntax('GET').reason, /至少/)
  assert.equal(validateCommandSyntax('GET a b').ok, false)
  assert.match(validateCommandSyntax('GET a b').reason, /最多/)
  assert.equal(validateCommandSyntax('GET k').ok, true)
})

test('语法闸门支持子命令与可变参数', () => {
  assert.equal(validateCommandSyntax('CONFIG GET maxmemory').ok, true)
  assert.equal(validateCommandSyntax('CONFIG GET').ok, false)
  assert.equal(validateCommandSyntax('MGET a b c').ok, true)
  assert.equal(validateCommandSyntax('PING').ok, true)
})

test('高危命令语法合法但由安全网关负责拦截', () => {
  // 语法闸门只判语法，不判安全；安全由 redis-guard 决定，二者职责分离。
  assert.equal(validateCommandSyntax('FLUSHALL').ok, true)
})

test('界面视图只暴露必要字段', () => {
  const view = commandCatalogView()
  assert.ok(view.length > 0)
  for (const item of view) {
    assert.deepEqual(Object.keys(item).sort(), ['group', 'hint', 'maxArgs', 'minArgs', 'name'])
  }
})
