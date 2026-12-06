/**
 * Redis 返回值序列化与格式化（纯逻辑）。
 *
 * 服务端把 ioredis 的原始返回（含 Buffer）转成可 JSON 传输的普通值；
 * 浏览器端再按用户选择的视图把普通值格式化成文本。
 */

/** 把 ioredis 返回值转成 JSON 安全的普通值。 */
export function serializeRedisValue(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  if (Buffer.isBuffer(value)) return value.toString('utf8')
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8')
  if (Array.isArray(value)) return value.map(serializeRedisValue)
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, serializeRedisValue(item)]),
    )
  }
  return String(value)
}

/** 判断一段文本是否是合法 JSON（用于 JSON 视图自动高亮判断）。 */
export function tryParseJson(text) {
  if (typeof text !== 'string') return undefined
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    return undefined
  }
}

/**
 * 把序列化后的值格式化为展示文本。
 * @param {unknown} value
 * @param {'raw'|'json'|'table'|'hex'} mode
 */
export function formatRedisValue(value, mode = 'raw') {
  const modeName = ['raw', 'json', 'table', 'hex'].includes(mode) ? mode : 'raw'
  if (modeName === 'json') {
    if (value !== null && typeof value === 'object') return JSON.stringify(value, null, 2)
    // Redis string 里常装着一段 JSON 文本：先解析再缩进，避免二次转义成字符串。
    const parsed = tryParseJson(value)
    return parsed === undefined ? toRawText(value) : JSON.stringify(parsed, null, 2)
  }
  if (modeName === 'hex') {
    return toHexText(value)
  }
  if (modeName === 'table') {
    return toTableText(value)
  }
  return toRawText(value)
}

function scalarText(value) {
  if (value === null || value === undefined) return '(nil)'
  if (typeof value === 'string') return value
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function toRawText(value) {
  if (Array.isArray(value)) {
    return value.map((item, i) => `${i}) ${scalarText(item)}`).join('\n')
  }
  return scalarText(value)
}

function toHexText(value) {
  const toHex = (item) => {
    const text = scalarText(item)
    return Buffer.from(text, 'utf8').toString('hex').replace(/(.{2})/g, '$1 ').trim()
  }
  if (Array.isArray(value)) return value.map((item, i) => `${i}) ${toHex(item)}`).join('\n')
  return toHex(value)
}

/**
 * 表格视图：数组元素按「键/值」成对展示（HGETALL、MGET 等）；
 * 不成对时退化为单列 index/value 表。
 */
function toTableText(value) {
  let fromJsonText = false
  if (typeof value === 'string') {
    const parsed = tryParseJson(value)
    if (parsed !== undefined) { value = parsed; fromJsonText = true }
  }
  if (!Array.isArray(value)) {
    if (value !== null && typeof value === 'object') {
      const rows = Object.entries(value).map(([k, v]) => [k, scalarText(v)])
      return renderTable(['字段', '值'], rows)
    }
    return scalarText(value)
  }
  if (value.length === 0) return '(空数组)'
  const rows = []
  if (!fromJsonText && value.length % 2 === 0 && value.every((item) => typeof item === 'string')) {
    for (let i = 0; i < value.length; i += 2) rows.push([value[i], value[i + 1]])
    return renderTable(['键', '值'], rows)
  }
  for (let i = 0; i < value.length; i++) rows.push([String(i), scalarText(value[i])])
  return renderTable(['#', '值'], rows)
}

function renderTable(headers, rows) {
  const widths = headers.map((head, col) =>
    Math.max(head.length, ...rows.map((row) => String(row[col] ?? '').length)),
  )
  const line = (cells) => cells.map((cell, i) => String(cell ?? '').padEnd(widths[i])).join('  ')
  return [line(headers), widths.map((w) => '-'.repeat(w)).join('  '), ...rows.map(line)].join('\n')
}
