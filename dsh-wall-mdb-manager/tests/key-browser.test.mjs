import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_LIST_ITEMS,
  buildWriteCommand,
  clampLimit,
  describeReadPlan,
  flattenTree,
  formatTtl,
  collectKeyTypes,
  collectScanPage,
  groupKeys,
  scanBudgetFor,
  scanReachedLimit,
  SEARCH_CHUNK_ROUNDS,
  SEARCH_CHUNK_MAX_KEYS,
  SEARCH_SCAN_MAX_ROUNDS,
  SEARCH_SCAN_MAX_KEYS,
  normalizeEscapeChars,
  normalizePageOptions,
  normalizePattern,
} from '../src/key-browser.js'
import { validateCommandParts } from '../src/commands.js'

test('groupKeys 按分隔符组织键树，文件夹与同名键可共存', () => {
  const tree = groupKeys([
    'artifact:harbor:priority_queue',
    'artifact:harbor:rep',
    'artifact:other',
    'plain',
    'artifact',
  ])
  assert.deepEqual(tree.map((node) => node.type), ['folder', 'key', 'key'])
  const artifact = tree.find((node) => node.label === 'artifact')
  assert.equal(artifact.path, 'artifact')
  assert.deepEqual(artifact.children.map((node) => node.label), ['harbor', 'artifact:other'])
  const harbor = artifact.children.find((node) => node.label === 'harbor')
  assert.deepEqual(harbor.children.map((node) => node.key), [
    'artifact:harbor:priority_queue',
    'artifact:harbor:rep',
  ])
  assert.deepEqual(flattenTree(tree), [
    'artifact:harbor:priority_queue',
    'artifact:harbor:rep',
    'artifact:other',
    'artifact',
    'plain',
  ])
})

test('collectKeyTypes 用一次 pipeline 取类型，失败或过期键跳过', async () => {
  const asked = []
  const replies = [[null, 'string'], [null, 'hash'], [null, 'none'], [new Error('ERR'), null]]
  const client = {
    pipeline() {
      const pipe = {
        type: (key) => { asked.push(key); return pipe },
        exec: async () => replies,
      }
      return pipe
    },
  }
  const types = await collectKeyTypes(client, ['k1', 'k2', 'gone', 'bad'])
  assert.deepEqual(asked, ['k1', 'k2', 'gone', 'bad'])
  assert.deepEqual([...types.entries()], [['k1', 'string'], ['k2', 'hash']])
  assert.equal((await collectKeyTypes(null, ['k1'])).size, 0)
})

test('groupKeys 把键类型挂到叶子节点供左侧树显示', () => {
  const tree = groupKeys(['a:string', 'a:hash'], ':', new Map([
    ['a:string', 'string'], ['a:hash', 'hash'],
  ]))
  const children = tree.find((node) => node.label === 'a').children
  assert.deepEqual(children.map((node) => node.redisType).sort(), ['hash', 'string'])
  assert.equal(groupKeys(['plain'])[0].redisType, undefined)
})

test('键名没有分隔符时留在根节点，空键被忽略', () => {
  const tree = groupKeys(['a', '', 42, 'b'], ':')
  assert.deepEqual(tree.map((node) => node.label), ['a', 'b'])
})

test('normalizePattern 与 clampLimit 收敛用户输入', () => {
  assert.equal(normalizePattern(''), '*')
  assert.equal(normalizePattern(undefined), '*')
  assert.equal(normalizePattern(' artifact:* '), 'artifact:*')
  assert.equal(clampLimit('bad'), 500)
  assert.equal(clampLimit(-3), 1)
  assert.equal(clampLimit(99999), 5000)
  assert.equal(clampLimit('12'), 12)
})

