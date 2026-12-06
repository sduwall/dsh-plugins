import test from 'node:test'
import assert from 'node:assert/strict'
import { serializeRedisValue, formatRedisValue, tryParseJson } from '../src/redis-value.js'

test('serializeRedisValue 把 Buffer 与 Uint8Array 转成字符串', () => {
  assert.equal(serializeRedisValue(Buffer.from('hello')), 'hello')
  assert.equal(serializeRedisValue(new Uint8Array([104, 105])), 'hi')
  assert.equal(serializeRedisValue(null), null)
  assert.equal(serializeRedisValue(42), 42)
})

test('serializeRedisValue 递归处理数组与对象', () => {
  assert.deepEqual(
    serializeRedisValue([Buffer.from('a'), { k: Buffer.from('b') }]),
    ['a', { k: 'b' }],
  )
})

test('formatRedisValue raw 视图展示 nil 与编号数组', () => {
  assert.equal(formatRedisValue(null, 'raw'), '(nil)')
  assert.equal(formatRedisValue(['a', 'b'], 'raw'), '0) a\n1) b')
})

test('formatRedisValue json 视图输出缩进 JSON', () => {
  const out = formatRedisValue({ a: 1 }, 'json')
  assert.match(out, /"a": 1/)
  assert.match(out, /\n/)
})

test('formatRedisValue json 视图解析 JSON 文本字符串，不二次转义', () => {
  const text = '{"id":25,"name":"测试用户"}'
  const out = formatRedisValue(text, 'json')
  assert.ok(out.startsWith('{'))
  assert.match(out, /\n  "id": 25/)
  assert.deepEqual(JSON.parse(out), JSON.parse(text))
  assert.equal(formatRedisValue('普通文本', 'json'), '普通文本')
})

test('formatRedisValue table 视图成对展示键值', () => {
  const out = formatRedisValue(['name', 'alice', 'age', '30'], 'table')
  assert.match(out, /键/)
  assert.match(out, /值/)
  assert.match(out, /name/)
  assert.match(out, /alice/)
})

test('formatRedisValue table 视图解析 JSON 文本字符串', () => {
  const out = formatRedisValue('{"id":25,"name":"测试用户"}', 'table')
  assert.match(out, /字段/)
  assert.match(out, /id\s+25/)
  assert.match(out, /name\s+测试用户/)
})

test('formatRedisValue table 视图对奇数数组退化为单列表', () => {
  const out = formatRedisValue(['a', 'b', 'c'], 'table')
  assert.match(out, /#/)
  assert.match(out, /2\s+c/)
})

test('formatRedisValue hex 视图输出十六进制', () => {
  const out = formatRedisValue('AB', 'hex')
  assert.equal(out.replace(/\s/g, ''), '4142')
})

test('tryParseJson 只接受合法 JSON 字符串', () => {
  assert.deepEqual(tryParseJson('{"a":1}'), { a: 1 })
  assert.equal(tryParseJson('not json'), undefined)
  assert.equal(tryParseJson(''), undefined)
})
