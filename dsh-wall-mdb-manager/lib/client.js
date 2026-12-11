window.__ModuleLoader__.load({
  id: '@sduwall/dsh-wall-mdb-manager',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const react = require('react')
    const h = react.createElement

    /**
     * 模块级共享开关：侧边栏入口与抽屉工作台是两个独立的 slot 组件，
     * 用极简发布订阅同步打开状态，避免依赖宿主未提供的全局 store。
     */
    function createToggleStore() {
      let open = false
      const listeners = new Set()
      return {
        get: () => open,
        set: (next) => {
          open = next
          for (const fn of listeners) fn(open)
        },
        toggle: () => { open = !open; for (const fn of listeners) fn(open) },
        subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
      }
    }
    const workbenchOpen = createToggleStore()

    /**
     * 宿主 layout 服务（dsh-client-ui-layout 提供）。用于申请右栏轨道：
     * frame 会据此重算栅格、让中心列让位并放置宽度手柄。apply 阶段注入。
     */
    let hostLayout = undefined

    const BRIDGE_PREFIX = '/api/@sduwall/dsh-wall-mdb-manager'
    const MAX_STRING_BYTES = 512 * 1024
    // 键名匹配模式里默认按字面量转义的符号（Redis glob 的 [ ] 字符类 + 常见花括号）。
    const DEFAULT_ESCAPE_CHARS = '[]{}'
    // 渐进扫描批间隔：纯前端节奏控制（服务端只回显进度，不消费此值）。
    // 下限与默认均为 300ms ≈ 每秒 3~4 批：用户只能调慢、不能调快，防止填 0
    // 造成紧密循环打爆生产 Redis；上限 2000ms 防止误填超大值让扫描慢到不可用。
    const SCAN_INTERVAL_STORAGE_KEY = 'sduwall:dsh-wall-mdb-manager:scan-interval-config:v1'
    const DEFAULT_SCAN_INTERVAL_MS = 300
    const SCAN_INTERVAL_RANGE = { min: 300, max: 2000 }
    const DEFAULT_BLOCKED = [
      'FLUSHALL', 'FLUSHDB', 'SHUTDOWN', 'DEBUG', 'SCRIPT FLUSH', 'SCRIPT KILL',
      'CONFIG SET', 'CONFIG REWRITE', 'SLAVEOF', 'REPLICAOF', 'MIGRATE',
      'RESTORE', 'SELECT', 'SWAPDB', 'KEYS',
    ]

    /**
     * 连接目录：用「路径字符串」表示任意层级，不维护父子 id。
     * 连接用 group 记录所在路径，目录清单单独保存（支持空目录）。
     * 与服务端 src/connections.js 保持同一套规则（上限 12 层 / 每段 40 字）。
     */
    const MAX_FOLDER_SEGMENTS = 12
    const MAX_FOLDER_NAME_LENGTH = 40

    /** 宽松读取：脏值不抛错，非法段丢弃。 */
    function folderPathOf(value) {
      const raw = typeof value === 'string' ? value : String(value ?? '')
      return raw
        .split('/')
        .map((segment) => segment.trim())
        .filter((segment) => segment !== '' && segment !== '.' && segment !== '..')
        .slice(0, MAX_FOLDER_SEGMENTS)
        .map((segment) => segment.slice(0, MAX_FOLDER_NAME_LENGTH))
        .join('/')
    }

    /** 严格校验：目录名不接受 /，层级与长度有上限，返回完整路径。 */
    function normalizeFolderPath(value) {
      const raw = String(value ?? '').trim()
      if (raw === '') return ''
      const segments = raw.split('/').map((segment) => segment.trim()).filter((segment) => segment !== '')
      if (segments.length > MAX_FOLDER_SEGMENTS) throw new Error(`目录最多 ${MAX_FOLDER_SEGMENTS} 层`)
      for (const segment of segments) {
        if (segment === '.' || segment === '..') throw new Error('目录名不能是 . 或 ..')
        if (segment.length > MAX_FOLDER_NAME_LENGTH) throw new Error(`目录名不能超过 ${MAX_FOLDER_NAME_LENGTH} 个字符`)
      }
      return segments.join('/')
    }

    function folderParent(path) {
      const value = folderPathOf(path)
      const index = value.lastIndexOf('/')
      return index === -1 ? '' : value.slice(0, index)
    }

    function folderAncestors(path) {
      const value = folderPathOf(path)
      if (value === '') return []
      const result = []
      let current = ''
      for (const segment of value.split('/')) {
        current = current === '' ? segment : `${current}/${segment}`
        result.push(current)
      }
      return result
    }

    /** 补齐祖先并排序：只登记叶子目录也能还原完整树。 */
    function expandFolderPaths(list = []) {
      const paths = new Set()
      for (const item of list ?? []) {
        for (const ancestor of folderAncestors(item)) paths.add(ancestor)
      }
      return [...paths].sort((a, b) => a.localeCompare(b, 'zh-CN'))
    }

    /**
     * 目录树模型。folders 是完整路径列表，groups 是各连接所在目录。
     * 节点字段：path / name / depth / children / direct（本层连接数）/ total（含子目录）。
     */
    function buildFolderTree(folders = [], groups = []) {
      const nodes = new Map()
      const ensure = (path) => {
        if (path === '') return undefined
        const existing = nodes.get(path)
        if (existing) return existing
        const segments = path.split('/')
        const node = {
          path,
          name: segments[segments.length - 1],
          depth: segments.length - 1,
          children: [],
          direct: 0,
          total: 0,
        }
        nodes.set(path, node)
        const parent = segments.length > 1 ? segments.slice(0, -1).join('/') : ''
        if (parent !== '') ensure(parent).children.push(node)
        return node
      }
      for (const folder of folders ?? []) ensure(folderPathOf(folder))
      const counters = new Map()
      for (const group of groups ?? []) {
        const path = folderPathOf(group)
        if (path === '') continue
        ensure(path)
        counters.set(path, (counters.get(path) ?? 0) + 1)
      }
      const finalize = (node) => {
        node.direct = counters.get(node.path) ?? 0
        node.children.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
        node.total = node.direct + node.children.reduce((sum, child) => sum + finalize(child), 0)
        return node.total
      }
      const roots = [...nodes.values()].filter((node) => node.depth === 0)
      roots.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
      roots.forEach(finalize)
      return roots
    }

    /** 在目录树中按路径找节点。 */
    function findFolderNode(nodes, path) {
      for (const node of nodes ?? []) {
        if (node.path === path) return node
        const hit = findFolderNode(node.children, path)
        if (hit) return hit
      }
      return undefined
    }

    // ── 命令工作台历史（localStorage）────────────────────────────
    // 历史属于浏览器本地使用痕迹：高频写入、结果可能较大，放 settings
    // 会回写 cordis.patch.yml 并把 YAML 撑大，故统一走 localStorage。
    const HISTORY_STORAGE_KEY = 'sduwall:dsh-wall-mdb-manager:command-history:v1'
    const HISTORY_CONFIG_KEY = 'sduwall:dsh-wall-mdb-manager:command-history-config:v1'
    const DEFAULT_HISTORY_CONFIG = { limit: 20, truncate: true, resultLimit: 8192 }
    const HISTORY_LIMIT_RANGE = { min: 1, max: 200 }
    const RESULT_LIMIT_RANGE = { min: 512, max: 1024 * 1024 }
    // 命令输入框自动扩展：单行下限、约 8 行上限，超过后内部滚动。
    const COMMAND_INPUT_MIN_HEIGHT = 34
    const COMMAND_INPUT_MAX_HEIGHT = 176
    // 单条命令保留最近若干次执行，防止高频命令无限膨胀。
    const MAX_RUNS_PER_COMMAND = 20

    function clampInt(value, fallback, min, max) {
      const parsed = Number(value)
      if (!Number.isFinite(parsed)) return fallback
      return Math.min(max, Math.max(min, Math.round(parsed)))
    }

    /**
     * 归一化扫描间隔（毫秒）：脏值回落到默认 300ms，并夹在 [300, 2000] 区间。
     * 下限等于默认值（最快 300ms）是生产保护——用户只能调慢不能调快，
     * 杜绝把间隔填小让自动续扫退化成紧密循环、打爆 Redis。
     */
    function normalizeScanInterval(input) {
      // 空值（null/undefined/空串/空白）回落到默认 300ms，而非被 Number() 当成 0。
      if (input === undefined || input === null || String(input).trim() === '') {
        return DEFAULT_SCAN_INTERVAL_MS
      }
      return clampInt(input, DEFAULT_SCAN_INTERVAL_MS, SCAN_INTERVAL_RANGE.min, SCAN_INTERVAL_RANGE.max)
    }

    /**
     * 判定输入是否需要纠正：给保存流程用来提示用户「值非法，已改为 X」，
     * 并把输入框草稿同步成实际生效值，避免界面仍显示被拒的非法值造成误解。
     * - 空值：静默回落默认（用户清空输入框，不算非法）
     * - 非数字 / 越界（<300 或 >2000）：非法，需提示
     * - 范围内（含小数四舍五入）：合法
     */
    function scanIntervalOutcome(input) {
      const value = normalizeScanInterval(input)
      const text = String(input ?? '').trim()
      if (text === '') return { value, invalid: false }
      const parsed = Number(text)
      if (!Number.isFinite(parsed)) return { value, invalid: true }
      if (parsed < SCAN_INTERVAL_RANGE.min || parsed > SCAN_INTERVAL_RANGE.max) {
        return { value, invalid: true }
      }
      return { value, invalid: false }
    }

    function normalizeHistoryConfig(input) {
      const source = input && typeof input === 'object' ? input : {}
      return {
        limit: clampInt(source.limit, DEFAULT_HISTORY_CONFIG.limit, HISTORY_LIMIT_RANGE.min, HISTORY_LIMIT_RANGE.max),
        resultLimit: clampInt(source.resultLimit, DEFAULT_HISTORY_CONFIG.resultLimit, RESULT_LIMIT_RANGE.min, RESULT_LIMIT_RANGE.max),
        truncate: source.truncate !== false,
      }
    }

    /** 按 UTF-8 字节计数，纯 JS 实现，避免依赖 TextEncoder。 */
    function utf8ByteLength(text) {
      let bytes = 0
      for (const ch of String(text ?? '')) {
        const code = ch.codePointAt(0)
        bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4
      }
      return bytes
    }

    /** 按字节上限截断，保证不会把一个多字节字符截成半个。 */
    function truncateUtf8(text, limit) {
      let kept = 0
      let bytes = 0
      for (const ch of String(text ?? '')) {
        const code = ch.codePointAt(0)
        const size = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4
        if (bytes + size > limit) break
        bytes += size
        kept += ch.length
      }
      return String(text ?? '').slice(0, kept)
    }

    /**
     * 收敛单条执行结果。truncate=false 时原样保留；超过上限截断并标注原始字节数，
     * 标注本身允许略微超出上限，避免为了几个标记字节再截掉有效内容。
     */
    function truncateHistoryResult(text, config = DEFAULT_HISTORY_CONFIG) {
      const settings = normalizeHistoryConfig(config)
      const value = String(text ?? '')
      const bytes = utf8ByteLength(value)
      if (!settings.truncate || bytes <= settings.resultLimit) {
        return { text: value, bytes, truncated: false }
      }
      return {
        text: `${truncateUtf8(value, settings.resultLimit)}\n…（已截断：原 ${bytes} 字节，上限 ${settings.resultLimit} 字节）`,
        bytes,
        truncated: true,
      }
    }

    // 命令行数的绝对硬上限：仅在配置被改到极小、用户又不执行任何命令时兜底，
    // 防止极端情况下 localStorage 无限膨胀。正常流程由 trimHistoryToLimit 管理。
    const HISTORY_HARD_CAP = 200

    /**
     * 把一次执行聚合进历史数组：同一命令合并成一行，count 累加，runs 保留每次的
     * 时间/成功失败/耗时/结果（最新在前），按最近执行时间排序（最近在前、最早在末尾）。
     * 本函数不按 limit 裁剪——超限状态要保留下来提示用户自行选择删除；裁剪交给
     * trimHistoryToLimit 在下次执行命令前执行。纯函数、不改入参。
     */
    function buildCommandHistory(history, entry, config = DEFAULT_HISTORY_CONFIG) {
      const settings = normalizeHistoryConfig(config)
      const command = String(entry?.command ?? '').trim()
      if (!command) return Array.isArray(history) ? history : []
      const result = truncateHistoryResult(entry?.result ?? '', settings)
      const run = {
        at: entry?.at || new Date().toISOString(),
        ok: entry?.ok !== false,
        elapsedMs: Number.isFinite(entry?.elapsedMs) ? entry.elapsedMs : undefined,
        result: result.text,
        truncated: result.truncated,
      }
      const list = Array.isArray(history) ? history : []
      const next = list.map((item) => ({
        ...item,
        runs: Array.isArray(item?.runs) ? [...item.runs] : [],
      }))
      const index = next.findIndex((item) => item?.command === command)
      if (index >= 0) {
        next[index].count = (Number(next[index].count) || 0) + 1
        next[index].runs = [run, ...next[index].runs].slice(0, MAX_RUNS_PER_COMMAND)
        next[index].lastAt = run.at
      } else {
        next.unshift({ command, count: 1, lastAt: run.at, runs: [run] })
      }
      // ISO 时间戳可直接按字典序排序，避开 localeCompare 的环境差异。
      // 相同 lastAt 时保持原有相对顺序（稳定排序），删末尾即删最早加入的。
      next.sort((a, b) => (String(a.lastAt) < String(b.lastAt) ? 1 : String(a.lastAt) > String(b.lastAt) ? -1 : 0))
      return next.slice(0, HISTORY_HARD_CAP)
    }

    /**
     * 执行下一条命令前的裁剪：历史仍超限时，从列表末尾（最早执行）起删除，
     * 直到回到 limit 条以内。返回 { history, removed }，removed 是被删的命令名，
     * 供 UI 提示「已自动删除最早的命令」。纯函数、不改入参。
     */
    function trimHistoryToLimit(history, config = DEFAULT_HISTORY_CONFIG) {
      const settings = normalizeHistoryConfig(config)
      const list = Array.isArray(history) ? history : []
      if (list.length <= settings.limit) return { history: list, removed: [] }
      const keep = Math.max(0, settings.limit)
      // 列表按最近执行时间降序，末尾是最早执行的；保留前 keep 条，其余删除。
      const removed = list.slice(keep).map((item) => item?.command ?? '')
      return { history: list.slice(0, keep), removed }
    }

    /** 历史时间统一显示 MM-DD HH:mm:ss，不依赖浏览器 locale。 */
    function formatHistoryTime(iso) {
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return String(iso ?? '')
      const pad = (n) => String(n).padStart(2, '0')
      return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    }

    /**
     * 删除历史：{ all: true } 清空；只给 command 删除该命令全部记录；
     * 给 command + at 删除单次执行（count 同步减一，runs 空了就移除该行）。
     * 纯函数、不改入参。
     */
    function removeHistoryEntry(history, selector = {}) {
      const list = Array.isArray(history) ? history : []
      if (selector?.all === true) return []
      const command = String(selector?.command ?? '')
      const at = selector?.at
      const next = []
      for (const item of list) {
        if (item?.command !== command) { next.push(item); continue }
        if (at === undefined || at === null || at === '') continue
        const runs = (Array.isArray(item.runs) ? item.runs : []).filter((run) => run?.at !== at)
        if (runs.length === 0) continue
        next.push({ ...item, runs, count: Math.max(0, (Number(item.count) || 0) - 1) })
      }
      return next
    }

    /** localStorage 读写包装：解析失败/配额超限都降级为默认值，不抛给 UI。 */
    function readHistoryStorage(storage, key, fallback) {
      try {
        const raw = storage?.getItem(key)
        if (!raw) return fallback
        return JSON.parse(raw) ?? fallback
      } catch {
        return fallback
      }
    }

    function writeHistoryStorage(storage, key, value) {
      try {
        storage?.setItem(key, JSON.stringify(value))
        return true
      } catch {
        return false
      }
    }

    /**
     * 合并两页键树（用于「加载更多」累加展示）：
     * folder 按 path 归并 children，key 按完整键名去重，顺序沿用服务端排序。
     * 纯函数、不改入参，便于单测验证跨页不重复、不丢键。
     */
    function mergeKeyTrees(base = [], extra = []) {
      const nodes = new Map()
      const root = []
      const upsert = (list, parent) => {
        for (const node of list ?? []) {
          if (node.type === 'key') {
            if (nodes.has(`k:${node.key}`)) continue
            const copy = { ...node }
            nodes.set(`k:${node.key}`, copy)
            parent.push(copy)
          } else {
            const id = `f:${node.path}`
            let copy = nodes.get(id)
            if (!copy) {
              copy = { ...node, children: [] }
              nodes.set(id, copy)
              parent.push(copy)
            }
            upsert(node.children, copy.children)
          }
        }
      }
      upsert(base, root)
      upsert(extra, root)
      // 各层 folder 按 label 排序、key 按 key 排序，与服务端 groupKeys 一致。
      const sortLevel = (list) => {
        list.sort((a, b) => {
          if (a.type !== b.type) return a.type === 'folder' ? -1 : 1
          return (a.type === 'folder' ? a.label : a.key).localeCompare(
            b.type === 'folder' ? b.label : b.key)
        })
        for (const node of list) if (node.type === 'folder') sortLevel(node.children)
      }
      sortLevel(root)
      return root
    }

    /** 连接在界面上的完整标签：有目录时带上路径。 */
    function connectionLabel(connection) {
      const group = folderPathOf(connection?.group ?? '')
      return group === '' ? (connection?.name ?? '') : `${group} / ${connection?.name ?? ''}`
    }

    async function callBridge(path, body) {
      try {
        const response = await fetch(`${BRIDGE_PREFIX}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body ?? {}),
        })
        if (!response.ok) return { ok: false, code: 'http-error', message: `HTTP ${response.status}` }
        return await response.json()
      } catch (error) {
        return {
          ok: false,
          code: 'unreachable',
          message: error instanceof Error ? error.message : String(error),
        }
      }
    }

    /**
     * 宿主设计 token。DSH 客户端的实际变量是 --dsw-alias-* 系列（见
     * dsh-client-ui-theme/design-platform.css），此前用的 --dsh-color-* 在宿主
     * 并不存在，全部落到回退值，浅色主题下会变成一整块深色面板浮在应用上。
     * 这里统一改用宿主真实 token，仅保留极少量回退以防宿主版本差异。
     */
    const theme = {
      surface: 'var(--dsw-alias-bg-base, #ffffff)',
      panel: 'var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base, #ffffff))',
      card: 'var(--dsw-alias-card-fill, transparent)',
      cardHover: 'var(--dsw-alias-card-fill-hover, transparent)',
      border: 'var(--dsw-alias-border-l3, rgba(0,0,0,0.12))',
      borderStrong: 'var(--dsw-alias-border-l4, rgba(0,0,0,0.16))',
      text: 'var(--dsw-alias-label-primary, inherit)',
      textSecondary: 'var(--dsw-alias-label-secondary, inherit)',
      textTertiary: 'var(--dsw-alias-label-tertiary, inherit)',
      // 强调色用 state-business-primary，而不是 button-primary-fill：
      // 后者在深色主题下解析为近白色（bluish-50），而 label-on-color 同为纯白，
      // 两者相撞会让选中态按钮变成"白底白字"、完全看不见。
      // state-business-primary 深色为亮蓝（deepseek-400）、浅色为正蓝（deepseek-500），
      // 配 label-on-color 的白字在两种主题下都清晰。
      primary: 'var(--dsw-alias-state-business-primary, #4169e1)',
      primaryHover: 'var(--dsw-alias-state-business-primary, #4169e1)',
      primaryText: 'var(--dsw-alias-label-on-color, #ffffff)',
      hover: 'var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,0.06))',
      radius: 'var(--dsw-radius-sm, 8px)',
      radiusMd: 'var(--dsw-radius-md, 12px)',
    }

    const style = {
      section: { padding: 0 },
      row: { marginBottom: 12 },
      grid: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12 },
      label: { display: 'block', fontSize: 13, fontWeight: 600, marginBottom: 5, color: theme.text },
      input: {
        width: '100%', boxSizing: 'border-box', padding: '7px 10px', borderRadius: theme.radius,
        border: `1px solid ${theme.border}`,
        background: 'transparent', color: theme.text,
        fontSize: 13, fontFamily: 'inherit',
      },
      mono: {
        width: '100%', boxSizing: 'border-box', padding: '7px 10px', borderRadius: theme.radius,
        border: `1px solid ${theme.border}`,
        background: 'transparent', color: theme.text,
        fontSize: 12, fontFamily: 'monospace',
      },
      textarea: {
        width: '100%', boxSizing: 'border-box', minHeight: 96, padding: '7px 10px',
        borderRadius: theme.radius, border: `1px solid ${theme.border}`,
        background: 'transparent', color: theme.text,
        fontSize: 12, lineHeight: 1.6, fontFamily: 'monospace', resize: 'vertical',
      },
      output: {
        width: '100%', boxSizing: 'border-box', minHeight: 200, maxHeight: '48vh',
        overflow: 'auto', padding: '10px 12px', borderRadius: theme.radius,
        border: `1px solid ${theme.border}`,
        background: theme.card, color: theme.text,
        fontSize: 12, lineHeight: 1.6, fontFamily: 'monospace', whiteSpace: 'pre-wrap',
        wordBreak: 'break-all',
      },
      hint: { margin: '5px 0 0', fontSize: 12, color: theme.textSecondary, lineHeight: 1.5 },
      button: {
        minHeight: 30, padding: '5px 12px', borderRadius: theme.radius,
        border: `1px solid ${theme.border}`,
        background: 'transparent', color: theme.text,
        fontSize: 12, cursor: 'pointer',
      },
      primary: {
        minHeight: 30, padding: '5px 14px', borderRadius: theme.radius,
        border: `1px solid ${theme.primary}`,
        background: theme.primary, color: theme.primaryText,
        fontSize: 12, cursor: 'pointer',
      },
      danger: {
        minHeight: 30, padding: '5px 12px', borderRadius: theme.radius,
        border: '1px solid var(--dsw-alias-state-error-primary, #d93025)', background: 'transparent',
        color: 'var(--dsw-alias-state-error-primary, #d93025)', fontSize: 12, cursor: 'pointer',
      },
      tab: { minHeight: 30, padding: '5px 14px', borderRadius: theme.radius, fontSize: 12, cursor: 'pointer' },
      card: {
        padding: 12, borderRadius: theme.radiusMd, marginBottom: 10, cursor: 'pointer',
        border: `1px solid ${theme.border}`,
      },
    }

    /**
     * DBeaver 风格树箭头：折叠朝右、展开朝下，叶子节点留等宽占位保证层级对齐。
     * 用 currentColor 跟随宿主主题文字色，深浅主题都能看清。
     */
    function TreeChevron(props) {
      const open = props.open === true
      const expandable = props.expandable !== false
      const triangle = open
        ? {
            width: 0, height: 0,
            borderLeft: '5px solid transparent', borderRight: '5px solid transparent',
            borderTop: '6px solid currentColor',
          }
        : {
            width: 0, height: 0,
            borderTop: '5px solid transparent', borderBottom: '5px solid transparent',
            borderLeft: '6px solid currentColor',
          }
      return h('span', {
        'aria-hidden': 'true',
        style: {
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          width: 12, height: 12, flexShrink: 0,
          color: theme.text, opacity: expandable ? 0.85 : 0.25,
        },
      }, expandable
        ? h('span', { style: triangle })
        : h('span', { style: { width: 3, height: 3, borderRadius: '50%', background: 'currentColor' } }))
    }

    function getPath(object, path) {
      let cursor = object
      for (const part of path) {
        if (cursor === undefined || cursor === null) return undefined
        cursor = cursor[part]
      }
      return cursor
    }

    function parseList(text) {
      return String(text ?? '')
        .split(/[\n,;]+/)
        .map((item) => item.trim().toUpperCase())
        .filter(Boolean)
    }

    function listText(value) {
      return Array.isArray(value) ? value.join('\n') : ''
    }

    /** 简易 Redis 返回值格式化（与服务端 src/redis-value.js 语义一致）。 */
    function scalarText(value) {
      if (value === null || value === undefined) return '(nil)'
      if (typeof value === 'string') return value
      if (typeof value === 'object') return JSON.stringify(value)
      return String(value)
    }
    function rawText(value) {
      if (Array.isArray(value)) return value.map((v, i) => `${i}) ${scalarText(v)}`).join('\n')
      return scalarText(value)
    }
    function hexText(value) {
      const one = (v) => Array.from(new TextEncoder().encode(scalarText(v)))
        .map((b) => b.toString(16).padStart(2, '0')).join(' ')
      if (Array.isArray(value)) return value.map((v, i) => `${i}) ${one(v)}`).join('\n')
      return one(value)
    }
    function tableText(value) {
      // Redis string 里可能是 JSON 对象/数组文本，先解析成结构化值再出表。
      let fromJsonText = false
      if (typeof value === 'string') {
        const parsed = parseJsonText(value)
        if (parsed !== undefined) { value = parsed; fromJsonText = true }
      }
      if (!Array.isArray(value)) {
        if (value !== null && typeof value === 'object') {
          return renderTable(['字段', '值'], Object.entries(value).map(([k, v]) => [k, scalarText(v)]))
        }
        return scalarText(value)
      }
      if (value.length === 0) return '(空数组)'
      const rows = []
      // JSON 文本里的数组按索引列展示；Redis 原生扁平数组（HGETALL/MGET）才按键值对。
      if (!fromJsonText && value.length % 2 === 0 && value.every((v) => typeof v === 'string')) {
        for (let i = 0; i < value.length; i += 2) rows.push([value[i], value[i + 1]])
        return renderTable(['键', '值'], rows)
      }
      value.forEach((v, i) => rows.push([String(i), scalarText(v)]))
      return renderTable(['#', '值'], rows)
    }
    function renderTable(headers, rows) {
      const widths = headers.map((head, col) =>
        Math.max(head.length, ...rows.map((row) => String(row[col] ?? '').length)),
      )
      const line = (cells) => cells.map((cell, i) => String(cell ?? '').padEnd(widths[i])).join('  ')
      return [line(headers), widths.map((w) => '-'.repeat(w)).join('  '), ...rows.map(line)].join('\n')
    }
    /**
     * JSON 视图：Redis 的 string 值常常是「字符串里装着一段 JSON 文本」。
     * 直接 JSON.stringify 会把它再包一层引号并转义所有引号，看起来像变成了字符串。
     * 先尝试解析文本，只有解析成功才按对象/数组缩进格式化；非 JSON 文本保持原文。
     */
    function parseJsonText(value) {
      if (typeof value !== 'string') return undefined
      const trimmed = value.trim()
      if (trimmed === '') return undefined
      try { return JSON.parse(trimmed) } catch { return undefined }
    }
    function formatValue(value, mode) {
      if (mode === 'json') {
        if (value !== null && typeof value === 'object') return JSON.stringify(value, null, 2)
        const parsed = parseJsonText(value)
        // 解析失败时退回原文，避免把普通文本误显示成带引号的 JSON 字符串。
        return parsed === undefined ? rawText(value) : JSON.stringify(parsed, null, 2)
      }
      if (mode === 'hex') return hexText(value)
      if (mode === 'table') return tableText(value)
      return rawText(value)
    }

    /**
     * 命令输入框自动扩展的高度计算：按内容 scrollHeight 增高，
     * 下限 min（保留单行时的紧凑外观），上限 max（超过后由 textarea 内部滚动）。
     * 纯函数，便于单测边界。
     */
    function autoGrowHeight(scrollHeight, min = COMMAND_INPUT_MIN_HEIGHT, max = COMMAND_INPUT_MAX_HEIGHT) {
      if (!Number.isFinite(scrollHeight)) return min
      return Math.max(min, Math.min(scrollHeight, max))
    }

    /**
     * 复制文本到剪贴板：优先 Clipboard API（需安全上下文 + 权限），
     * 失败则降级到隐藏 textarea + execCommand('copy')（兼容宿主 webview / http 页面）。
     * navigator/document 可注入以便单测；返回是否成功。
     */
    async function copyTextToClipboard(text, env = {}) {
      const value = String(text ?? '')
      const nav = env.navigator ?? (typeof navigator !== 'undefined' ? navigator : undefined)
      const doc = env.document ?? (typeof document !== 'undefined' ? document : undefined)
      try {
        if (nav?.clipboard?.writeText) {
          await nav.clipboard.writeText(value)
          return true
        }
      } catch { /* 权限或非安全上下文失败，落到降级方案 */ }
      try {
        if (!doc?.createElement || !doc?.body) return false
        const area = doc.createElement('textarea')
        area.value = value
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.top = '-9999px'
        area.style.left = '-9999px'
        doc.body.appendChild(area)
        area.select()
        if (typeof area.setSelectionRange === 'function') area.setSelectionRange(0, value.length)
        const ok = doc.execCommand?.('copy') === true
        doc.body.removeChild(area)
        return ok
      } catch {
        return false
      }
    }

    /**
     * 前端语法预检：与服务端 src/commands.js 同源规则（目录由 /commands 下发）。
     * 只做语法层校验，安全判定仍由服务端网关兜底，这里禁用按钮是为了防手误。
     */
    function checkSyntax(text, catalog) {
      const tokens = String(text ?? '').trim().split(/\s+/).filter(Boolean)
      if (tokens.length === 0) return { ok: false, reason: '' }
      const upper = tokens.map((t) => t.toUpperCase())
      let name = upper[0]
      let consumed = 1
      if (upper.length >= 2 && catalog.some((c) => c.name === `${upper[0]} ${upper[1]}`)) {
        name = `${upper[0]} ${upper[1]}`
        consumed = 2
      }
      const meta = catalog.find((c) => c.name === name)
      if (!meta) return { ok: false, reason: `未知命令 ${name}，请从联想列表选择`, name }
      const count = tokens.length - consumed
      if (count < meta.minArgs) {
        return { ok: false, reason: `${name} 至少需要 ${meta.minArgs} 个参数 · 用法 ${meta.hint}`, name, meta }
      }
      if (meta.maxArgs !== null && count > meta.maxArgs) {
        return { ok: false, reason: `${name} 最多 ${meta.maxArgs} 个参数 · 用法 ${meta.hint}`, name, meta }
      }
      return { ok: true, name, meta }
    }

    /**
     * 当前输入的首词是否已精确匹配命令目录中的某条命令。
     * 用于区分「用户已经敲完一条合法命令」（不该被回车自动补全覆盖）
     * 与「用户只敲了前缀」（回车应补全候选）。
     */
    function isExactCommand(text, catalog) {
      const trimmed = String(text ?? '').trimStart()
      if (trimmed === '' || /\s/.test(trimmed)) return false
      const upper = trimmed.toUpperCase()
      return catalog.some((c) => c.name === upper)
    }

    function suggestCommands(text, catalog) {
      const trimmed = String(text ?? '').trimStart()
      if (trimmed === '' || /\s/.test(trimmed)) return []
      const prefix = trimmed.toUpperCase()
      return catalog
        .filter((c) => c.name.startsWith(prefix) && c.name !== prefix)
        .sort((a, b) => a.name.length - b.name.length)
        .slice(0, 8)
    }

    /** 人类可读的字节数。 */
    function humanBytes(bytes) {
      if (typeof bytes !== 'number' || bytes < 0) return undefined
      if (bytes < 1024) return `${bytes} B`
      const units = ['KB', 'MB', 'GB', 'TB']
      let value = bytes / 1024
      let i = 0
      while (value >= 1024 && i < units.length - 1) { value /= 1024; i++ }
      return `${value.toFixed(2)} ${units[i]}`
    }

    const CONNECTION_FIELDS = [
      { key: 'host', label: '主机', placeholder: '127.0.0.1' },
      { key: 'port', label: '端口', placeholder: '6379', number: true },
      { key: 'username', label: '用户名', placeholder: '选填（Redis 6 ACL）' },
      { key: 'db', label: '数据库编号', placeholder: '0', number: true },
      { key: 'connectTimeout', label: '连接超时（ms）', placeholder: '5000', number: true },
      { key: 'commandTimeout', label: '命令超时（ms）', placeholder: '5000', number: true },
      { key: 'maxRetriesPerRequest', label: '重试次数', placeholder: '1', number: true },
    ]

    /**
     * 把表单草稿里的单个字段转成提交值。只有显式标记 number 的字段才做数值转换；
     * host / username 这类字符串字段必须原样保留（IP、主机名、ACL 用户名都可能含点或字母）。
     * 返回 { ok:false } 表示数值字段非法，调用方据此中止保存。
     */
    function coerceConnectionField(key, value, fields, notify) {
      const field = (fields ?? []).find((f) => f.key === key && f.number === true)
      if (!field) return { ok: true, value }
      const parsed = Number(value)
      if (!Number.isFinite(parsed)) {
        notify('error', `「${field.label ?? key}」必须是数字`)
        return { ok: false }
      }
      return { ok: true, value: parsed }
    }

    /** 顶部可选数据库类型。当前只有 redis；接入新类型时在此登记即可联动 UI。 */
    const DB_TYPE_OPTIONS = [
      { value: 'redis', label: 'Redis' },
    ]

    /**
     * 连接选择器：按「连接管理」的目录树展示，层级不限。
     *
     * 原生 <select> 只支持一层 optgroup，表达不了「服务/环境/库」这种多层关系，
     * 所以这里自绘下拉：目录行可折叠、连接行可选中，选中值显示为「路径 / 名称」。
     * 数据全部来自 MdbSection 的 connections/folders，连接管理里改名、移动、删目录后，
     * 这里和其他标签页会一起重渲染，不需要额外的同步逻辑。
     */
    function ConnectionPicker(props) {
      const connections = props.connections ?? []
      const folders = props.folders ?? []
      const value = props.value ?? ''
      const disabled = props.disabled === true
      const [open, setOpen] = react.useState(false)
      const [collapsed, setCollapsed] = react.useState({})
      const boxRef = react.useRef(null)

      react.useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => {
          if (boxRef.current && !boxRef.current.contains(event.target)) setOpen(false)
        }
        document.addEventListener('mousedown', onPointerDown)
        return () => document.removeEventListener('mousedown', onPointerDown)
      }, [open])

      const selected = connections.find((c) => c.id === value)
      const tree = buildFolderTree(folders, connections.map((c) => c.group ?? ''))
      const rootConnections = connections.filter((c) => (c.group ?? '') === '')
      const rootCollapsed = collapsed.__root__ === true

      const rowStyle = {
        display: 'flex', alignItems: 'center', gap: 6, width: '100%',
        border: 'none', background: 'transparent', color: 'inherit',
        cursor: 'pointer', textAlign: 'left', font: 'inherit',
        padding: '5px 6px', borderRadius: theme.radius,
      }

      const pick = (id) => {
        setOpen(false)
        if (id !== value && typeof props.onChange === 'function') props.onChange(id)
      }

      const renderConnection = (conn, depth) => h('button', {
        key: conn.id, type: 'button', title: connectionLabel(conn),
        style: {
          ...rowStyle,
          paddingLeft: 6 + depth * 12,
          background: conn.id === value ? theme.hover : 'transparent',
        },
        onClick: () => pick(conn.id),
      },
        h('span', { style: { width: 12, flexShrink: 0, fontSize: 10, opacity: 0.85 } }, conn.id === value ? '✓' : ''),
        h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12 } }, conn.name),
        h('span', { style: { fontSize: 10, opacity: 0.5, flexShrink: 0 } }, `${conn.host}:${conn.port}`),
      )

      const renderFolder = (node) => {
        const isCollapsed = collapsed[node.path] === true
        const items = connections.filter((c) => (c.group ?? '') === node.path)
        return h('div', { key: node.path },
          h('button', {
            type: 'button',
            'aria-expanded': !isCollapsed && (node.children.length > 0 || items.length > 0),
            style: { ...rowStyle, paddingLeft: 6 + node.depth * 12 },
            onClick: () => setCollapsed((prev) => ({ ...prev, [node.path]: !isCollapsed })),
          },
            h(TreeChevron, {
              open: !isCollapsed,
              expandable: node.children.length > 0 || items.length > 0,
            }),
            h('span', { style: { flex: 1, fontSize: 12, opacity: 0.75, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, node.name),
            h('span', { style: { fontSize: 10, opacity: 0.45, flexShrink: 0 } }, String(node.total)),
          ),
          isCollapsed
            ? null
            : h('div', null,
                items.map((conn) => renderConnection(conn, node.depth + 1)),
                node.children.map(renderFolder)),
        )
      }

      return h('div', { ref: boxRef, style: { position: 'relative', flex: 1, minWidth: 0 } },
        h('button', {
          type: 'button',
          disabled,
          title: selected ? connectionLabel(selected) : '',
          style: {
            ...style.input,
            display: 'flex', alignItems: 'center', gap: 6, width: '100%',
            textAlign: 'left', cursor: disabled ? 'not-allowed' : 'pointer',
            opacity: disabled ? 0.6 : 1,
          },
          onClick: () => setOpen((prev) => !prev),
        },
          // 选中值分两段：目录路径淡、连接名加粗，扫一眼就知道选的是哪个服务、哪个环境。
          h('span', {
            style: {
              flex: 1, minWidth: 0, display: 'flex', alignItems: 'baseline', gap: 4,
              overflow: 'hidden', whiteSpace: 'nowrap', fontSize: 13,
            },
          },
            selected
              ? [
                  selected.group
                    ? h('span', {
                        key: 'path',
                        style: { fontSize: 11, opacity: 0.55, overflow: 'hidden', textOverflow: 'ellipsis' },
                      }, `${selected.group} /`)
                    : null,
                  h('span', {
                    key: 'name',
                    style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' },
                  }, selected.name),
                ]
              : h('span', { style: { opacity: 0.7 } }, props.placeholder ?? '请选择连接'),
          ),
          h('span', { style: { fontSize: 10, opacity: 0.6 } }, open ? '▴' : '▾'),
        ),
        open
          ? h('div', {
              style: {
                position: 'absolute', top: 'calc(100% + 4px)', left: 0, right: 0, zIndex: 40,
                maxHeight: 320, overflowY: 'auto', padding: 4,
                borderRadius: theme.radius, border: `1px solid ${theme.border}`,
                // 用不透明的 bg-base：bg-layer-1 在深色主题下是半透明的，
                // 会让下面的服务器信息透出来。
                background: theme.surface, boxShadow: '0 8px 24px rgba(0,0,0,0.18)',
              },
            },
              connections.length === 0
                ? h('div', { style: { padding: '8px 6px', fontSize: 12, opacity: 0.6 } }, '暂无连接')
                : null,
              rootConnections.length > 0
                ? h('div', { key: '__root__' },
                    h('button', {
                      type: 'button',
                      'aria-expanded': !rootCollapsed,
                      style: { ...rowStyle },
                      onClick: () => setCollapsed((prev) => ({ ...prev, __root__: !rootCollapsed })),
                    },
                      h(TreeChevron, { open: !rootCollapsed, expandable: true }),
                      h('span', { style: { flex: 1, fontSize: 11, opacity: 0.55 } }, '根目录'),
                      h('span', { style: { fontSize: 10, opacity: 0.45 } }, String(rootConnections.length)),
                    ),
                    rootCollapsed ? null : rootConnections.map((conn) => renderConnection(conn, 0)),
                  )
                : null,
              tree.map(renderFolder),
            )
          : null,
      )
    }

    /** 顶层分区：连接管理 / 命令工作台 / 安全策略。所有 Hook 前置。 */
    function MdbSection() {
      const [state, setState] = react.useState({ status: 'loading' })
      const [tab, setTab] = react.useState('browser')
      // 数据库类型：驱动 tab 显示与连接过滤，默认 redis。
      const [dbType, setDbType] = react.useState('redis')
      const [notice, setNotice] = react.useState(undefined)
      const [connections, setConnections] = react.useState([])
      // 目录树：folders 为完整路径数组；folderScope 是当前选中的目录（'' = 根目录）。
      const [folders, setFolders] = react.useState([])
      const [folderScope, setFolderScope] = react.useState('')
      const [showAllConnections, setShowAllConnections] = react.useState(false)
      const [newFolder, setNewFolder] = react.useState(undefined)
      const [renamingFolder, setRenamingFolder] = react.useState(undefined)
      const [deletingFolder, setDeletingFolder] = react.useState('')
      // 连接删除的两步确认：保存待确认的连接 id，切换标签页/选中项/开始编辑即失效。
      const [confirmDeleteId, setConfirmDeleteId] = react.useState('')
      // 默认展开：新目录建好就能看到子项，折叠状态按 path 记忆。
      const [foldedFolders, setFoldedFolders] = react.useState({})
      const [activeId, setActiveId] = react.useState('')
      const [editing, setEditing] = react.useState(undefined)
      const [drafts, setDrafts] = react.useState({})
      const [saving, setSaving] = react.useState(false)
      const [probingId, setProbingId] = react.useState('')
      const [command, setCommand] = react.useState('')
      const [history, setHistory] = react.useState([])
      const [historyIndex, setHistoryIndex] = react.useState(-1)
      // 命令历史：localStorage 持久化，按命令聚合；配置可由页面调整（不落插件配置）。
      const [historyConfig, setHistoryConfig] = react.useState(DEFAULT_HISTORY_CONFIG)
      const [historyDraft, setHistoryDraft] = react.useState(DEFAULT_HISTORY_CONFIG)
      // 渐进扫描批间隔：localStorage 偏好，默认 300ms，带下限保护（不落插件配置）。
      // 编辑草稿在 KeyBrowser 内部维护，这里只保存已生效的值。
      const [scanIntervalConfig, setScanIntervalConfig] = react.useState(DEFAULT_SCAN_INTERVAL_MS)
      const [expandedCommand, setExpandedCommand] = react.useState('')
      const [expandedRun, setExpandedRun] = react.useState(-1)
      const [confirmClearHistory, setConfirmClearHistory] = react.useState(false)
      const [result, setResult] = react.useState(undefined)
      const [resultMode, setResultMode] = react.useState('raw')
      const [running, setRunning] = react.useState(false)
      const [elapsed, setElapsed] = react.useState(undefined)
      const [catalog, setCatalog] = react.useState([])
      const [showSuggest, setShowSuggest] = react.useState(true)
      const [suggestIndex, setSuggestIndex] = react.useState(-1)
      const [info, setInfo] = react.useState(undefined)
      const [infoLoading, setInfoLoading] = react.useState(false)
      // 命令输入框自动扩展：内容变化时先归零再按 scrollHeight 增高，上限由 autoGrowHeight 控制。
      const commandRef = react.useRef(null)
      react.useEffect(() => {
        const el = commandRef.current
        if (!el) return
        el.style.height = 'auto'
        el.style.height = `${autoGrowHeight(el.scrollHeight)}px`
      }, [command])

      const reload = react.useCallback(async () => {
        const [described, connResult, cmdResult] = await Promise.all([
          callBridge('/describe'),
          callBridge('/connections'),
          callBridge('/commands'),
        ])
        if (!described.ok) {
          setState({ status: 'unavailable', message: described.message, code: described.code })
          return
        }
        const list = connResult.ok ? (connResult.value?.connections ?? []) : []
        setState({
          status: 'ready',
          enabled: described.value?.value?.enabled === true,
          revision: described.value?.revision,
          writable: described.writable !== false,
          escapeChars: described.value?.value?.patternEscapeChars ?? DEFAULT_ESCAPE_CHARS,
        })
        if (cmdResult.ok && Array.isArray(cmdResult.value)) setCatalog(cmdResult.value)
        // 相同数据不换引用：后台静默刷新时避免 KeyBrowser 等子组件重复拉取。
        setConnections((prev) => (JSON.stringify(prev) === JSON.stringify(list) ? prev : list))
        const nextFolders = Array.isArray(connResult.value?.folders) ? connResult.value.folders : []
        setFolders((prev) => (JSON.stringify(prev) === JSON.stringify(nextFolders) ? prev : nextFolders))
      }, [])

      const refreshInfo = react.useCallback(async (id) => {
        if (!id) return
        setInfoLoading(true)
        const response = await callBridge('/server-info', { connectionId: id })
        setInfoLoading(false)
        if (response.ok) setInfo(response.value)
        else setInfo({ error: response.message ?? '读取信息失败' })
      }, [])

      // 历史与配置从浏览器本地恢复（只影响本浏览器，不写 cordis.patch.yml）。
      react.useEffect(() => {
        const storage = window?.localStorage
        const restored = normalizeHistoryConfig(readHistoryStorage(storage, HISTORY_CONFIG_KEY, DEFAULT_HISTORY_CONFIG))
        setHistoryConfig(restored)
        setHistoryDraft(restored)
        const restoredInterval = normalizeScanInterval(
          readHistoryStorage(storage, SCAN_INTERVAL_STORAGE_KEY, DEFAULT_SCAN_INTERVAL_MS))
        setScanIntervalConfig(restoredInterval)
        const stored = readHistoryStorage(storage, HISTORY_STORAGE_KEY, [])
        setHistory((Array.isArray(stored) ? stored : []).slice(0, restored.limit))
      }, [])

      react.useEffect(() => { void reload() }, [reload])

      // 切标签页时顺手重读一次：刚从连接管理切回来就能看到最新连接/目录。
      react.useEffect(() => { void reload() }, [tab, reload])

      /**
       * 跨窗口同步：连接与目录也可能被别的窗口、设置页或另一个标签页改掉。
       * 这里在窗口获得焦点、切回可见时立即重读，并在可见状态下每 8 秒静默轮询一次，
       * 保证「任何一处改动，所有标签页的连接树一起变」。
       */
      react.useEffect(() => {
        if (state.status !== 'ready') return undefined
        const tick = () => { if (!document.hidden) void reload() }
        const timer = window.setInterval(tick, 8000)
        window.addEventListener('focus', tick)
        document.addEventListener('visibilitychange', tick)
        return () => {
          window.clearInterval(timer)
          window.removeEventListener('focus', tick)
          document.removeEventListener('visibilitychange', tick)
        }
      }, [state.status, reload])

      // 目录可能在别的窗口被删掉：把失效的选中目录回退到最近的现存祖先，避免停在空目录。
      react.useEffect(() => {
        if (folderScope === '') return
        const known = new Set(folders)
        if (known.has(folderScope)) return
        const alive = folderAncestors(folderScope).filter((path) => known.has(path))
        setFolderScope(alive.length > 0 ? alive[alive.length - 1] : '')
      }, [folders, folderScope])

      // 当前类型下的连接与选中项：切换类型时只看对应连接。
      // 必须在下方引用它的 useEffect 之前声明，避免 TDZ 报错。
      const typedConnections = react.useMemo(
        () => connections.filter((c) => (c.type ?? 'redis') === dbType),
        [connections, dbType],
      )
      // activeId 可能为空（首次加载）或不在当前类型里（如刚切了类型）：回退到该类型第一条。
      // 必须先据此算出 effectiveActiveId，再用它取 active——否则 active 会因 activeId 为空
      // 而始终是 undefined，KeyBrowser 拿到的 connection 为 undefined，readOnly 等属性全丢。
      const effectiveActiveId = typedConnections.some((c) => c.id === activeId)
        ? activeId
        : (typedConnections[0]?.id ?? '')
      const active = typedConnections.find((c) => c.id === effectiveActiveId)

      react.useEffect(() => {
        setInfo(undefined)
        if (state.status === 'ready' && effectiveActiveId) void refreshInfo(effectiveActiveId)
      }, [state.status, effectiveActiveId, refreshInfo])

      // 离开当前上下文（换标签页/换连接/开始编辑）就撤掉「待确认删除」，防止误点第二次。
      react.useEffect(() => { setConfirmDeleteId('') }, [tab, effectiveActiveId, editing])

      // 稳定引用：KeyBrowser 的加载回调依赖 notify，避免每次提示都触发重新扫描。
      const notify = react.useCallback((kind, text) => setNotice({ kind, text }), [])

      const setDraft = (key, value) => {
        setNotice(undefined)
        setDrafts((prev) => ({ ...prev, [key]: value }))
      }

      /**
       * 整体提交连接 + 目录：一次 mutate 写入，避免「连接已存、目录没存」的半保存。
       * 密码由服务端按 id 合并，浏览器只送脱敏数据。
       */
      const persistLayout = async (nextList, nextFolders, successText, options = {}) => {
        setSaving(true)
        setNotice(undefined)
        const response = await callBridge('/save-connections', {
          connections: nextList,
          folders: nextFolders,
          expectedRevision: state.revision,
        })
        setSaving(false)
        if (!response.ok) {
          notify('error', response.message ?? '保存被拒绝')
          if (response.code === 'rejected') await reload()
          return false
        }
        // 目录操作不该丢掉正在编辑的连接草稿。
        if (options.keepEditing !== true) {
          setEditing(undefined)
          setDrafts({})
        }
        if (successText) notify('success', successText)
        await reload()
        return true
      }

      /** 只改连接时沿用当前目录清单。 */
      const persistConnections = (nextList, successText) => persistLayout(nextList, folders, successText)

      const applyDraftToConnection = (base) => {
        const result = { ...base }
        for (const key of ['id', 'name', 'type', 'group', ...CONNECTION_FIELDS.map((f) => f.key), 'tls', 'readOnly', 'blockedCommands', 'allowedCommands']) {
          if (!(key in drafts)) continue
          let value = drafts[key]
          const coerced = coerceConnectionField(key, value, CONNECTION_FIELDS, notify)
          if (!coerced.ok) return undefined
          value = coerced.value
          if (key === 'blockedCommands' || key === 'allowedCommands') value = parseList(value)
          result[key] = value
        }
        if ('password' in drafts && drafts.password !== '') result.password = drafts.password
        delete result.passwordSet
        return result
      }

      const saveConnection = async () => {
        // 新增草稿也是对象（id 为空串），必须按 id 判断，否则会走「更新」分支匹配不到任何连接，
        // 结果是提示保存成功但什么都没写进去。
        const isNew = !editing?.id
        // 新建时必须在客户端生成确定且非空的 id：startNew 给出的 editing.id 是空串，
        // 若用 `editing ?? {id: 默认}` 的写法，空串对象会短路默认值，导致 merged.id 仍为空。
        // 空 id 会让密码按 credentialKeyFor('') 写到 .../conn，而配置侧 nextConnectionId()
        // 自动补成 conn-1，两边键不一致 → 首次保存后测试连接读不到密码。这里显式构造 base。
        // id 必须避开已存在的连接（与服务端 nextConnectionId 同策略），避免同毫秒连建或撞车。
        const newId = (() => {
          const taken = new Set(connections.map((c) => c?.id))
          let n = 1
          while (taken.has(`conn-${n}`)) n++
          return `conn-${n}`
        })()
        const base = isNew
          ? { id: newId, name: '', type: dbType, group: folderScope,
              host: '127.0.0.1', port: 6379, db: 0,
              username: '', tls: false, readOnly: true,
              blockedCommands: DEFAULT_BLOCKED, allowedCommands: [] }
          : editing
        const merged = applyDraftToConnection(base)
        if (!merged) return
        if (!merged.name || !merged.host) { notify('error', '名称与主机不能为空'); return }
        try {
          merged.group = normalizeFolderPath(merged.group ?? '')
        } catch (error) {
          notify('error', error.message ?? String(error)); return
        }
        const nextList = isNew
          ? [...connections, merged]
          : connections.map((c) => (c.id === editing.id ? { ...merged, id: editing.id } : c))
        if (isNew && nextList.some((c, i) => i < nextList.length - 1 && c.id === merged.id)) {
          notify('error', '连接 ID 重复'); return
        }
        const saved = await persistLayout(nextList, folders, isNew ? '连接已添加' : '连接已保存')
        if (saved && isNew) {
          setFolderScope(merged.group ?? '')
          setShowAllConnections(false)
          setActiveId(merged.id)
        }
      }

      const saveSecurity = async () => {
        if (!active) { notify('error', '请先选择连接'); return }
        const nextList = connections.map((c) => {
          if (c.id !== active.id) return c
          const next = { ...c }
          if ('blockedCommands' in drafts) next.blockedCommands = parseList(drafts.blockedCommands)
          if ('allowedCommands' in drafts) next.allowedCommands = parseList(drafts.allowedCommands)
          delete next.passwordSet
          return next
        })
        if (!('blockedCommands' in drafts) && !('allowedCommands' in drafts)) {
          notify('info', '没有需要保存的修改'); return
        }
        await persistConnections(nextList, '安全策略已保存')
      }

      /**
       * 键值浏览「确认开启编辑/删除」时联动把连接切为可写：
       * 一步到位，免得用户还要跑去「连接管理」再改一次只读。
       * 改动会持久化（走 save-connections 合并密码），并刷新连接列表。
       */
      const makeConnectionWritable = react.useCallback(async (id) => {
        const target = connections.find((c) => c.id === id)
        if (!target) return false
        if (target.readOnly === false) return true
        const nextList = connections.map((c) => {
          if (c.id !== id) return c
          const copy = { ...c }
          delete copy.passwordSet
          copy.readOnly = false
          return copy
        })
        const response = await callBridge('/save-connections', {
          connections: nextList,
          expectedRevision: state.revision,
        })
        if (!response.ok) return false
        await reload()
        return true
      }, [connections, state.revision, reload])

      const deleteConnection = async (id) => {
        const nextList = connections.filter((c) => c.id !== id).map((c) => {
          const copy = { ...c }
          delete copy.passwordSet
          return copy
        })
        await persistConnections(nextList, '连接已删除')
        if (editing?.id === id) setEditing(undefined)
      }

      /* ---------------- 目录操作（任意层级） ---------------- */

      const folderTree = react.useMemo(
        () => buildFolderTree(folders, typedConnections.map((c) => c.group ?? '')),
        [folders, typedConnections],
      )

      const startNewFolder = (parent) => {
        setNotice(undefined)
        setNewFolder({ parent: parent ?? folderScope, name: '' })
        setRenamingFolder(undefined)
      }

      /** 新建目录：允许直接输入 a/b 一次建多层，但路径必须合法且不重名。 */
      const createFolder = async () => {
        if (!newFolder) return
        try {
          const name = normalizeFolderPath(newFolder.name)
          if (name === '') { notify('error', '请输入目录名'); return }
          const path = normalizeFolderPath(newFolder.parent ? `${newFolder.parent}/${name}` : name)
          if (folders.includes(path)) { notify('error', `目录「${path}」已存在`); return }
          const nextFolders = expandFolderPaths([...folders, path])
          const ok = await persistLayout(connections, nextFolders, `已创建目录「${path}」`, { keepEditing: true })
          if (ok) {
            setNewFolder(undefined)
            setFolderScope(path)
            setShowAllConnections(false)
            // 确保新建的目录链是展开的。
            setFoldedFolders((prev) => {
              const next = { ...prev }
              for (const item of folderAncestors(path)) delete next[item]
              return next
            })
          }
        } catch (error) {
          notify('error', error instanceof Error ? error.message : String(error))
        }
      }

      /** 重命名目录：整段前缀改写，子目录与连接一起迁移。 */
      const renameFolder = async () => {
        if (!renamingFolder) return
        const from = renamingFolder.path
        try {
          const name = normalizeFolderPath(renamingFolder.name)
          if (name === '' || name.includes('/')) throw new Error('请输入不含 / 的目录名')
          const parent = folderParent(from)
          const to = parent ? `${parent}/${name}` : name
          if (to === from) { setRenamingFolder(undefined); return }
          if (folders.includes(to)) throw new Error(`目录「${to}」已存在`)
          const prefix = `${from}/`
          const nextFolders = expandFolderPaths(folders.map((folder) => {
            if (folder === from) return to
            if (folder.startsWith(prefix)) return `${to}/${folder.slice(prefix.length)}`
            return folder
          }))
          const remap = (group) => {
            if (group === from) return to
            if (group.startsWith(prefix)) return `${to}/${group.slice(prefix.length)}`
            return group
          }
          const nextConns = connections.map((c) => {
            const group = c.group ?? ''
            const nextGroup = remap(group)
            return nextGroup === group ? c : { ...c, group: nextGroup }
          })
          const ok = await persistLayout(nextConns, nextFolders, `目录已重命名为「${to}」`, { keepEditing: true })
          if (ok) {
            setRenamingFolder(undefined)
            if (folderScope === from) setFolderScope(to)
            else if (folderScope.startsWith(prefix)) setFolderScope(`${to}/${folderScope.slice(prefix.length)}`)
            if (editing && remap(editing.group ?? '') !== (editing.group ?? '')) {
              setEditing((prev) => (prev ? { ...prev, group: remap(prev.group ?? '') } : prev))
            }
          }
        } catch (error) {
          notify('error', error instanceof Error ? error.message : String(error))
        }
      }

      /**
       * 删除目录：子目录一并删除，里面的连接上移到父目录（不删数据）。
       * 这是最保守的语义——目录只是分组，误删目录不该连带丢连接配置。
       */
      const deleteFolder = async (path) => {
        const prefix = `${path}/`
        const parent = folderParent(path)
        const nextFolders = folders.filter((folder) => folder !== path && !folder.startsWith(prefix))
        let moved = 0
        const nextConns = connections.map((c) => {
          const group = c.group ?? ''
          if (group === path || group.startsWith(prefix)) {
            moved += 1
            return { ...c, group: parent }
          }
          return c
        })
        const text = moved > 0
          ? `已删除目录「${path}」，${moved} 个连接移到「${parent || '根目录'}」`
          : `已删除目录「${path}」`
        const ok = await persistLayout(nextConns, nextFolders, text, { keepEditing: true })
        if (ok) {
          setDeletingFolder('')
          if (folderScope === path || folderScope.startsWith(prefix)) setFolderScope(parent)
          if (editing && ((editing.group ?? '') === path || (editing.group ?? '').startsWith(prefix))) {
            setEditing((prev) => (prev ? { ...prev, group: parent } : prev))
          }
        }
      }

      /** 当前目录下直接包含的连接（「显示全部」时不过滤）。 */
      const visibleConnections = showAllConnections
        ? typedConnections
        : typedConnections.filter((c) => (c.group ?? '') === folderScope)
      const currentFolderNode = showAllConnections ? undefined : findFolderNode(folderTree, folderScope)
      const subFolders = currentFolderNode?.children ?? []

      const toggleEnabled = async (next) => {
        setNotice(undefined)
        const response = await callBridge('/mutate', {
          ops: [{ op: 'set', path: ['enabled'], value: next }],
          expectedRevision: state.revision,
        })
        if (response.ok) await reload()
        else notify('error', response.message ?? '保存被拒绝')
      }

      /** 保存「按字面量转义的符号串」：留空表示不转义任何符号。 */
      const saveEscapeChars = async (next) => {
        const response = await callBridge('/mutate', {
          ops: [{ op: 'set', path: ['patternEscapeChars'], value: next }],
          expectedRevision: state.revision,
        })
        if (response.ok) {
          await reload()
          notify('success', '转义符号已保存')
          return true
        }
        notify('error', response.message ?? '保存被拒绝')
        return false
      }

      const probe = async (id) => {
        setProbingId(id)
        setNotice(undefined)
        const response = await callBridge('/probe', { connectionId: id })
        setProbingId('')
        if (!response.ok) { notify('error', response.message ?? '测试失败'); return }
        const v = response.value ?? {}
        notify(
          v.reachable ? 'success' : 'error',
          v.reachable
            ? `连接成功 · 版本 ${v.version || '?'} · ${v.latencyMs ?? '-'}ms`
            : (v.message ?? '连接失败'),
        )
        if (v.reachable) void refreshInfo(id)
      }

      const syntax = checkSyntax(command, catalog)
      const suggestions = showSuggest ? suggestCommands(command, catalog) : []
      const blockedKey = (() => {
        const tokens = command.trim().toUpperCase().split(/\s+/).filter(Boolean)
        if (tokens.length === 0) return ''
        return catalog.find((c) => c.name === tokens[0])?.group === 'danger' ? tokens[0] : ''
      })()

      /** 写回 localStorage；配额不足时裁剪最旧的一半重试，返回真正落盘的数组。 */
      const persistHistory = react.useCallback((next) => {
        const storage = window?.localStorage
        if (writeHistoryStorage(storage, HISTORY_STORAGE_KEY, next)) return next
        const trimmed = next.slice(0, Math.max(1, Math.floor(next.length / 2)))
        if (trimmed.length < next.length && writeHistoryStorage(storage, HISTORY_STORAGE_KEY, trimmed)) {
          notify('warn', `本地存储空间不足，历史已裁剪至 ${trimmed.length} 条`)
          return trimmed
        }
        notify('error', '本地存储空间不足，历史未能保存')
        return next
      }, [notify])

      const saveHistoryConfig = () => {
        const next = normalizeHistoryConfig(historyDraft)
        if (!writeHistoryStorage(window?.localStorage, HISTORY_CONFIG_KEY, next)) {
          notify('error', '本地存储不可用，历史设置未保存')
          return
        }
        setHistoryConfig(next)
        setHistoryDraft(next)
        // 调小上限导致超限时也不立即删：与主流程一致，交由提示 + 下次执行时裁剪。
        notify('success', `历史设置已保存：保留 ${next.limit} 条`)
      }

      const saveScanInterval = (value) => {
        const { value: next, invalid } = scanIntervalOutcome(value)
        if (!writeHistoryStorage(window?.localStorage, SCAN_INTERVAL_STORAGE_KEY, next)) {
          notify('error', '本地存储不可用，扫描间隔未保存')
          return undefined
        }
        setScanIntervalConfig(next)
        if (invalid) {
          // 非法输入（负数/0/超范围/非数字）：明确告知已纠正，并把输入框同步为实际值。
          notify('warn', `输入值「${String(value ?? '').trim()}」非法，已设为默认值 ${next} 毫秒/批`)
        } else {
          notify('success', `扫描间隔已保存：${next} 毫秒/批`)
        }
        return next
      }

      const deleteHistoryCommand = (command) => {
        setHistory(persistHistory(removeHistoryEntry(history, { command })))
        if (expandedCommand === command) { setExpandedCommand(''); setExpandedRun(-1) }
        setHistoryIndex(-1)
      }

      const deleteHistoryRun = (command, at) => {
        setHistory(persistHistory(removeHistoryEntry(history, { command, at })))
        setExpandedRun(-1)
        setHistoryIndex(-1)
      }

      const clearAllHistory = () => {
        if (!confirmClearHistory) { setConfirmClearHistory(true); return }
        setHistory(persistHistory([]))
        setExpandedCommand('')
        setExpandedRun(-1)
        setHistoryIndex(-1)
        setConfirmClearHistory(false)
        notify('success', '历史已清空')
      }

      const runCommand = async () => {
        const text = command.trim()
        if (!text) { notify('error', '请输入命令'); return }
        if (!effectiveActiveId) { notify('error', '请先选择连接'); return }
        // 语法闸门：拼错命令或参数个数不对时，绝不发到服务端（防手误）。
        const verdict = checkSyntax(text, catalog)
        if (catalog.length > 0 && !verdict.ok) {
          notify('error', verdict.reason || '命令语法不正确')
          return
        }
        setRunning(true)
        setNotice(undefined)
        setResult(undefined)
        setShowSuggest(false)
        const started = Date.now()
        const response = await callBridge('/execute', { connectionId: effectiveActiveId, command: text })
        const elapsedMs = Date.now() - started
        setRunning(false)
        setElapsed(elapsedMs)
        // 成功与失败都记入历史；结果按当前配置截断后保存，便于逐次回看。
        const resultText = response.ok
          ? formatValue(response.value, 'raw')
          : (response.message ?? '执行失败')
        let next = buildCommandHistory(history, {
          command: text,
          at: new Date().toISOString(),
          ok: response.ok,
          elapsedMs,
          result: resultText,
        }, historyConfig)
        // 超限规则：若上一轮遗留的超限用户未自行清理，则先把新命令加入，
        // 再从列表末尾（最早执行）删除，直到回到上限条数——新命令一定保留。
        if (history.length > historyConfig.limit) {
          const trimmed = trimHistoryToLimit(next, historyConfig)
          next = trimmed.history
          if (trimmed.removed.length > 0) {
            notify('info', `历史超出上限，已自动删除最早的命令：${trimmed.removed.join('、')}`)
          }
        }
        setHistory(persistHistory(next))
        setHistoryIndex(-1)
        if (!response.ok) {
          setResult({ error: response.message ?? '执行失败' })
          notify('error', response.message ?? '执行失败')
          return
        }
        setResult({ value: response.value })
      }

      const copyCommandResult = async () => {
        if (result === undefined) { notify('info', '暂无结果可复制'); return }
        const text = result.error ? `错误：${result.error}` : formatValue(result.value, resultMode)
        const ok = await copyTextToClipboard(text)
        notify(ok ? 'success' : 'error', ok ? '结果已复制' : '复制失败，请手动选择文本')
      }

      const pickHistory = (delta) => {
        if (history.length === 0) return
        const next = Math.min(history.length - 1, Math.max(0, historyIndex + delta))
        setHistoryIndex(next)
        setCommand(history[next]?.command ?? '')
        setShowSuggest(false)
      }

      const applySuggestion = (item) => {
        setCommand(`${item.name} `)
        setShowSuggest(false)
        setSuggestIndex(-1)
      }

      const onCommandKeyDown = (e) => {
        if (e.key === 'ArrowDown' && suggestions.length > 0) {
          e.preventDefault()
          setShowSuggest(true)
          setSuggestIndex((prev) => (prev + 1) % suggestions.length)
          return
        }
        if (e.key === 'ArrowUp' && suggestions.length > 0) {
          e.preventDefault()
          setShowSuggest(true)
          setSuggestIndex((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1))
          return
        }
        // Enter 的三种语义：
        // 1) 候选列表有高亮项（↑/↓ 选过）→ 回车确认该候选；
        // 2) 输入还只是命令前缀（不是完整命令）且候选可见 → 回车补全第一条，
        //    避免输入半截命令后回车变成死胡同；
        // 3) 其它情况（输入已是完整合法命令 / 没有候选）→ 回车换行。
        // 执行命令始终走「执行」按钮，避免误执行。
        // Shift+Enter 永远只换行，用来在命令里另起一行。
        if (e.key === 'Enter') {
          if (e.shiftKey) { setShowSuggest(false); return }
          const picked = suggestIndex >= 0
            ? suggestions[suggestIndex]
            : (isExactCommand(command, catalog) ? undefined : suggestions[0])
          if (showSuggest && picked) {
            e.preventDefault()
            applySuggestion(picked)
            return
          }
          setShowSuggest(false)
          return
        }
        if (e.key === 'Escape') { setShowSuggest(false); setSuggestIndex(-1); return }
        if (e.key === 'Tab' && suggestions.length > 0) {
          e.preventDefault()
          applySuggestion(suggestions[Math.max(0, suggestIndex)] ?? suggestions[0])
        }
      }

      const startNew = (group) => {
        setEditing({ id: '', name: '', type: dbType, group: group ?? folderScope,
          host: '127.0.0.1', port: 6379, username: '', db: 0,
          tls: false, readOnly: true, blockedCommands: DEFAULT_BLOCKED, allowedCommands: [] })
        setDrafts({})
        setNotice(undefined)
      }

      const startEdit = (conn) => {
        setEditing({ ...conn })
        setDrafts({})
        setNotice(undefined)
      }

      // 所有 Hook 已声明完毕，下面才允许提前 return。
      if (state.status === 'loading') {
        return h('div', { style: style.section }, '正在读取 Redis 连接…')
      }
      if (state.status === 'unavailable') {
        return h(
          'div',
          { style: style.section },
          h('p', { style: { margin: '0 0 8px', fontWeight: 600 } }, '暂时无法读取连接配置'),
          h('p', { style: style.hint }, state.message ?? '未知原因'),
        )
      }

      const noticeColor = notice?.kind === 'error' ? '#f66' : notice?.kind === 'warn' ? '#d99b00' : notice?.kind === 'success' ? '#5c5' : undefined
      // 密码是否已配置：服务端已把凭据库里的状态折算成 passwordSet，
      // 密码本身不再经过 settings 描述符。
      const secretFor = (id) => (state.connections ?? []).some((c) => c?.id === id && c.passwordSet === true)

      const tabButton = (key, label) => h(
        'button',
        {
          type: 'button',
          key,
          style: {
            ...style.tab,
            fontWeight: tab === key ? 700 : 400,
            border: tab === key ? `1px solid ${theme.primary}` : style.button.border,
            background: tab === key ? theme.primary : 'transparent',
            color: tab === key ? theme.primaryText : theme.text,
          },
          onClick: () => setTab(key),
        },
        label,
      )

      /** 小号按钮：目录树工具条/行内操作用，不抢主按钮的视觉权重。 */
      const miniButton = { ...style.button, minHeight: 24, padding: '2px 8px', fontSize: 11 }
      const folderRowStyle = {
        display: 'flex', alignItems: 'center', gap: 4, padding: '4px 4px',
        borderRadius: theme.radius, cursor: 'pointer', fontSize: 12,
      }
      const iconButton = {
        border: 'none', background: 'transparent', color: 'inherit', opacity: 0.55,
        cursor: 'pointer', padding: '0 3px', fontSize: 12, lineHeight: 1.2,
      }

      /** 目录下直接包含的连接（当前类型），用于左侧目录树展开后直挂连接。 */
      const connectionsInFolder = (groupPath) =>
        typedConnections.filter((c) => (c.group ?? '') === groupPath)

      const rootConnections = connectionsInFolder('')
      const rootOpen = foldedFolders[''] !== true

      /**
       * 左侧目录树里的一条连接：缩进比所属目录再深一级，点击即选中。
       * 与右侧卡片行共用同一份选中/编辑/测试/删除交互。
       */
      const renderFolderConnection = (conn, depth) => {
        const selected = conn.id === effectiveActiveId
        return h('div', {
          key: conn.id,
          style: {
            ...folderRowStyle,
            paddingLeft: 4 + depth * 12 + 12,
            background: selected ? theme.hover : 'transparent',
            cursor: 'pointer',
            fontSize: 11,
          },
          title: `${connectionLabel(conn)} · ${conn.host}:${conn.port} DB${conn.db}`,
          onClick: () => {
            setActiveId(conn.id)
            // 右侧按所在目录过滤：切到该连接所属目录，右侧才会渲染它的卡片详情。
            setFolderScope(conn.group ?? '')
            setShowAllConnections(false)
            setNotice(undefined)
          },
        },
          h(TreeChevron, { expandable: false }),
          h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, conn.name),
          h('span', { style: { fontSize: 10, opacity: 0.5, flexShrink: 0 } }, conn.readOnly ? '只读' : '可写'),
        )
      }

      /**
       * 目录行：缩进用 depth 计算，展开状态按 path 记忆。
       * 行内动作（新建连接 / 新建子目录 / 重命名 / 删除）都 stopPropagation，避免顺带切换选中目录。
       */
      const renderFolderNode = (node) => {
        const open = foldedFolders[node.path] !== true
        const selected = !showAllConnections && folderScope === node.path
        const renamingThis = renamingFolder?.path === node.path
        const directConns = connectionsInFolder(node.path)
        // 直挂连接也算可展开内容：以前只有子目录才有箭头，只剩连接的目录无法折叠。
        const expandable = node.children.length > 0 || directConns.length > 0
        return h('div', { key: node.path },
          h('div', {
            'aria-expanded': expandable ? open : undefined,
            style: {
              ...folderRowStyle,
              paddingLeft: 4 + node.depth * 12,
              background: selected ? theme.hover : 'transparent',
            },
            title: node.path,
            onClick: () => {
              setFolderScope(node.path); setShowAllConnections(false); setNotice(undefined)
              // 像 DBeaver 一样：点目录行本身就是展开；收起仍走箭头，避免误折叠。
              if (expandable && !open) setFoldedFolders((prev) => ({ ...prev, [node.path]: false }))
            },
          },
            h('span', {
              style: { display: 'inline-flex', flexShrink: 0, cursor: expandable ? 'pointer' : 'default' },
              onClick: (e) => {
                if (!expandable) return
                e.stopPropagation()
                setFoldedFolders((prev) => ({ ...prev, [node.path]: open }))
              },
            }, h(TreeChevron, { open, expandable })),
            renamingThis
              ? h('span', { style: { flex: 1, display: 'flex', gap: 3 }, onClick: (e) => e.stopPropagation() },
                  h('input', {
                    style: { ...style.input, minHeight: 24, padding: '2px 6px', fontSize: 12 },
                    value: renamingFolder.name, autoFocus: true,
                    onChange: (e) => setRenamingFolder({ ...renamingFolder, name: e.target.value }),
                    onKeyDown: (e) => {
                      if (e.key === 'Enter') { e.preventDefault(); void renameFolder() }
                      if (e.key === 'Escape') setRenamingFolder(undefined)
                    },
                  }),
                  h('button', { type: 'button', style: miniButton, onClick: () => void renameFolder() }, '存'),
                  h('button', { type: 'button', style: miniButton, onClick: () => setRenamingFolder(undefined) }, '×'),
                )
              : h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, node.name),
            !renamingThis && node.total > 0
              ? h('span', { style: { fontSize: 10, opacity: 0.5, flexShrink: 0 } }, String(node.total))
              : null,
            h('span', { style: { display: 'flex', flexShrink: 0 }, onClick: (e) => e.stopPropagation() },
              h('button', { type: 'button', style: iconButton, title: '在此新建连接',
                disabled: !state.writable, onClick: () => startNew(node.path) }, '🔗'),
              h('button', { type: 'button', style: iconButton, title: '新建子目录',
                onClick: () => startNewFolder(node.path) }, '＋'),
              h('button', { type: 'button', style: iconButton, title: '重命名',
                onClick: () => setRenamingFolder({ path: node.path, name: node.name }) }, '✎'),
              h('button', { type: 'button', style: { ...iconButton, color: '#e07a7a' }, title: '删除目录',
                onClick: () => setDeletingFolder(node.path) }, '✕'),
            ),
          ),
          open && directConns.length > 0
            ? h('div', null, directConns.map((conn) => renderFolderConnection(conn, node.depth + 1)))
            : null,
          open && node.children.length > 0 ? h('div', null, node.children.map(renderFolderNode)) : null,
        )
      }

      /** 服务器信息卡片：关键指标优先展示连接数相关。 */
      const infoCard = () => {
        if (infoLoading && info === undefined) {
          return h('div', { style: { ...style.card, cursor: 'default' } }, '正在读取服务器信息…')
        }
        if (!info || info.error) {
          return h('div', { style: { ...style.card, cursor: 'default' } },
            h('span', { style: { fontSize: 12, opacity: 0.7 } }, info?.error ?? '暂无服务器信息'),
            h('button', { type: 'button', style: { ...style.button, marginLeft: 10 },
              onClick: () => void refreshInfo(effectiveActiveId) }, '刷新'),
          )
        }
        const items = [
          ['当前连接数', info.connectedClients],
          ['最大连接数', info.maxClients],
          ['数据库键数', info.dbSize],
          ['命中率', info.hitRatePercent !== undefined ? `${info.hitRatePercent}%` : undefined],
          ['已用内存', info.usedMemory ?? humanBytes(info.usedMemoryBytes)],
          ['最大内存', info.maxMemory === '0B' ? '不限' : info.maxMemory],
          ['版本', info.version],
          ['运行天数', info.uptimeDays],
          ['累计连接', info.totalConnectionsReceived],
          ['角色', info.role],
        ]
        return h('div', { style: { ...style.card, cursor: 'default', marginBottom: 14 } },
          h('div', { style: { display: 'flex', alignItems: 'center', marginBottom: 10 } },
            h('strong', { style: { fontSize: 13 } }, '服务器信息'),
            h('span', { style: { fontSize: 12, opacity: 0.6, marginLeft: 8 } },
              info.collectedAt ? `更新于 ${new Date(info.collectedAt).toLocaleTimeString()}` : ''),
            h('button', { type: 'button', style: { ...style.button, marginLeft: 'auto', minHeight: 24 },
              disabled: infoLoading, onClick: () => void refreshInfo(effectiveActiveId) },
              infoLoading ? '刷新中…' : '刷新'),
          ),
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0,1fr))', gap: '8px 16px' } },
            items.map(([label, value]) => h('div', { key: label, style: { display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12 } },
              h('span', { style: { opacity: 0.65 } }, label),
              h('span', { style: { fontWeight: 600, fontFamily: 'monospace' } }, value === undefined ? '-' : String(value)),
            )),
          ),
        )
      }

      return h(
        'div',
        { style: { ...style.section, padding: '16px 18px 24px' } },
        // 数据库类型选择：决定下方显示哪些 tab 与连接；当前默认 Redis。
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 12 } },
          h('label', { style: { ...style.label, marginBottom: 0, flexShrink: 0 } }, '数据库类型'),
          h('select', {
            style: { ...style.input, width: 'auto', flex: '0 0 160px' },
            value: dbType,
            onChange: (e) => {
              setDbType(e.target.value)
              // 切类型后 tab 不一定还有意义，回到浏览页让内容重新按类型渲染。
              setTab('browser')
              setNotice(undefined)
            },
          }, DB_TYPE_OPTIONS.map((t) => h('option', { key: t.value, value: t.value }, t.label))),
          h('span', { style: { fontSize: 12, opacity: 0.65 } },
            `${typedConnections.length} 个连接`),
        ),
        h('div', { style: { display: 'flex', gap: 8, marginBottom: 14, flexWrap: 'wrap' } },
          tabButton('browser', '键值浏览'),
          tabButton('workbench', '命令工作台'),
          tabButton('connections', '连接管理'),
          tabButton('security', '安全策略'),
        ),
        notice ? h('div', { style: { fontSize: 12, color: noticeColor, marginBottom: 10 } }, notice.text) : null,

        // tab 切换用 CSS 隐藏而不是条件卸载：去「连接管理」改连接只读再回来时，
        // 写开关状态得以保留，不必重新确认一次。
        h('div', { style: tab === 'browser' ? undefined : { display: 'none' } },
          h(KeyBrowser, {
            key: `browser-${dbType}-${effectiveActiveId}`,
            connectionId: effectiveActiveId,
            connection: active,
            connections: typedConnections,
            folders,
            onSelectConnection: setActiveId,
            notify,
            makeWritable: makeConnectionWritable,
            escapeChars: state.escapeChars ?? DEFAULT_ESCAPE_CHARS,
            onSaveEscapeChars: saveEscapeChars,
            scanInterval: scanIntervalConfig,
            onSaveScanInterval: saveScanInterval,
          })),
        tab === 'workbench'
          ? h('div', null,
              h('div', { style: { ...style.row, display: 'flex', gap: 8, alignItems: 'center' } },
                h('label', { style: { ...style.label, marginBottom: 0, flexShrink: 0 } }, '连接'),
                h(ConnectionPicker, {
                  connections: typedConnections,
                  folders,
                  value: effectiveActiveId,
                  disabled: typedConnections.length === 0,
                  onChange: (id) => { setActiveId(id); setResult(undefined) },
                }),
                h('button', { type: 'button', style: style.button, disabled: !effectiveActiveId || probingId === effectiveActiveId,
                  onClick: () => void probe(effectiveActiveId) }, probingId === effectiveActiveId ? '测试中…' : '测试连接'),
              ),
              infoCard(),
              h('div', { style: { ...style.row, display: 'flex', gap: 8, alignItems: 'flex-end', position: 'relative' } },
                h('div', { style: { flex: 1, position: 'relative' } },
                  h('label', { style: style.label }, '命令'),
                  h('textarea', {
                    ref: commandRef,
                    rows: 1,
                    style: {
                      ...style.mono,
                      minHeight: COMMAND_INPUT_MIN_HEIGHT,
                      maxHeight: COMMAND_INPUT_MAX_HEIGHT,
                      lineHeight: 1.6,
                      resize: 'none',
                      overflowY: 'auto',
                      borderColor: command.trim() && catalog.length > 0 && !syntax.ok ? '#e66' : undefined,
                    },
                    placeholder: '输入命令，如 GET mykey / HGETALL user:1，可换行；Tab 补全联想，点「执行」运行',
                    value: command,
                    onChange: (e) => { setCommand(e.target.value); setShowSuggest(true); setSuggestIndex(-1) },
                    onFocus: () => setShowSuggest(true),
                    onKeyDown: onCommandKeyDown,
                    onBlur: () => setShowSuggest(false),
                  }),
                  suggestions.length > 0
                    ? h('div', {
                        style: {
                          position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 20,
                          marginTop: 4, borderRadius: 6, overflow: 'hidden',
                          border: `1px solid ${theme.border}`,
                          background: theme.panel,
                          boxShadow: '0 8px 24px rgba(0,0,0,0.18)',
                        },
                      }, suggestions.map((item, idx) => h('button', {
                        type: 'button', key: item.name,
                        style: {
                          display: 'flex', justifyContent: 'space-between', gap: 12, width: '100%',
                          padding: '6px 10px', border: 'none',
                          background: idx === suggestIndex ? theme.hover : 'transparent',
                          color: 'inherit', fontSize: 12, cursor: 'pointer', textAlign: 'left', fontFamily: 'monospace',
                        },
                        // mousedown 只阻止输入框失焦；填充统一走 click，
                        // 避免宿主 webview 下 mousedown 阶段立即重渲染导致只有个别行生效。
                        onMouseDown: (e) => e.preventDefault(),
                        onClick: () => applySuggestion(item),
                      },
                        h('span', null, item.name),
                        h('span', { style: { opacity: 0.6, fontFamily: 'inherit' } }, item.hint),
                      )))
                    : null,
                ),
                h('button', { type: 'button', style: style.button, disabled: historyIndex <= 0,
                  onClick: () => pickHistory(1) }, '↑'),
                h('button', { type: 'button', style: style.button, disabled: historyIndex < 0 || historyIndex >= history.length - 1,
                  onClick: () => pickHistory(-1) }, '↓'),
                h('button', {
                  type: 'button',
                  style: { ...style.primary, opacity: (running || (catalog.length > 0 && !syntax.ok)) ? 0.5 : 1 },
                  disabled: running || !effectiveActiveId || (catalog.length > 0 && !syntax.ok),
                  onClick: () => void runCommand(),
                }, running ? '执行中…' : '执行'),
              ),
              command.trim() && catalog.length > 0 && !syntax.ok
                ? h('p', { style: { ...style.hint, color: '#f66', marginTop: 6 } }, `语法检查：${syntax.reason || '无法识别的命令'}`)
                : blockedKey
                  ? h('p', { style: { ...style.hint, color: '#eaa', marginTop: 6 } }, `⚠ ${blockedKey} 属于高危命令，服务端默认拒绝执行`)
                  : h('p', { style: style.hint },
                      '命令经过语法检查 → 白名单 → 黑名单 → 只读四道闸；语法错误或禁止的命令不会发送到 Redis。'),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, margin: '12px 0 6px' } },
                h('span', { style: { fontSize: 12, opacity: 0.7 } }, '结果格式'),
                ['raw', 'json', 'table', 'hex'].map((mode) => h('button', {
                  type: 'button', key: mode,
                  style: { ...style.button, fontWeight: resultMode === mode ? 700 : 400,
                    border: resultMode === mode ? `1px solid ${theme.primary}` : style.button.border },
                  onClick: () => setResultMode(mode),
                }, { raw: '原始', json: 'JSON', table: '表格', hex: '十六进制' }[mode])),
                h('button', {
                  type: 'button', style: { ...style.button, marginLeft: 6 },
                  disabled: result === undefined,
                  title: '复制当前显示的结果文本',
                  onClick: () => void copyCommandResult(),
                }, '复制结果'),
                elapsed !== undefined ? h('span', { style: { fontSize: 12, opacity: 0.65, marginLeft: 'auto' } }, `耗时 ${elapsed}ms`) : null,
              ),
              h('pre', { style: style.output },
                result === undefined
                  ? '执行命令后，结果会显示在这里。'
                  : (result.error ? `错误：${result.error}` : formatValue(result.value, resultMode))),
              h('div', { style: { marginTop: 12, borderTop: `1px solid ${theme.border}`, paddingTop: 10 } },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
                  h('label', { style: { ...style.label, marginBottom: 0 } }, '历史命令'),
                  h('span', { style: { fontSize: 12, opacity: 0.65 } }, `共 ${history.length} 条`),
                  h('button', {
                    type: 'button',
                    style: { ...style.button, marginLeft: 'auto', color: confirmClearHistory ? '#e66' : undefined },
                    onClick: clearAllHistory,
                  }, confirmClearHistory ? '确认清空' : '清空'),
                ),
                // 超限提示：暂不删除，交由用户自行选择；继续执行下一条命令时才自动删最早的。
                history.length > historyConfig.limit
                  ? h('div', {
                    style: {
                      marginTop: 8, padding: '8px 10px', fontSize: 12, borderRadius: theme.radius,
                      border: '1px solid var(--dsw-alias-state-warning-primary, #d99b00)',
                      color: 'var(--dsw-alias-state-warning-primary, #d99b00)',
                    },
                  },
                    `历史命令 ${history.length} 条，超过保留上限 ${historyConfig.limit} 条。请点某行的「删除」自行清理；否则下次执行命令时，将自动删除最早执行的命令。`)
                  : null,
                h('div', {
                  style: {
                    marginTop: 10, padding: '10px 12px', border: `1px solid ${theme.border}`,
                    borderRadius: theme.radius, background: theme.card ?? 'transparent',
                  },
                },
                  h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' } },
                    h('strong', { style: { fontSize: 13, color: theme.text } }, '历史设置'),
                    h('span', { style: { fontSize: 12, opacity: 0.6 } }, '保存在本浏览器，不写入宿主配置'),
                  ),
                  h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 16, marginTop: 10 } },
                    h('div', { style: { flex: '1 1 240px', minWidth: 220 } },
                      h('label', { style: { ...style.label, marginBottom: 4 } }, '保留命令数'),
                      h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                        h('input', {
                          type: 'number', min: HISTORY_LIMIT_RANGE.min, max: HISTORY_LIMIT_RANGE.max,
                          value: historyDraft.limit,
                          title: '最多保留多少条不同命令；同一命令重复执行只占一行，超出后丢弃最旧的命令',
                          style: { ...style.input, width: 72, padding: '4px 6px' },
                          onChange: (e) => setHistoryDraft((prev) => ({ ...prev, limit: e.target.value })),
                        }),
                        h('span', { style: { fontSize: 12, opacity: 0.7 } }, '条'),
                      ),
                      h('p', { style: { ...style.hint, marginTop: 4, marginBottom: 0 } },
                        `按命令聚合，最多保留 ${historyDraft.limit || 20} 条；超出后丢弃最旧的命令。`),
                    ),
                    h('div', { style: { flex: '1 1 300px', minWidth: 260 } },
                      h('label', { style: { ...style.label, marginBottom: 4 } }, '执行结果上限'),
                      h('label', {
                        title: '关闭后每条结果完整保存，可能占用更多浏览器存储空间',
                        style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' },
                      },
                        h('input', {
                          type: 'checkbox', checked: historyDraft.truncate,
                          style: { width: 14, height: 14, margin: 0, accentColor: theme.primary },
                          onChange: (e) => setHistoryDraft((prev) => ({ ...prev, truncate: e.target.checked })),
                        }), '超过上限时截断'),
                      h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 4 } },
                        h('input', {
                          type: 'number', min: RESULT_LIMIT_RANGE.min, max: RESULT_LIMIT_RANGE.max, step: 512,
                          value: historyDraft.resultLimit, disabled: !historyDraft.truncate,
                          title: '单次执行的结果上限，不是所有历史共用的总上限',
                          style: { ...style.input, width: 96, padding: '4px 6px', opacity: historyDraft.truncate ? 1 : 0.5 },
                          onChange: (e) => setHistoryDraft((prev) => ({ ...prev, resultLimit: e.target.value })),
                        }),
                        h('span', { style: { fontSize: 12, opacity: 0.7 } }, '字节 / 次'),
                      ),
                      h('p', { style: { ...style.hint, marginTop: 4, marginBottom: 0 } },
                        historyDraft.truncate
                          ? `每次执行的结果单独计算上限（当前 ${historyDraft.resultLimit || 8192} 字节 ≈ ${Math.round((Number(historyDraft.resultLimit) || 8192) / 1024)} KB），超出截断并标注；不是所有历史共用的总量。`
                          : '已关闭截断：每次执行的结果完整保存，占用更多本地空间。'),
                    ),
                  ),
                  h('div', { style: { display: 'flex', justifyContent: 'flex-end', marginTop: 10 } },
                    h('button', { type: 'button', style: style.button, onClick: saveHistoryConfig }, '保存设置'),
                  ),
                ),
                history.length === 0
                  ? h('p', { style: style.hint }, '暂无历史。执行命令后按命令聚合成一行，记录次数、每次时间与结果。')
                  : h('div', { style: { marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4 } },
                      history.map((item) => {
                        const expanded = expandedCommand === item.command
                        const runs = Array.isArray(item.runs) ? item.runs : []
                        return h('div', {
                          key: item.command,
                          style: { border: `1px solid ${theme.border}`, borderRadius: theme.radius, padding: '6px 8px' },
                        },
                          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                            h('button', {
                              type: 'button', title: item.command,
                              style: { ...style.button, fontFamily: 'monospace', maxWidth: '50%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                              onClick: () => { setCommand(item.command); setShowSuggest(false) },
                            }, item.command),
                            h('span', { style: { fontSize: 12, fontWeight: 600, color: theme.primary } }, `×${item.count ?? runs.length}`),
                            h('span', { style: { fontSize: 12, opacity: 0.6 } }, `最近 ${formatHistoryTime(item.lastAt)}`),
                            h('button', {
                              type: 'button', style: style.button,
                              onClick: () => { setExpandedCommand(expanded ? '' : item.command); setExpandedRun(-1) },
                            }, expanded ? '收起' : `展开(${runs.length})`),
                            h('button', {
                              type: 'button', style: { ...style.button, marginLeft: 'auto', color: '#e66' },
                              onClick: () => deleteHistoryCommand(item.command),
                            }, '删除'),
                          ),
                          expanded
                            ? h('div', { style: { marginTop: 6, borderTop: `1px solid ${theme.border}`, paddingTop: 6, display: 'flex', flexDirection: 'column', gap: 6 } },
                                runs.map((run, i) => h('div', { key: `${run.at}-${i}`, style: { fontSize: 12 } },
                                  h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                                    h('span', null, formatHistoryTime(run.at)),
                                    h('span', { style: { color: run.ok ? '#5a5' : '#e66' } }, run.ok ? '成功' : '失败'),
                                    run.elapsedMs !== undefined ? h('span', { style: { opacity: 0.65 } }, `${run.elapsedMs}ms`) : null,
                                    run.truncated ? h('span', { style: { opacity: 0.65 } }, '已截断') : null,
                                    h('button', {
                                      type: 'button', style: style.button,
                                      onClick: () => setExpandedRun(expandedRun === i ? -1 : i),
                                    }, expandedRun === i ? '隐藏结果' : '查看结果'),
                                    h('button', {
                                      type: 'button', style: { ...style.button, color: '#e66' },
                                      onClick: () => deleteHistoryRun(item.command, run.at),
                                    }, '删除'),
                                  ),
                                  expandedRun === i
                                    ? h('pre', { style: { ...style.output, maxHeight: 220, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all', marginTop: 4 } },
                                        run.result || '(空结果)')
                                    : null,
                                )),
                              )
                            : null,
                        )
                      }),
                    ),
              ),
            )

          : tab === 'connections'
            ? h('div', null,
                h('div', { style: { ...style.row, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
                  h('label', {
                    style: {
                      display: 'inline-flex', alignItems: 'center', gap: 8,
                      fontSize: 13, fontWeight: 600, color: theme.text,
                      cursor: state.writable ? 'pointer' : 'not-allowed',
                    },
                  },
                    h('input', {
                      type: 'checkbox', checked: state.enabled, disabled: !state.writable,
                      style: { width: 16, height: 16, margin: 0, cursor: 'inherit', accentColor: theme.primary },
                      onChange: (e) => void toggleEnabled(e.target.checked),
                    }),
                    '启用 Redis 能力',
                  ),
                  h('span', {
                    style: {
                      fontSize: 12, fontWeight: 600, padding: '2px 8px', borderRadius: 999,
                      border: `1px solid ${theme.border}`,
                      color: state.enabled ? theme.primary : theme.textSecondary,
                      background: state.enabled ? theme.card : 'transparent',
                    },
                  }, state.enabled ? '已启用' : '已关闭'),
                ),
                h('p', { style: style.hint },
                  state.enabled ? '已启用：可以建立连接并浏览数据。' : '当前已关闭，不会建立任何连接；勾选上方开关即可启用。'),
                h('div', { style: { display: 'flex', gap: 14, alignItems: 'flex-start' } },
                  /* 左：目录树（任意层级） */
                  h('div', { style: { flex: '0 0 240px', maxWidth: 240, borderRight: `1px solid ${theme.border}`, paddingRight: 10 } },
                    h('div', { style: { display: 'flex', alignItems: 'center', marginBottom: 6 } },
                      h('strong', { style: { fontSize: 12 } }, '目录'),
                      h('button', { type: 'button', style: { ...miniButton, marginLeft: 'auto' },
                        disabled: !state.writable, onClick: () => startNewFolder(folderScope) }, '＋ 新建'),
                    ),
                    h('div', {
                      'aria-expanded': rootConnections.length > 0 ? rootOpen : undefined,
                      style: { ...folderRowStyle, paddingLeft: 4,
                        background: !showAllConnections && folderScope === '' ? theme.hover : 'transparent' },
                      onClick: () => {
                        setFolderScope(''); setShowAllConnections(false)
                        if (!rootOpen) setFoldedFolders((prev) => ({ ...prev, '': false }))
                      },
                    },
                      h('span', {
                        style: { display: 'inline-flex', flexShrink: 0, cursor: rootConnections.length ? 'pointer' : 'default' },
                        onClick: (e) => {
                          if (!rootConnections.length) return
                          e.stopPropagation()
                          setFoldedFolders((prev) => ({ ...prev, '': rootOpen }))
                        },
                      }, h(TreeChevron, { open: rootOpen, expandable: rootConnections.length > 0 })),
                      h('span', { style: { flex: 1 } }, '根目录'),
                      h('span', { style: { fontSize: 10, opacity: 0.5, flexShrink: 0 } },
                        String(rootConnections.length)),
                      h('span', { style: { display: 'flex', flexShrink: 0 }, onClick: (e) => e.stopPropagation() },
                        h('button', { type: 'button', style: iconButton, title: '在此新建连接',
                          disabled: !state.writable, onClick: () => startNew('') }, '🔗'),
                        // 根目录也要能建子目录：parent 固定为空串，表示建在第一层，
                        // 不能跟随 folderScope，否则选了子目录时会变成同级目录。
                        h('button', { type: 'button', style: iconButton, title: '在根目录下新建子目录',
                          disabled: !state.writable, onClick: () => startNewFolder('') }, '＋'),
                      ),
                    ),
                    rootOpen && rootConnections.length > 0
                      ? h('div', null, rootConnections.map((conn) => renderFolderConnection(conn, 1)))
                      : null,
                    folderTree.length === 0
                      ? h('p', { style: { ...style.hint, paddingLeft: 4 } }, '还没有目录')
                      : folderTree.map(renderFolderNode),
                    newFolder
                      ? h('div', { style: { marginTop: 8, padding: 8, border: `1px solid ${theme.border}`, borderRadius: theme.radius } },
                          h('div', { style: { fontSize: 11, opacity: 0.7, marginBottom: 4 } },
                            `在「${newFolder.parent || '根目录'}」下新建`),
                          h('input', {
                            style: { ...style.input, marginBottom: 6, minHeight: 28 },
                            placeholder: '目录名，可用 / 建多层',
                            value: newFolder.name, autoFocus: true,
                            onChange: (e) => setNewFolder({ ...newFolder, name: e.target.value }),
                            onKeyDown: (e) => {
                              if (e.key === 'Enter') { e.preventDefault(); void createFolder() }
                              if (e.key === 'Escape') setNewFolder(undefined)
                            },
                          }),
                          h('div', { style: { display: 'flex', gap: 6 } },
                            h('button', { type: 'button', style: { ...style.primary, minHeight: 26 },
                              onClick: () => void createFolder() }, '创建'),
                            h('button', { type: 'button', style: { ...style.button, minHeight: 26 },
                              onClick: () => setNewFolder(undefined) }, '取消'),
                          ),
                        )
                      : null,
                    deletingFolder
                      ? h('div', { style: { marginTop: 8, padding: 8, border: `1px solid ${theme.border}`, borderRadius: theme.radius, background: theme.panel } },
                          h('div', { style: { fontSize: 11, lineHeight: 1.5 } }, `删除目录「${deletingFolder}」？`),
                          h('div', { style: { fontSize: 11, opacity: 0.7, marginTop: 2, lineHeight: 1.5 } },
                            `子目录一并删除；其中的连接会移到「${folderParent(deletingFolder) || '根目录'}」，不会删除连接。`),
                          h('div', { style: { display: 'flex', gap: 6, marginTop: 6 } },
                            h('button', { type: 'button', style: { ...style.danger, minHeight: 26 },
                              disabled: saving, onClick: () => void deleteFolder(deletingFolder) }, '确认删除'),
                            h('button', { type: 'button', style: { ...style.button, minHeight: 26 },
                              onClick: () => setDeletingFolder('') }, '取消'),
                          ),
                        )
                      : null,
                  ),
                  /* 右：当前目录的连接 */
                  h('div', { style: { flex: 1, minWidth: 0 } },
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' } },
                      h('strong', { style: { fontSize: 13 } }, showAllConnections ? '全部连接' : (folderScope || '根目录')),
                      h('span', { style: { fontSize: 11, opacity: 0.6 } }, `${visibleConnections.length} 个连接`),
                      h('button', { type: 'button', style: { ...miniButton, marginLeft: 'auto' },
                        onClick: () => setShowAllConnections((prev) => !prev) },
                        showAllConnections ? '只看当前目录' : '查看全部'),
                      h('button', { type: 'button', style: miniButton, disabled: !state.writable,
                        onClick: () => startNewFolder(folderScope) }, '新建子目录'),
                      h('button', { type: 'button', style: style.primary, disabled: !state.writable,
                        onClick: () => startNew(folderScope) }, '在此新建连接'),
                    ),
                    !showAllConnections && subFolders.length > 0
                      ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 } },
                          subFolders.map((child) => h('button', {
                            key: child.path, type: 'button',
                            style: { ...miniButton, display: 'inline-flex', alignItems: 'center', gap: 3 },
                            onClick: () => setFolderScope(child.path),
                          },
                            h(TreeChevron, { expandable: true }),
                            `${child.name} (${child.total})`)))
                      : null,
                    typedConnections.length === 0
                      ? h('p', { style: style.hint },
                          `当前类型（${DB_TYPE_OPTIONS.find((t) => t.value === dbType)?.label ?? dbType}）下暂无连接，点击「在此新建连接」。`)
                      : visibleConnections.length === 0
                        ? h('p', { style: style.hint },
                            showAllConnections
                              ? '暂无连接'
                              : '此目录下没有直接的连接；可进入子目录查看，或点「在此新建连接」。')
                        : visibleConnections.map((c) => h('div', {
                          key: c.id,
                          style: { ...style.card, borderColor: c.id === effectiveActiveId ? theme.primary : undefined },
                          onClick: () => setActiveId(c.id),
                        },
                          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                            h('strong', { style: { fontSize: 13 } }, c.name),
                            h('span', { style: { fontSize: 11, opacity: 0.55 } }, c.group || '根目录'),
                            h('span', { style: { fontSize: 12, opacity: 0.7 } }, `${c.host}:${c.port} DB${c.db}`),
                            h('span', { style: { marginLeft: 'auto', fontSize: 12, opacity: 0.7 } },
                              c.readOnly ? '只读' : '可写'),
                          ),
                          h('div', { style: { display: 'flex', gap: 6, marginTop: 8, alignItems: 'center' } },
                            h('button', { type: 'button', style: style.button,
                              onClick: (e) => { e.stopPropagation(); startEdit(c) } }, '编辑'),
                            h('button', { type: 'button', style: style.button, disabled: probingId === c.id,
                              onClick: (e) => { e.stopPropagation(); void probe(c.id) } }, probingId === c.id ? '测试中…' : '测试'),
                            // 删除连接会直接改配置，做两步确认，避免手滑点掉。
                            h('button', { type: 'button', style: style.danger,
                              onClick: (e) => {
                                e.stopPropagation()
                                if (confirmDeleteId !== c.id) { setConfirmDeleteId(c.id); notify('warn', `再次点击「确认删除」将删除连接「${c.name}」`); return }
                                setConfirmDeleteId('')
                                void deleteConnection(c.id)
                              } }, confirmDeleteId === c.id ? '确认删除' : '删除'),
                            confirmDeleteId === c.id
                              ? h('span', { style: { fontSize: 11, opacity: 0.7 } }, '再点一次确认，或点其他连接取消')
                              : null,
                          ),
                        )),
                    editing
                      ? h('div', { style: { marginTop: 14, paddingTop: 14, borderTop: `1px solid ${theme.border}` } },
                          h('strong', { style: { fontSize: 13 } },
                            editing.id ? `编辑：${editing.name}` : `新增连接 · ${editing.group || '根目录'}`),
                          h('div', { style: { ...style.grid, marginTop: 10 } },
                            h('div', null, h('label', { style: style.label }, '名称'),
                              h('input', { style: style.input, value: 'name' in drafts ? drafts.name : (editing.name ?? ''),
                                onChange: (e) => setDraft('name', e.target.value) })),
                            h('div', null, h('label', { style: style.label }, '所在目录'),
                              h('select', {
                                style: style.input,
                                value: 'group' in drafts ? drafts.group : (editing.group ?? ''),
                                onChange: (e) => setDraft('group', e.target.value),
                              },
                                h('option', { value: '' }, '根目录'),
                                folders.map((folder) => h('option', { key: folder, value: folder },
                                  `${'　'.repeat(Math.max(0, folder.split('/').length - 1))}${folder.split('/').pop()}`)),
                              )),
                            h('div', null, h('label', { style: style.label }, '数据库类型'),
                              h('select', {
                                style: style.input, value: 'type' in drafts ? drafts.type : (editing.type ?? 'redis'),
                                onChange: (e) => setDraft('type', e.target.value),
                              }, DB_TYPE_OPTIONS.map((t) => h('option', { key: t.value, value: t.value }, t.label)))),
                            CONNECTION_FIELDS.map((f) => h('div', { key: f.key },
                              h('label', { style: style.label }, f.label),
                              h('input', {
                                style: style.input, type: f.number ? 'number' : 'text', placeholder: f.placeholder,
                                value: f.key in drafts ? drafts[f.key] : (editing[f.key] ?? ''),
                                onChange: (e) => setDraft(f.key, e.target.value),
                              }),
                            )),
                          ),
                          h('div', { style: style.row },
                            h('label', { style: style.label }, '密码'),
                            h('input', { style: style.input, type: 'password',
                              placeholder: secretFor(editing.id) ? '已配置，留空表示不修改' : '选填',
                              value: 'password' in drafts ? drafts.password : '',
                              onChange: (e) => setDraft('password', e.target.value) }),
                          ),
                          h('div', { style: { ...style.row, display: 'flex', gap: 16, flexWrap: 'wrap' } },
                            h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' } },
                              h('input', { type: 'checkbox',
                                checked: 'readOnly' in drafts ? drafts.readOnly : (editing.readOnly !== false),
                                onChange: (e) => setDraft('readOnly', e.target.checked) }),
                              '只读模式',
                            ),
                            h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' } },
                              h('input', { type: 'checkbox',
                                checked: 'tls' in drafts ? drafts.tls : editing.tls === true,
                                onChange: (e) => setDraft('tls', e.target.checked) }),
                              'TLS',
                            ),
                            h('span', { style: { fontSize: 12, opacity: 0.7, alignSelf: 'center' } },
                              '键值浏览要编辑/删除键时，需在编辑连接里关闭只读'),
                          ),
                          h('div', { style: { display: 'flex', gap: 8, marginTop: 10 } },
                            h('button', { type: 'button', style: style.primary, disabled: saving,
                              onClick: () => void saveConnection() }, saving ? '保存中…' : '保存连接'),
                            h('button', { type: 'button', style: style.button,
                              onClick: () => { setEditing(undefined); setDrafts({}) } }, '取消'),
                          ),
                        )
                      : null,
                  ),
                ),
              )

            : tab === 'security'
            ? h('div', null,
                !active
                  ? h('p', { style: style.hint }, '请先在「连接管理」中添加连接。')
                  : h('div', null,
                      h('div', { style: { ...style.row, display: 'flex', alignItems: 'center', gap: 8 } },
                        h('label', { style: { ...style.label, marginBottom: 0 } }, '当前连接'),
                        h(ConnectionPicker, {
                          connections: typedConnections,
                          folders,
                          value: effectiveActiveId,
                          disabled: typedConnections.length === 0,
                          onChange: (id) => setActiveId(id),
                        }),
                      ),
                      h('div', { style: style.row },
                        h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 } },
                          h('input', { type: 'checkbox', checked: active.readOnly !== false, disabled: true }),
                          '只读模式（在连接管理里编辑）',
                        ),
                      ),
                      h('div', { style: style.row },
                        h('label', { style: style.label }, '高危命令黑名单（当前连接）'),
                        h('textarea', { style: style.textarea, value: 'blockedCommands' in drafts ? drafts.blockedCommands : listText(active.blockedCommands),
                          onChange: (e) => setDraft('blockedCommands', e.target.value) }),
                      ),
                      h('div', { style: style.row },
                        h('label', { style: style.label }, '命令白名单（可选）'),
                        h('textarea', { style: style.textarea, value: 'allowedCommands' in drafts ? drafts.allowedCommands : listText(active.allowedCommands),
                          onChange: (e) => setDraft('allowedCommands', e.target.value) }),
                        h('p', { style: style.hint }, '留空表示不限制；填写后仍受黑名单与只读约束。'),
                      ),
                      h('button', { type: 'button', style: style.primary, disabled: saving,
                        onClick: () => void saveSecurity() }, saving ? '保存中…' : '保存安全策略'),
                    ),
              )
            : null,
      )
    }

    /**
     * 键值浏览：左侧键树（来自 SCAN），右侧按类型展示值、TTL 与编辑入口。
     *
     * 安全约定：写操作默认全部禁用。只有「允许编辑/删除」开关打开，且当前连接
     * 本身不是只读时，编辑/删除按钮才可用；删除还要再点一次确认。服务端同样
     * 要求 allowWrite=true 并重复执行安全网关判定，前端禁用只是防手误。
     */
    function KeyBrowser(props) {
      const connectionId = props.connectionId ?? ''
      const conn = props.connection
      const notify = props.notify ?? (() => {})
      const makeWritable = props.makeWritable
      const [pattern, setPattern] = react.useState('*')
      // 转义符号：来自插件配置，编辑后由父组件走 /mutate 持久化，全局生效。
      const [escapeDraft, setEscapeDraft] = react.useState(props.escapeChars ?? DEFAULT_ESCAPE_CHARS)
      const [savingEscape, setSavingEscape] = react.useState(false)
      // 扫描间隔：来自浏览器本地偏好，改的是前端自动续扫的批间隔。
      const [scanIntervalDraft, setScanIntervalDraft] = react.useState(
        normalizeScanInterval(props.scanInterval))
      const [savingInterval, setSavingInterval] = react.useState(false)
      const [keys, setKeys] = react.useState([])
      const [tree, setTree] = react.useState([])
      const [meta, setMeta] = react.useState({})
      const [keysLoading, setKeysLoading] = react.useState(false)
      // 渐进扫描：'idle' 未开始 / 'scanning' 自动续扫中 / 'stopped' 用户停止 / 'limited' 触顶收窄。
      const [scanStatus, setScanStatus] = react.useState('idle')
      const [scanTotals, setScanTotals] = react.useState({ scannedKeys: 0, rounds: 0 })
      // 停止标志用 ref：在异步批与批之间即时生效，不受 setState 异步与闭包影响。
      const scanStopRef = react.useRef(false)
      const scanTotalsRef = react.useRef({ scannedKeys: 0, rounds: 0 })
      const loadKeysRef = react.useRef(null)
      // 批间隔用 ref 读取：续扫递归通过 loadKeysRef 调用最新闭包，但 loadKeys 的
      // deps 不含间隔值，故用 ref 保证改间隔后续扫立即生效、无需重建回调。
      const scanIntervalRef = react.useRef(normalizeScanInterval(props.scanInterval))
      scanIntervalRef.current = normalizeScanInterval(props.scanInterval)
      // SCAN 游标是不透明字符串，不能当数字偏移。保留访问栈以支持「上一页」。
      const [pageCursor, setPageCursor] = react.useState('0')
      const [cursorStack, setCursorStack] = react.useState([])
      const [hasMore, setHasMore] = react.useState(false)
      const [selected, setSelected] = react.useState('')
      const [detail, setDetail] = react.useState(undefined)
      const [detailLoading, setDetailLoading] = react.useState(false)
      const [viewMode, setViewMode] = react.useState('raw')
      const [writeEnabled, setWriteEnabled] = react.useState(false)
      // 打开写开关必须二次确认：勾选只弹出确认条，确认后才真正 setWriteEnabled。
      // 关闭是更安全方向，直接生效，不再追问。
      const [confirmWriteEnable, setConfirmWriteEnable] = react.useState(false)
      const [editMode, setEditMode] = react.useState(false)
      const [expanded, setExpanded] = react.useState({})
      const [draft, setDraft] = react.useState({})
      const [newField, setNewField] = react.useState('')
      const [newValue, setNewValue] = react.useState('')
      const [newScore, setNewScore] = react.useState('')
      const [ttlDraft, setTtlDraft] = react.useState('-1')
      const [confirmDelete, setConfirmDelete] = react.useState(false)
      const [writing, setWriting] = react.useState(false)
      // 键树 / 详情之间的分隔条：0 表示保持 38% 自适应，拖动后才锁定像素宽度。
      const [treeWidth, setTreeWidth] = react.useState(0)
      const splitRef = react.useRef(null)
      const dragCleanupRef = react.useRef(null)

      react.useEffect(() => () => {
        if (dragCleanupRef.current) dragCleanupRef.current()
      }, [])

      // 外部（如跨窗口同步）改了配置时，同步到本地草稿；不打断用户正在输入的值。
      react.useEffect(() => {
        setEscapeDraft(props.escapeChars ?? DEFAULT_ESCAPE_CHARS)
      }, [props.escapeChars])

      react.useEffect(() => {
        setScanIntervalDraft(normalizeScanInterval(props.scanInterval))
      }, [props.scanInterval])

      const applyEscapeChars = async () => {
        if (typeof props.onSaveEscapeChars !== 'function') return
        setSavingEscape(true)
        const ok = await props.onSaveEscapeChars(escapeDraft)
        setSavingEscape(false)
        // 保存成功后按新符号重扫一次，立即能看到效果。
        if (ok) reloadKeys(pattern)
      }

      const applyScanInterval = async () => {
        if (typeof props.onSaveScanInterval !== 'function') return
        setSavingInterval(true)
        const saved = await props.onSaveScanInterval(scanIntervalDraft)
        setSavingInterval(false)
        // 非法输入会被父组件纠正为合法值：把输入框同步为实际生效值，
        // 否则界面仍显示被拒的非法值（如 -400），用户会误以为它生效了。
        if (saved !== undefined) setScanIntervalDraft(saved)
        // 间隔只影响后续续扫节奏，无需重扫当前结果。
      }

      const startResize = (event) => {
        event.preventDefault()
        const container = splitRef.current
        if (!container) return
        const rect = container.getBoundingClientRect()
        const currentWidth = container.firstElementChild?.getBoundingClientRect().width ?? 0
        const startX = event.clientX
        const startWidth = currentWidth > 0 ? currentWidth : Math.round(rect.width * 0.38)
        const onMove = (moveEvent) => {
          const min = 180
          const max = Math.max(min, rect.width - 300)
          setTreeWidth(Math.min(max, Math.max(min, startWidth + moveEvent.clientX - startX)))
        }
        const onUp = () => {
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp)
          document.body.style.cursor = ''
          document.body.style.userSelect = ''
          dragCleanupRef.current = null
        }
        dragCleanupRef.current = onUp
        document.body.style.cursor = 'col-resize'
        document.body.style.userSelect = 'none'
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
      }

      const canWrite = writeEnabled === true && conn?.readOnly === false
      // 未开启写权限时按钮隐藏，这里给出开启路径，避免用户找不到入口。
      const writeBlockReason = !writeEnabled
        ? '当前为只读浏览：打开上方「允许编辑/删除」开关并确认后，可显示编辑/删除（连接将切为可写）。'
        : conn?.readOnly !== false
          ? '连接为只读模式：请到「连接管理」→ 编辑该连接 → 取消勾选「只读模式」并保存。'
          : ''

      /**
       * 取一批键。search 模式会在成功后自动续扫下一批（见末尾 autoContinue），
       * browse 模式只取当前一批、由用户点翻页按钮推进。
       * @param append 是否累加到已有结果（自动续扫/加载更多为 true）
       * @param autoContinue 搜索模式下是否继续自动扫下一批
       */
      const loadKeys = react.useCallback(async (nextPattern, nextCursor = '0', append = false, autoContinue = false) => {
        if (!connectionId) return
        setKeysLoading(true)
        const carry = scanTotalsRef.current
        const response = await callBridge('/key-browser/keys', {
          connectionId, pattern: nextPattern || '*', limit: 200, cursor: nextCursor,
          scannedTotal: carry.scannedKeys, roundsTotal: carry.rounds,
        })
        setKeysLoading(false)
        if (!response.ok) {
          notify('error', response.message ?? '读取键列表失败')
          setScanStatus('idle')
          return
        }
        const value = response.value ?? {}
        const pageKeys = value.keys ?? []
        const pageTree = value.tree ?? []
        if (append) {
          // 累加模式：保留已加载的键，逐步展示后面的页；键树同步归并、去重。
          setKeys((prev) => {
            const seen = new Set(prev)
            return [...prev, ...pageKeys.filter((k) => !seen.has(k) && (seen.add(k), true))]
          })
          setTree((prev) => mergeKeyTrees(prev, pageTree))
        } else {
          setKeys(pageKeys)
          setTree(pageTree)
        }
        setMeta(value)
        setPageCursor(nextCursor)

        // 服务端回显整轮累计（含前面批）；前端也用本地 ref 兜底，兼容旧服务端。
        const totals = value.totals ?? {
          scannedKeys: carry.scannedKeys + (value.scannedKeys ?? 0),
          rounds: carry.rounds + (value.rounds ?? 0),
        }
        scanTotalsRef.current = totals
        setScanTotals(totals)

        const more = value.hasMore === true
        setHasMore(more)
        const isSearch = value.mode === 'search'

        // 触顶：服务端 limitReached 优先，旧服务端用 exhausted 兜底。
        if (value.limitReached === true || (isSearch && more && value.exhausted === true && value.totals === undefined)) {
          setScanStatus('limited')
          return
        }
        // 搜索模式自动续扫：未停止且还有数据时，用服务端返回的游标继续取下一批。
        // 批间隔由页面配置（最快/默认 300ms，只能调慢）：让出渲染与用户输入机会，
        // 也避免 fetch 紧密循环瞬间打出上千请求打爆生产 Redis。改间隔立即生效。
        if (autoContinue && isSearch && more && !scanStopRef.current) {
          const next = value.nextCursor
          if (next && next !== nextCursor) {
            setScanStatus('scanning')
            window.setTimeout(() => {
              if (!scanStopRef.current) void loadKeysRef.current(nextPattern, next, true, true)
            }, scanIntervalRef.current)
            return
          }
        }
        setScanStatus(scanStopRef.current ? 'stopped' : 'idle')
      }, [connectionId, notify])
      loadKeysRef.current = loadKeys

      /** 换模式或刷新：回到第一页、清空游标与累计，并对搜索模式启动自动续扫。 */
      const reloadKeys = react.useCallback((nextPattern) => {
        scanStopRef.current = false
        scanTotalsRef.current = { scannedKeys: 0, rounds: 0 }
        setScanTotals({ scannedKeys: 0, rounds: 0 })
        setCursorStack([])
        // 搜索模式（非 * 且非空）自动续扫；浏览模式只取第一批。
        const text = String(nextPattern ?? '').trim()
        const auto = text !== '' && text !== '*'
        void loadKeys(nextPattern, '0', false, auto)
      }, [loadKeys])

      /** 用户点「停止扫描」：设置 ref，当前批返回后不再续扫。 */
      const stopScan = () => {
        scanStopRef.current = true
        setScanStatus('stopped')
      }

      /** 用户点「继续扫描」：清除停止标志，从当前游标续扫。 */
      const continueScan = () => {
        if (!hasMore) return
        const next = meta.nextCursor
        if (!next || next === pageCursor) return
        scanStopRef.current = false
        void loadKeys(pattern, next, true, true)
      }

      const goNextPage = () => {
        if (!hasMore || keysLoading) return
        const next = meta.nextCursor
        if (!next || next === pageCursor) return
        setCursorStack((prev) => [...prev, pageCursor])
        void loadKeys(pattern, next)
      }

      const goPrevPage = () => {
        if (cursorStack.length === 0 || keysLoading) return
        const prev = cursorStack[cursorStack.length - 1]
        setCursorStack((stack) => stack.slice(0, -1))
        void loadKeys(pattern, prev)
      }

      /**
       * 加载更多：在当前累加结果后面追加下一页，保留已展示的键。
       * 与「下一页」的区别是下一页替换整页、加载更多逐步累加。
       * append 时把当前游标记入访问栈，使「上一页」仍可回退。
       */
      const loadMore = () => {
        if (!hasMore || keysLoading) return
        const next = meta.nextCursor
        if (!next || next === pageCursor) return
        setCursorStack((prev) => [...prev, pageCursor])
        void loadKeys(pattern, next, true)
      }

      const loadDetail = react.useCallback(async (key) => {
        if (!connectionId || !key) return
        setDetailLoading(true)
        const response = await callBridge('/key-browser/detail', { connectionId, key })
        setDetailLoading(false)
        if (!response.ok) { notify('error', response.message ?? '读取键值失败'); return }
        setDetail(response.value)
      }, [connectionId, notify])

      react.useEffect(() => {
        setPattern('*')
        setSelected('')
        setDetail(undefined)
        setWriteEnabled(false)
        setConfirmWriteEnable(false)
        setCursorStack([])
        scanStopRef.current = false
        scanTotalsRef.current = { scannedKeys: 0, rounds: 0 }
        setScanTotals({ scannedKeys: 0, rounds: 0 })
        void loadKeys('*', '0', false, false)
      }, [connectionId, loadKeys])

      react.useEffect(() => {
        if (!selected) { setDetail(undefined); return }
        void loadDetail(selected)
      }, [selected, loadDetail])

      react.useEffect(() => {
        if (!detail) return
        setEditMode(false)
        setDraft({})
        setTtlDraft(String(detail.ttlMs ?? -1))
        setNewField('')
        setNewValue('')
        setNewScore('')
        setConfirmDelete(false)
      }, [detail])

      react.useEffect(() => {
        if (!writeEnabled) {
          setEditMode(false)
          setConfirmDelete(false)
          setConfirmWriteEnable(false)
        }
      }, [writeEnabled])

      const performWrite = async (op, payload, successText) => {
        if (!canWrite) { notify('error', '请先打开「允许编辑/删除」开关，并把连接设为可写'); return false }
        setWriting(true)
        const response = await callBridge('/key-browser/write', {
          connectionId, allowWrite: true, op, payload,
        })
        setWriting(false)
        if (!response.ok) { notify('error', response.message ?? '操作失败'); return false }
        notify('success', successText ?? response.value?.label ?? '已保存')
        await loadKeys(pattern, '0')
        setCursorStack([])
        if (op === 'delete') { setSelected(''); setDetail(undefined) }
        else await loadDetail(payload.key)
        return true
      }

      const draftOf = (key, fallback) => (key in draft ? draft[key] : fallback)
      const setDraftOf = (key, value) => setDraft((prev) => ({ ...prev, [key]: value }))

      const renderNode = (node, depth) => {
        if (node.type === 'folder') {
          const open = expanded[node.path] !== false
          return h('div', { key: `folder-${node.path}` },
            h('button', {
              type: 'button',
              'aria-expanded': open,
              style: {
                display: 'flex', alignItems: 'center', gap: 5, width: '100%', minHeight: 24,
                padding: '2px 4px', paddingLeft: 4 + depth * 12, border: 'none',
                background: 'transparent', color: theme.text, fontSize: 12,
                cursor: 'pointer', textAlign: 'left',
              },
              onClick: () => setExpanded((prev) => ({ ...prev, [node.path]: !open })),
            },
              h(TreeChevron, { open, expandable: true }),
              h('span', { style: { fontFamily: 'monospace', overflow: 'hidden', textOverflow: 'ellipsis' } }, node.label),
            ),
            open ? (node.children ?? []).map((child) => renderNode(child, depth + 1)) : null,
          )
        }
        const active = selected === node.key
        return h('button', {
          type: 'button',
          key: `key-${node.key}`,
          title: node.key,
          style: {
            display: 'flex', alignItems: 'center', gap: 5, width: '100%', minHeight: 24,
            padding: '3px 6px', paddingLeft: 4 + depth * 12, border: 'none', borderRadius: 4,
            background: active ? theme.hover : 'transparent',
            color: active ? theme.primary : theme.text,
            fontSize: 12, fontFamily: 'monospace', cursor: 'pointer', textAlign: 'left',
          },
          onClick: () => { setSelected(node.key); setConfirmDelete(false) },
        },
          h(TreeChevron, { expandable: false }),
          h('span', { style: { flex: 1, minWidth: 0, wordBreak: 'break-all' } }, node.label),
          node.redisType && node.redisType !== 'none'
            ? h('span', {
                style: {
                  flexShrink: 0, fontSize: 10, padding: '1px 5px', lineHeight: 1.4,
                  border: `1px solid ${theme.border}`, borderRadius: 10, opacity: 0.75,
                  fontFamily: 'inherit',
                },
                title: `类型：${node.redisType}`,
              }, node.redisType)
            : null,
        )
      }

      const valueText = detail
        ? formatValue(detail.type === 'string' ? detail.value : (detail.entries ?? detail.value), viewMode)
        : ''

      const modeButton = (mode, label) => h('button', {
        type: 'button', key: mode,
        style: { ...style.button, fontWeight: viewMode === mode ? 700 : 400,
          border: viewMode === mode ? `1px solid ${theme.primary}` : style.button.border },
        onClick: () => setViewMode(mode),
      }, label)

      const entryInput = (key, fallback, placeholder) => h('input', {
        style: style.input,
        placeholder,
        value: draftOf(key, fallback),
        onChange: (e) => setDraftOf(key, e.target.value),
      })

      const smallButton = (label, onClick, disabled = false, danger = false, title) => h('button', {
        type: 'button',
        title: title || undefined,
        style: { ...(danger ? style.danger : style.button), minHeight: 26, padding: '3px 9px' },
        disabled: disabled || writing,
        onClick,
      }, label)

      const renderEditor = () => {
        if (!detail || detail.type === 'none') return null
        const key = detail.key
        const entries = detail.entries ?? []
        const base = h('div', { style: { ...style.card, cursor: 'default', marginTop: 10 } },
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' } },
            h('div', { style: { flex: '1 1 160px' } },
              h('label', { style: style.label }, '过期时间（ms，-1 永不过期）'),
              h('input', { style: style.input, value: ttlDraft, onChange: (e) => setTtlDraft(e.target.value) }),
            ),
            smallButton('应用过期时间', () => void performWrite('expire', { key, ttlMs: Number(ttlDraft) }, '过期时间已更新')),
          ),
        )

        if (detail.type === 'string') {
          return h('div', null, base,
            h('label', { style: style.label }, '字符串值'),
            h('textarea', {
              style: { ...style.textarea, minHeight: 180 },
              placeholder: '字符串值',
              value: draftOf('value', detail.value ?? ''),
              onChange: (e) => setDraftOf('value', e.target.value),
            }),
            h('div', { style: { display: 'flex', gap: 8, marginTop: 8 } },
              smallButton('保存字符串', () => void performWrite('setString', {
                key, value: draftOf('value', detail.value ?? ''), ttlMs: Number(ttlDraft),
              }, '字符串已保存')),
              smallButton('取消编辑', () => setEditMode(false)),
            ),
          )
        }

        if (detail.type === 'hash') {
          return h('div', null, base,
            h('label', { style: style.label }, '哈希字段（显示上限内可编辑）'),
            entries.map((entry, i) => h('div', {
              key: `h-${entry[0]}-${i}`,
              style: { display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6 },
            },
              h('span', { style: { flex: '0 0 34%', fontSize: 12, fontFamily: 'monospace', wordBreak: 'break-all' } }, entry[0]),
              h('div', { style: { flex: 1 } }, entryInput(i, entry[1], '字段值')),
              smallButton('保存', () => void performWrite('hashSet', {
                key, fields: [[entry[0], draftOf(i, entry[1])]],
              })),
              smallButton('删除', () => void performWrite('hashDelete', { key, fields: [entry[0]] }), false, true),
            )),
            h('div', { style: { display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap' } },
              h('div', { style: { flex: '1 1 30%' } }, entryInput('newField', newField, '新字段名')),
              h('div', { style: { flex: '1 1 40%' } }, entryInput('newValue', newValue, '新字段值')),
              smallButton('添加字段', async () => {
                if (!newField) { notify('error', '请填写字段名'); return }
                const ok = await performWrite('hashSet', { key, fields: [[newField, newValue]] })
                if (ok) { setNewField(''); setNewValue('') }
              }),
              smallButton('取消编辑', () => setEditMode(false)),
            ),
          )
        }

        if (detail.type === 'list') {
          return h('div', null, base,
            h('label', { style: style.label }, '列表元素'),
            entries.map((item, i) => h('div', {
              key: `l-${i}`,
              style: { display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6 },
            },
              h('span', { style: { width: 28, fontSize: 12, opacity: 0.7 } }, String(i)),
              h('div', { style: { flex: 1 } }, entryInput(i, item, '元素值')),
              smallButton('保存', () => void performWrite('listSet', { key, index: i, value: draftOf(i, item) })),
              smallButton('删除', () => void performWrite('listRemove', { key, value: item }), false, true),
            )),
            h('div', { style: { display: 'flex', gap: 6, marginTop: 10 } },
              h('div', { style: { flex: 1 } }, entryInput('newValue', newValue, '新元素值')),
              smallButton('追加', async () => {
                const ok = await performWrite('listPush', { key, value: newValue })
                if (ok) setNewValue('')
              }),
              smallButton('取消编辑', () => setEditMode(false)),
            ),
          )
        }

        if (detail.type === 'set') {
          return h('div', null, base,
            h('label', { style: style.label }, '集合成员'),
            entries.map((item, i) => h('div', {
              key: `s-${item}-${i}`,
              style: { display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6 },
            },
              h('span', { style: { flex: 1, fontSize: 12, fontFamily: 'monospace', wordBreak: 'break-all' } }, item),
              smallButton('删除', () => void performWrite('setRemove', { key, members: [item] }), false, true),
            )),
            h('div', { style: { display: 'flex', gap: 6, marginTop: 10 } },
              h('div', { style: { flex: 1 } }, entryInput('newValue', newValue, '新成员')),
              smallButton('添加', async () => {
                if (!newValue) { notify('error', '请填写成员'); return }
                const ok = await performWrite('setAdd', { key, members: [newValue] })
                if (ok) setNewValue('')
              }),
              smallButton('取消编辑', () => setEditMode(false)),
            ),
          )
        }

        if (detail.type === 'zset') {
          return h('div', null, base,
            h('label', { style: style.label }, '有序集合成员（修改分数后保存）'),
            entries.map((entry, i) => h('div', {
              key: `z-${entry[0]}-${i}`,
              style: { display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6 },
            },
              h('span', { style: { flex: 1, fontSize: 12, fontFamily: 'monospace', wordBreak: 'break-all' } }, entry[0]),
              h('div', { style: { width: 90 } }, entryInput(`score-${i}`, entry[1], '分数')),
              smallButton('保存', () => void performWrite('zsetAdd', {
                key, items: [[Number(draftOf(`score-${i}`, entry[1])), entry[0]]],
              })),
              smallButton('删除', () => void performWrite('zsetRemove', { key, members: [entry[0]] }), false, true),
            )),
            h('div', { style: { display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap' } },
              h('div', { style: { width: 90 } }, entryInput('newScore', newScore, '分数')),
              h('div', { style: { flex: 1 } }, entryInput('newValue', newValue, '新成员')),
              smallButton('添加', async () => {
                if (!newValue || newScore === '') { notify('error', '请填写分数与成员'); return }
                const ok = await performWrite('zsetAdd', { key, items: [[Number(newScore), newValue]] })
                if (ok) { setNewScore(''); setNewValue('') }
              }),
              smallButton('取消编辑', () => setEditMode(false)),
            ),
          )
        }

        return h('div', null, base,
          h('p', { style: style.hint }, 'stream 类型暂只支持查看与整键删除，字段编辑请使用命令工作台。'),
          smallButton('取消编辑', () => setEditMode(false)),
        )
      }

      const copySelectedKey = async () => {
        const ok = await copyTextToClipboard(selected)
        notify(ok ? 'success' : 'error', ok ? '键名已复制' : '复制失败，请手动选择文本')
      }

      const copySelectedValue = async () => {
        const ok = await copyTextToClipboard(valueText)
        notify(ok ? 'success' : 'error', ok ? '值已复制' : '复制失败，请手动选择文本')
      }

      const detailPanel = () => {
        if (!selected) {
          return h('div', { style: { ...style.card, cursor: 'default', minHeight: 200 } },
            '从左侧选择一个键，这里会显示类型、TTL 和值。')
        }
        if (detailLoading && !detail) return h('div', { style: style.card }, '正在读取键值…')
        if (!detail || detail.type === 'none') {
          return h('div', { style: style.card }, '键已不存在或已被删除，请刷新列表。')
        }
        const entries = detail.entries ?? []
        return h('div', null,
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 } },
            h('strong', { style: { fontSize: 12, fontFamily: 'monospace', wordBreak: 'break-all' } }, selected),
            h('button', {
              type: 'button', style: { ...style.button, minHeight: 22, padding: '2px 8px', fontSize: 11 },
              title: '复制完整键名',
              onClick: () => void copySelectedKey(),
            }, '复制键名'),
            h('span', { style: { fontSize: 11, padding: '1px 6px', border: `1px solid ${theme.border}`, borderRadius: 10 } }, detail.type),
            h('span', { style: { fontSize: 12, opacity: 0.7 } }, `TTL ${detail.ttlText}`),
            h('span', { style: { marginLeft: 'auto', display: 'flex', gap: 6 } },
              smallButton('刷新', () => void loadDetail(selected)),
              // 未开启写权限时按钮不渲染（隐藏），只留提示文字，避免误以为按钮坏了。
              canWrite ? h(react.Fragment, null,
                smallButton('编辑', () => setEditMode(true), writing || editMode, false, writeBlockReason),
                smallButton(confirmDelete ? '确认删除' : '删除', async () => {
                  if (!confirmDelete) { setConfirmDelete(true); return }
                  await performWrite('delete', { key: selected }, '键已删除')
                }, writing, false, writeBlockReason),
              ) : null,
            ),
          ),
          !canWrite ? h('div', {
            style: { fontSize: 11, color: 'var(--dsw-alias-state-warning-primary, #d99b00)', marginBottom: 8 },
          }, writeBlockReason) : null,
          confirmDelete
            ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-state-error-primary, #d93025)', marginBottom: 8 } },
                '再次点击「确认删除」将永久删除该键，无法撤销。',
                h('button', { type: 'button', style: { ...style.button, marginLeft: 8, minHeight: 24 },
                  onClick: () => setConfirmDelete(false) }, '取消'),
              )
            : null,
          detail.truncated
            ? h('p', { style: { ...style.hint, color: 'var(--dsw-alias-state-warning-primary, #d99b00)' } },
                `内容较多，仅显示前 ${entries.length || 1} 项 / ${MAX_STRING_BYTES} 字节。`)
            : null,
          detail.unsupported
            ? h('p', { style: style.hint }, '该类型暂不支持内容展示，可使用命令工作台查看。')
            : h('div', null,
                h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', margin: '8px 0' } },
                  ['raw', 'json', 'table', 'hex'].map((mode) =>
                    modeButton(mode, { raw: '原始', json: 'JSON', table: '表格', hex: '十六进制' }[mode])),
                  h('button', {
                    type: 'button', style: { ...style.button, minHeight: 24 },
                    title: '复制当前视图显示的完整内容',
                    onClick: () => void copySelectedValue(),
                  }, '复制值'),
                  h('span', { style: { marginLeft: 'auto', fontSize: 12, opacity: 0.65 } },
                    `共 ${detail.total ?? entries.length} ${detail.unit ?? '项'}`),
                ),
                editMode ? renderEditor()
                  : h('pre', { style: { ...style.output, minHeight: 260 } }, valueText),
              ),
        )
      }

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        // 键值浏览也放一个目录化连接选择器：不再只能靠「连接管理」切连接，
        // 下拉里的层级与连接管理完全一致（同一份 folders/connections 状态）。
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
          h('label', { style: { ...style.label, marginBottom: 0, flexShrink: 0 } }, '连接'),
          h(ConnectionPicker, {
            connections: props.connections ?? [],
            folders: props.folders ?? [],
            value: connectionId,
            disabled: (props.connections ?? []).length === 0,
            onChange: (id) => { if (typeof props.onSelectConnection === 'function') props.onSelectConnection(id) },
          }),
          h('span', { style: { fontSize: 12, opacity: 0.65, flexShrink: 0 } },
            conn ? `${conn.host}:${conn.port} DB${conn.db}` : '未选择连接'),
        ),
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('input', {
            style: { ...style.mono, flex: '1 1 180px', width: 'auto' },
            placeholder: '键名匹配模式，如 artifact:*',
            value: pattern,
            onChange: (e) => setPattern(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter') reloadKeys(pattern) },
          }),
          smallButton('刷新键列表', () => reloadKeys(pattern), keysLoading),
          h('span', { style: { fontSize: 12, opacity: 0.7 } },
            `${meta.mode === 'search' ? '搜索' : '浏览'} · ${keys.length} 个键`
            + (scanTotals.scannedKeys > 0 ? ` · 累计扫描 ${scanTotals.scannedKeys} 个键 / ${scanTotals.rounds} 轮` : '')
            + (meta.mode !== 'search' ? ` · 第 ${cursorStack.length + 1} 页` : '')
            + (hasMore ? ' · 还有更多' : '')),
          // 搜索模式：扫描中给「停止」，停止/触顶后若有更多则给「继续扫描」，均不暴露翻页按钮。
          meta.mode === 'search'
            ? (scanStatus === 'scanning'
                ? smallButton('停止扫描', stopScan, false, false, '停止自动扫描，保留当前已找到的键')
                : (hasMore
                    ? smallButton(scanStatus === 'stopped' ? '继续扫描' : '加载更多', continueScan, keysLoading,
                        false, '从当前游标继续扫描并累加结果')
                    : null))
            : h('span', { style: { display: 'flex', gap: 6 } },
                smallButton('上一页', goPrevPage, keysLoading || cursorStack.length === 0),
                smallButton('下一页', goNextPage, keysLoading || !hasMore),
                smallButton('加载更多', loadMore, keysLoading || !hasMore, false,
                  '保留已显示的键，在后面追加下一页，逐步浏览更多结果'),
              ),
        ),
        // 转义符号配置：键名里含 [ ] { } 等符号时按字面量匹配，而非 glob 语法。
        // 留空表示不转义任何符号；保存后对当前模式立即重扫。
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('label', { style: { ...style.label, marginBottom: 0, flexShrink: 0 },
            title: '这些符号在匹配模式里按字面字符处理，而不是 glob 语法。留空则不转义。' },
            '按字面匹配的符号'),
          h('input', {
            style: { ...style.mono, flex: '0 1 120px', width: 'auto' },
            placeholder: '[]{}',
            title: '例如 []{} ；想匹配别的符号就加进去，多个符号直接连写',
            value: escapeDraft,
            onChange: (e) => setEscapeDraft(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter') void applyEscapeChars() },
          }),
          smallButton('保存符号', () => void applyEscapeChars(), savingEscape),
          h('span', { style: { fontSize: 12, opacity: 0.7 } },
            '默认 []{}；键名含这些符号却搜不到时，把符号加进来再保存'),
        ),
        // 扫描间隔配置：纯前端偏好，控制自动续扫的批间隔；最快/默认 300ms，只能调慢。
        // 间隔越大对生产 Redis 越温和，但找全键越慢；保存后作用于后续批次。
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('label', { style: { ...style.label, marginBottom: 0, flexShrink: 0 },
            title: '自动扫描时每批之间的等待毫秒数。间隔越大对 Redis 压力越小，但找全键越慢。' },
            '扫描间隔(毫秒)'),
          h('input', {
            type: 'number',
            min: SCAN_INTERVAL_RANGE.min,
            max: SCAN_INTERVAL_RANGE.max,
            step: 50,
            style: { ...style.mono, flex: '0 1 96px', width: 'auto' },
            value: scanIntervalDraft,
            onChange: (e) => setScanIntervalDraft(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter') void applyScanInterval() },
          }),
          smallButton('保存间隔', () => void applyScanInterval(), savingInterval),
          h('span', { style: { fontSize: 12, opacity: 0.7 } },
            `最快/默认 ${DEFAULT_SCAN_INTERVAL_MS}ms，范围 ${SCAN_INTERVAL_RANGE.min}–${SCAN_INTERVAL_RANGE.max}ms（只能调慢）；`
            + '间隔越大 Redis 压力越小但找全键越慢，下限保护生产库；保存在本浏览器'),
        ),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: writeEnabled,
              onChange: (e) => {
                // 勾选只进入确认态，不立即放开写权限，避免误点直接解锁编辑/删除。
                if (e.target.checked) setConfirmWriteEnable(true)
                else { setWriteEnabled(false); setConfirmWriteEnable(false) }
              } }),
            '允许编辑/删除（默认关闭）',
          ),
          h('span', { style: { fontSize: 12, opacity: 0.7 } },
            conn?.readOnly === false ? '连接可写' : '连接只读：确认开启时会自动切为可写'),
        ),
        confirmWriteEnable ? h('div', {
          style: {
            display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
            padding: '8px 10px', border: `1px solid ${theme.borderStrong}`,
            borderRadius: theme.radius, background: theme.panel,
          },
        },
          h('span', { style: { fontSize: 12, color: theme.text } },
            '确认开启编辑/删除？开启后将允许修改 Redis 数据。',
            conn?.readOnly !== false ? '连接当前只读，将一并切换为可写。' : ''),
          smallButton('取消', () => setConfirmWriteEnable(false)),
          // 确认时若连接仍只读，联动切为可写并持久化：一步到位，省去再跑连接管理。
          smallButton('确认开启', async () => {
            if (conn?.readOnly !== false && makeWritable) {
              const ok = await makeWritable(connectionId)
              if (!ok) { notify('error', '切换连接为可写失败，请到「连接管理」手动修改'); return }
            }
            setConfirmWriteEnable(false)
            setWriteEnabled(true)
          }, false, true),
        ) : null,
        h('div', {
          ref: splitRef,
          style: {
            display: 'grid',
            gridTemplateColumns: treeWidth > 0
              ? `${treeWidth}px 6px minmax(0, 1fr)`
              : 'minmax(180px, 38%) 6px minmax(0, 1fr)',
            gap: 8, alignItems: 'start',
          },
        },
          h('div', {
            style: {
              maxHeight: 480, overflow: 'auto', padding: 6,
              border: `1px solid ${theme.border}`, borderRadius: theme.radius,
            },
          },
            keysLoading && tree.length === 0 ? h('p', { style: style.hint }, '正在扫描键…')
              : tree.length === 0
                ? h('div', { style: { padding: 12 } },
                    h('p', { style: { ...style.hint, margin: 0 } },
                      scanStatus === 'scanning'
                        ? `正在扫描键…（已累计扫描 ${scanTotals.scannedKeys} 个键 / ${scanTotals.rounds} 轮）`
                        : scanStatus === 'stopped'
                          ? `已停止扫描（已扫描 ${scanTotals.scannedKeys} 个键）。点上方「继续扫描」接着找。`
                          : scanStatus === 'limited'
                            ? ''
                            : hasMore
                              ? '本批次未匹配到键，但后面还有数据。点上方「加载更多」继续。'
                              : (scanTotals.scannedKeys > 0
                                  ? `扫描完成，累计扫描 ${scanTotals.scannedKeys} 个键（${scanTotals.rounds} 轮），没有匹配的键。可调整模式后刷新。`
                                  : '没有匹配的键，可调整模式后刷新。')),
                    scanStatus === 'limited'
                      ? h('p', { style: { ...style.hint, color: '#eaa', margin: 0 } },
                          `已累计扫描 ${scanTotals.scannedKeys} 个键（${scanTotals.rounds} 轮）仍未找到，且达到扫描上限。请收窄匹配模式再试。`)
                      : null,
                  )
                : h('div', {},
                    scanStatus === 'scanning'
                      ? h('p', { style: { ...style.hint, margin: '0 0 6px' } },
                          `正在继续扫描…（已累计 ${scanTotals.scannedKeys} 个键 / ${scanTotals.rounds} 轮）`)
                      : scanStatus === 'stopped'
                        ? h('p', { style: { ...style.hint, margin: '0 0 6px' } },
                            `已停止扫描，当前为已找到的键。点上方「继续扫描」接着找。`)
                        : null,
                    scanStatus === 'limited'
                      ? h('p', { style: { ...style.hint, color: '#eaa', margin: '0 0 6px' } },
                          `已达扫描上限（${scanTotals.scannedKeys} 个键 / ${scanTotals.rounds} 轮）仍未找全，请收窄匹配模式。`)
                      : null,
                    tree.map((node) => renderNode(node, 0)),
                  ),
          ),
          h('div', {
            role: 'separator',
            'aria-orientation': 'vertical',
            'aria-label': '拖动调整键树宽度，双击重置',
            title: '拖动调整键树宽度，双击重置',
            tabIndex: 0,
            onPointerDown: startResize,
            onDoubleClick: () => setTreeWidth(0),
            style: {
              alignSelf: 'stretch', width: 6, cursor: 'col-resize',
              display: 'flex', alignItems: 'stretch', justifyContent: 'center',
              touchAction: 'none',
            },
          }, h('span', { style: { width: 1, height: '100%', background: theme.border } })),
          h('div', { style: { minWidth: 0 } }, detailPanel()),
        ),
      )
    }

    /** 侧边栏入口按钮：点击切换右侧工作台抽屉。 */
    function SidebarEntry(props) {
      const [open, setOpen] = react.useState(workbenchOpen.get())
      react.useEffect(() => workbenchOpen.subscribe(setOpen), [])
      const wide = props?.wide !== false
      const label = '数据工作台'
      return h(
        'button',
        {
          type: 'button',
          title: label,
          'aria-label': label,
          style: {
            display: 'flex', alignItems: 'center', gap: 8,
            width: '100%', minHeight: 34, padding: wide ? '6px 10px' : '6px 0',
            justifyContent: wide ? 'flex-start' : 'center',
            borderRadius: theme.radius, border: open ? `1px solid ${theme.primary}` : '1px solid transparent',
            background: open ? theme.hover : 'transparent',
            color: theme.text, fontSize: 13, cursor: 'pointer',
          },
          onClick: () => workbenchOpen.toggle(),
        },
        h('span', { style: { fontSize: 16, lineHeight: 1 } }, '◈'),
        wide ? h('span', null, label) : null,
      )
    }

    /**
     * 右侧工作台：贴在宿主 frame 的右栏轨道上，与对话区无缝衔接。
     *
     * 打开时向宿主申请一条正常（非全屏）轨道，frame 会重算三列栅格——中心列
     * 自动让位、右栏边缘出现可拖拽的宽度手柄；拖动左侧栏改变宽度时轨道随之
     * 重算，面板始终贴合轨道边缘，无需自行监听任何布局事件。
     */
    function WorkbenchOverlay() {
      const [open, setOpen] = react.useState(workbenchOpen.get())
      const [fullscreen, setFullscreen] = react.useState(false)
      const [box, setBox] = react.useState(undefined)
      const rootRef = react.useRef(null)
      react.useEffect(() => workbenchOpen.subscribe(setOpen), [])

      // 申请/归还宿主右栏轨道。宿主据此让出中心列空间并放置宽度手柄。
      // 全屏时第二个参数置 true：宿主覆盖整帧并隐藏外侧宽度手柄。
      react.useEffect(() => {
        if (!open) return
        const layout = hostLayout
        if (!layout) return
        layout.openRightbar(true, fullscreen)
        return () => { layout.closeRightbar() }
      }, [open, fullscreen])

      // 量取宿主右栏列的实际渲染盒，把面板贴到该列上。
      //
      // 宿主 frame 是三列栅格（sidebar | center | rightbar），拖动左侧栏手柄
      // 会让栅格重算、中心列收缩；右栏列的矩形随之变化，ResizeObserver 观测
      // 它即可让面板始终与轨道边缘对齐，无需自行监听任何布局事件。
      react.useEffect(() => {
        if (!open || fullscreen) { setBox(undefined); return }
        let lastRepair = 0
        const measure = () => {
          const column = document.querySelector('[data-rightbar-col]')
          if (!column) return
          const cr = column.getBoundingClientRect()
          // 轨道被宿主收回时（会话右栏关闭）重新申请，避免面板消失。
          if (cr.width <= 0) {
            const now = Date.now()
            if (now - lastRepair > 1000) {
              lastRepair = now
              hostLayout?.openRightbar(true, fullscreen)
            }
            return
          }
          // 以视口坐标定位：面板用 fixed，跟随视口而非某个中间容器。
          const next = {
            left: Math.round(cr.left),
            top: Math.round(cr.top),
            width: Math.round(cr.width),
            height: Math.round(cr.height),
          }
          setBox((prev) => {
            if (!prev) return next
            if (prev.left === next.left && prev.top === next.top
              && prev.width === next.width && prev.height === next.height) return prev
            return next
          })
        }
        measure()
        const observer = new ResizeObserver(measure)
        const column = document.querySelector('[data-rightbar-col]')
        if (column) observer.observe(column)
        const frame = column ? column.parentElement : null
        if (frame) observer.observe(frame)
        window.addEventListener('resize', measure)
        return () => {
          observer.disconnect()
          window.removeEventListener('resize', measure)
        }
      }, [open, fullscreen])

      if (!open) return null
      // 全屏时铺满整个视口；否则对齐宿主右栏轨道。尚未量到轨道时先按右缘
      // 贴边显示，避免出现"点了没反应"的空白期。
      const geo = fullscreen
        ? { position: 'fixed', left: 0, top: 0, width: '100vw', height: '100vh' }
        : box
          ? { position: 'fixed', left: box.left, top: box.top, width: box.width, height: box.height }
          : { position: 'fixed', top: 0, right: 0, bottom: 0, width: 'min(720px, 45vw)' }
      return h(
        'div',
        {
          ref: rootRef,
          style: {
            ...geo,
            display: 'flex', flexDirection: 'column',
            background: theme.panel,
            borderLeft: `1px solid ${theme.border}`,
          },
        },
        h(
          'div',
          {
            style: {
              display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0,
              padding: '12px 16px', minHeight: 48,
              borderBottom: `1px solid ${theme.border}`,
            },
          },
          h('span', { style: { fontSize: 17, lineHeight: 1 } }, '◈'),
          h('strong', { style: { fontSize: 14, color: theme.text } }, '数据工作台'),
          h('button', {
            type: 'button',
            'aria-label': fullscreen ? '退出全屏' : '全屏',
            title: fullscreen ? '退出全屏' : '全屏',
            style: {
              marginLeft: 'auto', width: 28, height: 28, borderRadius: theme.radius,
              border: `1px solid ${theme.border}`,
              background: 'transparent', color: theme.textSecondary, fontSize: 13, cursor: 'pointer',
            },
            onClick: () => setFullscreen((prev) => !prev),
          }, fullscreen ? '⤡' : '⤢'),
          h('button', {
            type: 'button', 'aria-label': '关闭', title: '关闭',
            style: {
              width: 28, height: 28, borderRadius: theme.radius,
              border: `1px solid ${theme.border}`,
              background: 'transparent', color: theme.textSecondary, fontSize: 16, cursor: 'pointer',
            },
            onClick: () => workbenchOpen.set(false),
          }, '×'),
        ),
        h('div', { style: { flex: 1, overflow: 'auto', minHeight: 0 } }, h(MdbSection)),
      )
    }

    function apply(ctx) {
      // 宿主的 layout 服务：申请右栏轨道、让中心列让位（由 dsh-client-ui-layout 提供）。
      hostLayout = ctx.layout
      // 常驻入口：侧边栏底部（设置按钮旁），点击打开右侧工作台抽屉。
      ctx.slots.inject('sidebar.footer.action', () =>
        ctx.slots.register(
          { name: 'sidebar.footer.action', id: '@sduwall/dsh-wall-mdb-manager', order: 90, label: () => '数据工作台' },
          SidebarEntry,
        ),
      )
      // 工作台：frame 级浮层，自身尺寸对齐宿主右栏轨道。
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          { name: 'shell.overlay', id: '@sduwall/dsh-wall-mdb-manager.workbench', order: 100 },
          WorkbenchOverlay,
        ),
      )
    }

    exports.inject = ['slots', 'layout']
    exports.apply = apply
    exports.MdbSection = MdbSection
    exports.KeyBrowser = KeyBrowser
    exports.TreeChevron = TreeChevron
    exports.SidebarEntry = SidebarEntry
    exports.WorkbenchOverlay = WorkbenchOverlay
    exports.BRIDGE_PREFIX = BRIDGE_PREFIX
    exports.DEFAULT_BLOCKED = DEFAULT_BLOCKED
    // 目录纯逻辑导出，便于单测直接验证任意层级树的行为。
    exports.folderPathOf = folderPathOf
    exports.normalizeFolderPath = normalizeFolderPath
    exports.folderParent = folderParent
    exports.folderAncestors = folderAncestors
    exports.expandFolderPaths = expandFolderPaths
    exports.buildFolderTree = buildFolderTree
    exports.findFolderNode = findFolderNode
    exports.mergeKeyTrees = mergeKeyTrees
    exports.connectionLabel = connectionLabel
    exports.formatValue = formatValue
    exports.coerceConnectionField = coerceConnectionField
    exports.CONNECTION_FIELDS = CONNECTION_FIELDS
    exports.checkSyntax = checkSyntax
    exports.suggestCommands = suggestCommands
    exports.HISTORY_STORAGE_KEY = HISTORY_STORAGE_KEY
    exports.HISTORY_CONFIG_KEY = HISTORY_CONFIG_KEY
    exports.SCAN_INTERVAL_STORAGE_KEY = SCAN_INTERVAL_STORAGE_KEY
    exports.DEFAULT_SCAN_INTERVAL_MS = DEFAULT_SCAN_INTERVAL_MS
    exports.SCAN_INTERVAL_RANGE = SCAN_INTERVAL_RANGE
    exports.normalizeScanInterval = normalizeScanInterval
    exports.scanIntervalOutcome = scanIntervalOutcome
    exports.DEFAULT_HISTORY_CONFIG = DEFAULT_HISTORY_CONFIG
    exports.normalizeHistoryConfig = normalizeHistoryConfig
    exports.utf8ByteLength = utf8ByteLength
    exports.truncateHistoryResult = truncateHistoryResult
    exports.buildCommandHistory = buildCommandHistory
    exports.trimHistoryToLimit = trimHistoryToLimit
    exports.removeHistoryEntry = removeHistoryEntry
    exports.formatHistoryTime = formatHistoryTime
    exports.copyTextToClipboard = copyTextToClipboard
    exports.autoGrowHeight = autoGrowHeight
    exports.isExactCommand = isExactCommand
    exports.COMMAND_INPUT_MIN_HEIGHT = COMMAND_INPUT_MIN_HEIGHT
    exports.COMMAND_INPUT_MAX_HEIGHT = COMMAND_INPUT_MAX_HEIGHT
    return module.exports
  },
})