test('normalizePattern 自动转义字面方括号与花括号，兼容已转义输入与通配符', () => {
  // 直觉输入：字面方括号键前缀应被转义，直接可用于匹配 [artifact]:...
  assert.equal(normalizePattern('[artifact]*'), '\\[artifact\\]*')
  assert.equal(normalizePattern('[artifact]:harbor:config'), '\\[artifact\\]:harbor:config')
  // 花括号同样按字面量处理
  assert.equal(normalizePattern('{tenant}*'), '\\{tenant\\}*')
  assert.equal(normalizePattern('{tenant}:[artifact]:config'), '\\{tenant\\}:\\[artifact\\]:config')
  // 已手动转义的不再重复转义
  assert.equal(normalizePattern('\\[artifact\\]*'), '\\[artifact\\]*')
  assert.equal(normalizePattern('\\{tenant\\}*'), '\\{tenant\\}*')
  // 通配符与单字符通配不受影响
  assert.equal(normalizePattern('*harbor*'), '*harbor*')
  assert.equal(normalizePattern('key:?'), 'key:?')
  // 混合场景
  assert.equal(normalizePattern('[a-c]*'), '\\[a-c\\]*')
})

test('normalizeEscapeChars 整理配置：去重、忽略空白与反斜杠', () => {
  assert.equal(normalizeEscapeChars(undefined).join(''), '[]{}')
  assert.equal(normalizeEscapeChars('').join(''), '')
  assert.equal(normalizeEscapeChars('[] {}').join(''), '[]{}')
  assert.equal(normalizeEscapeChars('[]{}[]').join(''), '[]{}')
  assert.equal(normalizeEscapeChars('[]\\{}').join(''), '[]{}')
})

test('normalizePattern 按自定义符号表转义，无需改代码即可支持别的符号', () => {
  // 自定义符号表：圆括号也按字面量处理
  assert.equal(normalizePattern('(foo)*', '[]{}()'), '\\(foo\\)*')
  // 只有方括号时，花括号不再被转义
  assert.equal(normalizePattern('{tenant}*', '[]'), '{tenant}*')
  // 通配符号本身也可被配置成字面量
  assert.equal(normalizePattern('key?*', '?'), 'key\\?*')
  // 已转义的不重复转义
  assert.equal(normalizePattern('\\(foo\\)*', '()'), '\\(foo\\)*')
  // 符号表含正则元字符时不会构造出非法正则
  assert.equal(normalizePattern('a^b-c*', '^-'), 'a\\^b\\-c*')
  // 空符号表：模式原样返回
  assert.equal(normalizePattern('[artifact]*', ''), '[artifact]*')
})

test('normalizePageOptions 保留 SCAN 游标且收敛分页参数', () => {
  assert.deepEqual(normalizePageOptions(), { cursor: '0', limit: 200, count: 200 })
  assert.deepEqual(normalizePageOptions({ cursor: '17', limit: 50, count: 300 }), {
    cursor: '17', limit: 50, count: 300,
  })
  // SCAN 游标可能形如 "00042"，必须是字符串原样透传，不能当数字处理。
  assert.equal(normalizePageOptions({ cursor: '00042' }).cursor, '00042')
  assert.equal(normalizePageOptions({ cursor: 42 }).cursor, '0')
  assert.equal(normalizePageOptions({ cursor: '' }).cursor, '0')
  assert.equal(normalizePageOptions({ limit: 99999 }).limit, 5000)
  assert.equal(normalizePageOptions({ count: 99999 }).count, 1000)
})

test('collectScanPage 整批处理 SCAN 结果，批内不截断、不丢键', async () => {
  // 模拟一次 SCAN 就返回全部 15 个键、游标归零的极端情况。
  // 旧实现收满 limit=5 就在批内 break，且误判 hasMore=false，丢失后 10 个键。
  const all = Array.from({ length: 15 }, (_, i) => `k${i + 1}`)
  const page = await collectScanPage(
    async (cursor, count) => (cursor === '0' ? ['0', all] : ['0', []]),
    { cursor: '0', limit: 5, count: 200 },
  )
  assert.equal(page.keys.length, 15, '整批返回时必须保留批内所有键，不能在批内截断')
  assert.equal(page.hasMore, false)
  assert.equal(page.nextCursor, '0')
})

test('collectScanPage 用游标逐页推进，跳过重复键且不丢键', async () => {
  // 每批返回 4 个键，limit=5：第一批不满，再扫一批，凑够后停止并保留游标。
  const batches = {
    '0': ['17', ['a', 'b', 'c', 'd']],
    '17': ['42', ['d', 'e', 'f', 'g']], // d 重复，应去重
    '42': ['0', ['h', 'i']],
  }
  const calls = []
  const p1 = await collectScanPage(async (cursor, count) => {
    calls.push([cursor, count])
    return batches[cursor] ?? ['0', []]
  }, { cursor: '0', limit: 5, count: 200 })
  assert.deepEqual(p1.keys, ['a', 'b', 'c', 'd', 'e', 'f', 'g'])
  assert.equal(p1.hasMore, true)
  assert.equal(p1.nextCursor, '42')

  // 从返回的游标继续第二页，能取到剩余键。
  const p2 = await collectScanPage(async (cursor, count) => batches[cursor] ?? ['0', []],
    { cursor: p1.nextCursor, limit: 5, count: 200 })
  assert.deepEqual(p2.keys, ['h', 'i'])
  assert.equal(p2.hasMore, false)
  assert.equal(new Set([...p1.keys, ...p2.keys]).size, 9)
})

test('formatTtl 正确表达 Redis 的 -1/-2 约定', () => {
  assert.equal(formatTtl(-1), '永不过期')
  assert.equal(formatTtl(-2), '已过期或不存在')
  assert.equal(formatTtl(500), '500 毫秒')
  assert.equal(formatTtl(90_000), '1 分 30 秒')
  assert.equal(formatTtl(3_600_000), '1 小时 0 分')
})

test('buildWriteCommand 把值作为独立参数传递，不拼接命令行', () => {
  assert.deepEqual(buildWriteCommand('delete', { key: 'k' }), {
    command: 'DEL', args: ['k'], label: '删除键 k',
  })
  assert.deepEqual(buildWriteCommand('setString', { key: 'k', value: 'a b\nc', ttlMs: 5000 }), {
    command: 'SET', args: ['k', 'a b\nc', 'PX', '5000'], label: '修改字符串值',
  })
  assert.deepEqual(buildWriteCommand('expire', { key: 'k', ttlMs: -1 }), {
    command: 'PERSIST', args: ['k'], label: '修改过期时间',
  })
  assert.deepEqual(buildWriteCommand('hashSet', { key: 'h', fields: [['f', 'v v']] }), {
    command: 'HSET', args: ['h', 'f', 'v v'], label: '修改哈希字段',
  })
  assert.deepEqual(buildWriteCommand('listSet', { key: 'l', index: 2, value: 'x' }), {
    command: 'LSET', args: ['l', '2', 'x'], label: '修改列表元素',
  })
  assert.deepEqual(buildWriteCommand('zsetAdd', { key: 'z', items: [[1.5, 'm']] }), {
    command: 'ZADD', args: ['z', '1.5', 'm'], label: '添加或修改有序集合成员',
  })
})

test('buildWriteCommand 的参数不含命令名，避免重复下发', () => {
  const cases = [
    buildWriteCommand('setString', { key: 'k', value: 'v' }),
    buildWriteCommand('hashSet', { key: 'k', fields: [['f', 'v']] }),
    buildWriteCommand('zsetAdd', { key: 'k', items: [[1, 'm']] }),
    buildWriteCommand('listSet', { key: 'k', index: 0, value: 'v' }),
    buildWriteCommand('delete', { key: 'k' }),
  ]
  for (const item of cases) {
    assert.notEqual(item.args[0], item.command)
    assert.equal(validateCommandParts(item.command, item.args).ok, true)
  }
})

test('buildWriteCommand 拒绝空键、未知操作与非法参数', () => {
  assert.throws(() => buildWriteCommand('delete', { key: '' }), /键名不能为空/)
  assert.throws(() => buildWriteCommand('rename', { key: 'k' }), /不支持的编辑操作/)
  assert.throws(() => buildWriteCommand('hashSet', { key: 'k', fields: [] }), /字段不能为空/)
  assert.throws(() => buildWriteCommand('listSet', { key: 'k', index: -1, value: 'v' }), /非负整数/)
  assert.throws(() => buildWriteCommand('zsetAdd', { key: 'k', items: [['x', 'm']] }), /分数必须是数字/)
  assert.throws(() => buildWriteCommand('expire', { key: 'k', ttlMs: 0 }), /过期时间/)
})

test('describeReadPlan 为各类型给出固定只读命令', () => {
  assert.deepEqual(describeReadPlan('string', 'k').commands, [['GET', ['k']]])
  assert.equal(describeReadPlan('hash', 'k').limit, 500)
  assert.equal(describeReadPlan('list', 'k').commands[1][1][2], String(MAX_LIST_ITEMS - 1))
  assert.match(describeReadPlan('stream', 'k').commands[1][0], /XRANGE/)
  assert.deepEqual(describeReadPlan('none', 'k').commands, [])
})

test('validateCommandParts 不拆分独立参数里的空格与换行', () => {
  assert.equal(validateCommandParts('SET', ['k', 'a b\nc']).ok, true)
  assert.equal(validateCommandParts('GET', ['my key']).ok, true)
  assert.equal(validateCommandParts('CONFIG', ['GET', 'maxmemory']).name, 'CONFIG GET')
  assert.equal(validateCommandParts('CONFIG', ['GET', 'maxmemory']).ok, true)
  assert.equal(validateCommandParts('GET', []).ok, false)
  assert.equal(validateCommandParts('SETT', ['k', 'v']).ok, false)
})

test('scanBudgetFor 区分浏览与搜索：两者都用小批预算，附整轮累计上限', () => {
  const browse = scanBudgetFor('*')
  assert.equal(browse.mode, 'browse')
  assert.equal(browse.maxRounds, undefined, '浏览模式用小默认预算')
  assert.equal(browse.maxScanned, undefined)
  assert.deepEqual(browse.limits, { maxRounds: SEARCH_SCAN_MAX_ROUNDS, maxScanned: SEARCH_SCAN_MAX_KEYS })

  for (const p of ['*max*', 'artifact:*', 'user:?', 'app:key']) {
    const s = scanBudgetFor(p)
    assert.equal(s.mode, 'search', `${p} 应判为搜索`)
    // 搜索每批用小预算快速返回，不再一次扫到底；上限通过 limits 交给前端累计判断。
    assert.equal(s.maxRounds, SEARCH_CHUNK_ROUNDS)
    assert.equal(s.maxScanned, SEARCH_CHUNK_MAX_KEYS)
    assert.deepEqual(s.limits, { maxRounds: SEARCH_SCAN_MAX_ROUNDS, maxScanned: SEARCH_SCAN_MAX_KEYS })
  }
  // 转义后的字面方括号不影响通配符判定
  assert.equal(scanBudgetFor('\\[artifact\\]*').mode, 'search')
  assert.equal(scanBudgetFor('').mode, 'browse')
})

test('scanReachedLimit 按累计扫描量/轮数判断触顶', () => {
  const limits = { maxRounds: 100, maxScanned: 1000 }
  assert.equal(scanReachedLimit({ scannedKeys: 999, rounds: 99 }, limits), false)
  assert.equal(scanReachedLimit({ scannedKeys: 1000, rounds: 99 }, limits), true, '扫描键数触顶')
  assert.equal(scanReachedLimit({ scannedKeys: 500, rounds: 100 }, limits), true, '轮数触顶')
  assert.equal(scanReachedLimit({ scannedKeys: 10, rounds: 2 }, limits), false)
  // 非法/未配置的上限不误判
  assert.equal(scanReachedLimit({ scannedKeys: 5000, rounds: 5000 }, {}), false)
  assert.equal(scanReachedLimit({ scannedKeys: NaN, rounds: NaN }, limits), false)
})

test('collectScanPage 渐进跨批能扫到稀有键，浏览单批扫不到（回归 bug）', async () => {
  // 模拟生产大库：稀有键在第 40 轮才出现，游标第 60 轮归零。
  const RARE_AT = 40
  const TOTAL = 60
  const scanPage = async (cursor) => {
    const round = Number(cursor)
    const hits = round === RARE_AT ? ['app:max:config'] : []
    return [round + 1 >= TOTAL ? '0' : String(round + 1), hits]
  }

  // 浏览模式默认预算（25 轮）：扫不到，hasMore=true → 就是用户看到的 bug
  const browsePage = await collectScanPage(scanPage, { cursor: '0', limit: 200, count: 200 })
  assert.deepEqual(browsePage.keys, [])
  assert.equal(browsePage.hasMore, true)
  assert.equal(browsePage.rounds, 25)

  // 渐进搜索：每批按小预算返回，前端带累计值连续请求，跨批累加后命中稀有键。
  const budget = scanBudgetFor('*max*')
  const opts = { limit: 200, count: 200, maxRounds: budget.maxRounds, maxScanned: budget.maxScanned }
  let cursor = '0'
  const allKeys = []
  const totals = { scannedKeys: 0, rounds: 0 }
  let batches = 0
  do {
    const page = await collectScanPage(scanPage, { ...opts, cursor })
    allKeys.push(...page.keys)
    totals.scannedKeys += page.scannedKeys
    totals.rounds += page.rounds
    cursor = page.nextCursor
    batches += 1
    assert.equal(scanReachedLimit(totals, budget.limits), false, '累计远未触顶')
  } while (cursor !== '0' && batches < 100)

  assert.ok(batches >= 2, '稀有键在后段，必然分批才扫到')
  assert.deepEqual(allKeys, ['app:max:config'])
  assert.equal(cursor, '0', '最终扫到游标归零')
  assert.equal(totals.rounds, TOTAL)
})

test('collectScanPage 触到硬上限时收手并标记 exhausted，防止大库卡死', async () => {
  // 游标永不归零的病态库：靠 maxRounds 收手
  let round = 0
  const neverEnd = async () => {
    round += 1
    return [String(round + 1), [`k${round}`]]
  }
  const capped = await collectScanPage(neverEnd, {
    cursor: '0', limit: 200, count: 200, maxRounds: 8, maxScanned: 1000,
  })
  assert.equal(capped.rounds, 8)
  assert.equal(capped.exhausted, true)
  assert.equal(capped.hasMore, true)
  assert.equal(capped.nextCursor, '9', '第 8 轮返回的游标是下一轮，可继续扫描')

  // maxScanned 先触顶时也要收手（COUNT 大、每批键多）
  let round2 = 0
  const manyPerBatch = async () => {
    round2 += 1
    return [String(round2 + 1), Array.from({ length: 10 }, (_, i) => `k${round2}-${i}`)]
  }
  const capped2 = await collectScanPage(manyPerBatch, {
    cursor: '0', limit: 200, count: 200, maxRounds: 100, maxScanned: 25,
  })
  assert.equal(capped2.exhausted, true)
  assert.ok(capped2.scannedKeys >= 25)
  assert.ok(capped2.rounds < 100, '扫描键数先触顶，轮数未用尽')
})

test('collectScanPage 回显 scannedKeys/rounds/exhausted 供前端提示', async () => {
  const page = await collectScanPage(
    async (cursor) => (cursor === '0' ? ['0', ['a', 'b', 'c']] : ['0', []]),
    { cursor: '0', limit: 200, count: 200, maxRounds: 5000, maxScanned: 2_000_000 },
  )
  assert.equal(page.scannedKeys, 3)
  assert.equal(page.rounds, 1)
  assert.equal(page.exhausted, false)
  assert.equal(page.hasMore, false)
})
