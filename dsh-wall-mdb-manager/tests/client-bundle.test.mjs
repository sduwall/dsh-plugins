import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const CLIENT_BUNDLE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'lib',
  'client.js',
)

function loadBundle() {
  const handoffs = []
  const sandbox = {
    console,
    window: { __ModuleLoader__: { load: (handoff) => handoffs.push(handoff) } },
  }
  sandbox.window.window = sandbox.window
  vm.createContext(sandbox)
  vm.runInContext(fs.readFileSync(CLIENT_BUNDLE, 'utf8'), sandbox)
  assert.equal(handoffs.length, 1)
  const handoff = handoffs[0]
  const module = { exports: {} }
  const exports = handoff.factory((specifier) => {
    if (specifier === 'react') {
      return { createElement: () => { throw new Error('test: apply 阶段不应渲染') } }
    }
    throw new Error(`bundle 不应 require 模块表之外的模块：${specifier}`)
  })
  return { handoff, exports }
}

test('bundle 以插件包名注册模块握手', () => {
  const { handoff } = loadBundle()
  assert.equal(handoff.id, '@sduwall/dsh-wall-mdb-manager')
  assert.equal(typeof handoff.factory, 'function')
})

test('apply 注册侧边栏入口与浮层两个槽位', () => {
  const handoffs = []
  const sandbox = {
    console,
    window: { __ModuleLoader__: { load: (handoff) => handoffs.push(handoff) } },
  }
  sandbox.window.window = sandbox.window
  vm.createContext(sandbox)
  vm.runInContext(fs.readFileSync(CLIENT_BUNDLE, 'utf8'), sandbox)
  const exports = handoffs[0].factory(() => ({
    createElement: () => { throw new Error('test: apply 阶段不应渲染') },
  }))
  const injected = []
  const registered = []
  exports.apply({
    slots: {
      inject: (name, fn) => { injected.push(name); fn() },
      register: (options, component) => { registered.push({ ...options, component }) },
    },
  })
  assert.deepEqual(injected.sort(), ['shell.overlay', 'sidebar.footer.action'])
  assert.equal(registered.length, 2)
  assert.equal(registered.find((r) => r.name === 'sidebar.footer.action')?.id, '@sduwall/dsh-wall-mdb-manager')
  assert.equal(registered.find((r) => r.name === 'shell.overlay')?.id, '@sduwall/dsh-wall-mdb-manager.workbench')
})

test('bundle 声明 slots 与 layout 注入并导出工作台与入口组件', () => {
  const { exports } = loadBundle()
  assert.deepEqual([...exports.inject], ['slots', 'layout'])
  assert.equal(typeof exports.apply, 'function')
  assert.equal(typeof exports.MdbSection, 'function')
  assert.equal(typeof exports.SidebarEntry, 'function')
  assert.equal(typeof exports.WorkbenchOverlay, 'function')
  assert.equal(exports.BRIDGE_PREFIX, '/api/@sduwall/dsh-wall-mdb-manager')
})

test('入口注册到侧边栏动作位与 frame 浮层，不再放设置页', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  assert.match(source, /sidebar\.footer\.action/)
  assert.match(source, /shell\.overlay/)
  assert.match(source, /workbenchOpen/)
  assert.doesNotMatch(source, /settings\.section/)
})

test('界面提供命令工作台、连接管理与安全策略三个标签页', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  assert.match(source, /命令工作台/)
  assert.match(source, /连接管理/)
  assert.match(source, /安全策略/)
  assert.match(source, /只读模式/)
  assert.match(source, /高危命令黑名单/)
  assert.match(source, /命令白名单/)
  // 连接编辑表单必须有只读开关：此前两页互相踢皮球，用户找不到改只读的入口。
  assert.match(source, /setDraft\('readOnly', e\.target\.checked\)/)
  assert.match(source, /setDraft\('tls', e\.target\.checked\)/)
  // 数据库类型选择：顶部选择器 + 连接表单类型下拉，类型驱动 tab 与连接过滤。
  assert.match(source, /DB_TYPE_OPTIONS/)
  assert.match(source, /数据库类型/)
  assert.match(source, /setDbType\(e\.target\.value\)/)
  assert.match(source, /typedConnections/)
  assert.match(source, /setDraft\('type', e\.target\.value\)/)
  // 回归：activeId 初始为空，必须先算 effectiveActiveId 再取 active，
  // 否则 connection 传 undefined，连接 readOnly 丢失、写开关永远提示「连接只读」。
  assert.match(source, /const effectiveActiveId = typedConnections\.some\(\(c\) => c\.id === activeId\)/)
  assert.match(source, /const active = typedConnections\.find\(\(c\) => c\.id === effectiveActiveId\)/)
})

test('键值浏览提供左侧键树、右侧值视图与安全开关', () => {
  const { exports } = loadBundle()
  assert.equal(typeof exports.KeyBrowser, 'function')
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  assert.match(source, /tabButton\('browser', '键值浏览'\)/)
  const body = functionBody(source, 'KeyBrowser')
  assert.match(body, /\/key-browser\/keys/)
  assert.match(body, /\/key-browser\/detail/)
  assert.match(body, /\/key-browser\/write/)
  assert.match(body, /groupKeys|tree\.map/)
  assert.match(body, /writeEnabled/)
  assert.match(body, /react\.useState\(false\)/)
  assert.match(body, /确认删除/)
  // 写开关二次确认：勾选只进入确认态，必须点「确认开启」才真正放开写权限。
  assert.match(body, /confirmWriteEnable/)
  assert.match(body, /if \(e\.target\.checked\) setConfirmWriteEnable\(true\)/)
  assert.match(body, /确认开启编辑\/删除/)
  assert.match(body, /setWriteEnabled\(true\)/)
  // 未开启写权限时按钮隐藏（不渲染），只显示开启路径提示。
  assert.match(body, /writeBlockReason/)
  assert.match(body, /canWrite \? h\(react\.Fragment, null,/)
  assert.match(body, /smallButton\('编辑', \(\) => setEditMode\(true\), writing \|\| editMode/)
  // 确认开启时联动把只读连接切为可写（一步到位）。
  assert.match(body, /makeWritable\(connectionId\)/)
  assert.match(body, /连接当前只读，将一并切换为可写/)
  assert.match(body, /allowWrite: true/)
  assert.match(body, /conn\?\.readOnly === false/)
  // SCAN 游标翻页：上一页/下一页按钮 + 游标栈，不用数字偏移。
  assert.match(body, /cursor: nextCursor/)
  assert.match(body, /nextCursor/)
  assert.match(body, /cursorStack/)
  assert.match(body, /下一页/)
  assert.match(body, /上一页/)
})

test('界面包含命令执行、历史与四种结果格式', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  assert.match(source, /\/execute/)
  assert.match(source, /历史命令/)
  assert.match(source, /十六进制/)
  assert.match(source, /resultMode/)
  assert.match(source, /'raw', 'json', 'table', 'hex'/)
})

test('界面提供命令联想与语法预检，语法错误时禁止执行', () => {
  const { exports } = loadBundle()
  assert.equal(typeof exports.checkSyntax, 'function')
  assert.equal(typeof exports.suggestCommands, 'function')
  const catalog = [
    { name: 'GET', minArgs: 1, maxArgs: 1, hint: 'GET key', group: 'string' },
    { name: 'GETRANGE', minArgs: 3, maxArgs: 3, hint: 'GETRANGE key start end', group: 'string' },
  ]
  assert.equal(exports.checkSyntax('GET k', catalog).ok, true)
  assert.equal(exports.checkSyntax('GET', catalog).ok, false)
  assert.deepEqual(exports.suggestCommands('GET', catalog).map((c) => c.name), ['GETRANGE'])
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  assert.match(source, /\/commands/)
  assert.match(source, /语法检查/)
  assert.match(source, /catalog\.length > 0 && !syntax\.ok/)
})

test('联想候选点击走 onClick 填充，mousedown 只阻止失焦，并支持键盘上下选择', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  const body = functionBody(source, 'MdbSection')
  // 曾经把 applySuggestion 放在 onMouseDown：宿主 webview 下 mousedown 阶段
  // 立即重渲染会让部分行点击失效（只有最后一行能填充）。填充必须走 click。
  assert.match(body, /onMouseDown: \(e\) => e\.preventDefault\(\)/)
  assert.match(body, /onClick: \(\) => applySuggestion\(item\)/)
  // applySuggestion 只做填充，不在 mousedown 里调用
  assert.match(body, /const applySuggestion = \(item\) => \{/)
  // 键盘 ↑↓ 高亮 + 回车补全
  assert.match(body, /e\.key === 'ArrowDown'/)
  assert.match(body, /e\.key === 'ArrowUp'/)
  assert.match(body, /suggestIndex/)
})

test('工作台打开即渲染，不因等待测量而自我阻塞', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  const body = functionBody(source, 'WorkbenchOverlay')
  // 曾经写成 `if (!open || !box) return null`：组件在量到轨道前不渲染，
  // ref 永不挂载，测量 effect 拿不到节点就退出，box 永远为空 —— 面板永不出现。
  assert.doesNotMatch(body, /if \(!open \|\| !box\)/)
  assert.match(body, /if \(!open\) return null/)
})

test('工作台为右侧抽屉，关闭按钮独立在头部不与状态文字重叠', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  // 向宿主申请右栏轨道：中心列自动让位，轨道宽度由宿主求解。
  assert.match(source, /openRightbar\(true, fullscreen\)/)
  assert.match(source, /closeRightbar\(\)/)
  // 面板尺寸取自宿主右栏列的实际渲染盒，拖动左侧栏时随栅格重算对齐。
  assert.match(source, /\[data-rightbar-col\]/)
  assert.match(source, /ResizeObserver/)
  // 关闭按钮在头部 flex 行内，用 marginLeft:'auto' 推到最右，不再 absolute 覆盖状态文字。
  assert.match(source, /marginLeft: 'auto', width: 28, height: 28/)
  assert.doesNotMatch(source, /position: 'absolute', top: 10, right: 12/)
})

test('全屏按钮可铺满视口，并与退出全屏互相切换', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  const body = functionBody(source, 'WorkbenchOverlay')
  // 全屏态由 React state 驱动，几何铺满视口。
  assert.match(body, /const \[fullscreen, setFullscreen\] = react\.useState\(false\)/)
  assert.match(body, /position: 'fixed', left: 0, top: 0, width: '100vw', height: '100vh'/)
  // 头部提供全屏/退出全屏两个图标按钮，与关闭按钮并列。
  assert.match(body, /'aria-label': fullscreen \? '退出全屏' : '全屏'/)
  assert.match(body, /fullscreen \? '⤡' : '⤢'/)
  assert.match(body, /onClick: \(\) => setFullscreen\(\(prev\) => !prev\)/)
})

test('选中态按钮在深色主题下可读，不用 button-primary-fill', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  // 深色主题下 button-primary-fill 解析为近白色，而 label-on-color 同为纯白，
  // 两者相撞会让选中态按钮变成白底白字、完全看不见。
  assert.doesNotMatch(source, /--dsw-alias-button-primary-fill/)
  assert.match(source, /--dsw-alias-state-business-primary/)
})

test('界面展示服务器信息，含当前连接数与最大连接数', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  assert.match(source, /\/server-info/)
  assert.match(source, /当前连接数/)
  assert.match(source, /最大连接数/)
  assert.match(source, /命中率/)
})

test('连接管理支持新增、编辑、删除与测试', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  assert.match(source, /新增连接/)
  assert.match(source, /删除/)
  assert.match(source, /\/save-connections/)
})

/** 提取某个组件的完整函数体（花括号配平），只在该范围内检查 Hook 顺序。 */
function functionBody(source, name) {
  const start = source.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `应存在函数 ${name}`)
  const open = source.indexOf('{', start)
  let depth = 0
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++
    else if (source[i] === '}') {
      depth--
      if (depth === 0) return source.slice(start, i + 1)
    }
  }
  return source.slice(start)
}

for (const name of ['MdbSection', 'KeyBrowser', 'SidebarEntry', 'WorkbenchOverlay']) {
  test(`${name} 的 Hook 都在提前 return 之前声明`, () => {
    const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
    const body = functionBody(source, name)
    // 只认组件顶层的提前 return（缩进 6 空格）。useEffect 回调内部的
    // `return () => {...}` 是清理函数，缩进更深，不能算作提前 return。
    const lines = body.split('\n')
    let firstReturn = -1
    for (let i = 0; i < lines.length; i++) {
      if (/^ {6}(if \([^)]*\) )?return\b/.test(lines[i])) { firstReturn = i; break }
    }
    const lastHook = Math.max(body.lastIndexOf('react.useState('), body.lastIndexOf('react.useEffect('), body.lastIndexOf('react.useCallback('))
    assert.ok(lastHook > 0, '应存在 Hook')
    assert.ok(firstReturn >= 0, '应存在组件级提前 return')
    // Hook 必须全部在提前 return 之前
    const hookLine = body.slice(0, lastHook).split('\n').length - 1
    assert.ok(hookLine < firstReturn, `Hook 必须全部在提前 return 之前（hook 在第 ${hookLine} 行，return 在第 ${firstReturn} 行）`)
  })
}

/* ---------------- 连接目录（任意层级） ---------------- */

test('目录树：任意层级构建、祖先补齐与连接计数', () => {
  const { exports } = loadBundle()
  assert.deepEqual([...exports.expandFolderPaths(['a/b/c'])], ['a', 'a/b', 'a/b/c'])
  const tree = exports.buildFolderTree(
    ['svc', 'svc/prod', 'svc/prod/db'],
    ['svc/prod', 'svc/prod/db', 'svc/prod/db'],
  )
  assert.equal(tree.length, 1)
  assert.equal(tree[0].path, 'svc')
  assert.equal(tree[0].direct, 0)
  assert.equal(tree[0].total, 3)
  const prod = tree[0].children[0]
  assert.equal(prod.path, 'svc/prod')
  assert.equal(prod.direct, 1)
  assert.equal(prod.total, 3)
  assert.equal(prod.children[0].path, 'svc/prod/db')
  assert.equal(prod.children[0].total, 2)
})

test('目录树：未登记的目录由连接 group 兜底补全', () => {
  const { exports } = loadBundle()
  const tree = exports.buildFolderTree([], ['x/y'])
  assert.equal(tree[0].path, 'x')
  assert.equal(tree[0].children[0].path, 'x/y')
  assert.equal(tree[0].total, 1)
  assert.equal(exports.folderParent('x/y'), 'x')
  assert.deepEqual([...exports.folderAncestors('x/y')], ['x', 'x/y'])
})

test('目录名校验：允许多层，拒绝 . / .. 与超长段', () => {
  const { exports } = loadBundle()
  assert.equal(exports.normalizeFolderPath(' svc / prod '), 'svc/prod')
  assert.throws(() => exports.normalizeFolderPath('a/../b'), /\.\./)
  assert.throws(() => exports.normalizeFolderPath('x'.repeat(41)), /40/)
})

test('连接管理界面提供多层目录树与目录内新建连接', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  for (const text of ['新建子目录', '在此新建连接', '查看全部', '所在目录', '确认删除', '新建目录']) {
    assert.match(source, new RegExp(text))
  }
  assert.match(source, /buildFolderTree\(folders/)
  assert.match(source, /folderAncestors\(/)
  // 回归：新增草稿的 editing 是对象（id 为空串），必须按 id 判断新增/编辑，
  // 否则会走更新分支匹配不到连接，提示保存成功但什么都不写入。
  assert.match(source, /const isNew = !editing\?\.id/)
})

test('连接选择器按目录树展示，键值浏览/命令工作台/安全策略共用同一组件', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  assert.match(source, /function ConnectionPicker\(props\)/)
  // 三处入口都用同一个选择器，目录改名/移动后一起重渲染。
  const usages = source.match(/h\(ConnectionPicker, \{/g) ?? []
  assert.ok(usages.length >= 3, `应有 3 处以上使用 ConnectionPicker，实际 ${usages.length}`)
  assert.match(source, /onSelectConnection/)
  assert.match(source, /根目录'/)
})

test('连接选择器：选中值分「路径 + 名称」两段展示，便于确认选的是哪个连接', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  assert.match(source, /key: 'path'/)
  assert.match(source, /key: 'name'/)
  // 目录路径淡显、名称加粗；完整路径同时挂在 title 上，悬停可见。
  assert.match(source, /title: selected \? connectionLabel\(selected\) : ''/)
})

test('跨窗口同步：连接/目录轮询刷新，数据不变时不换引用', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  assert.match(source, /JSON\.stringify\(prev\) === JSON\.stringify\(list\) \? prev : list/)
  assert.match(source, /setInterval\(tick, 8000\)/)
  assert.match(source, /addEventListener\('focus', tick\)/)
  assert.match(source, /addEventListener\('visibilitychange', tick\)/)
  // 目录被别处删除后，选中目录回退到最近的现存祖先。
  assert.match(source, /known\.has\(folderScope\)/)
})

test('切标签页触发重读，且 0 连接时显示空状态而不是复活默认连接', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  assert.match(source, /useEffect\(\(\) => \{ void reload\(\) \}, \[tab, reload\]\)/)
  assert.match(source, /暂无连接，点击「在此新建连接」/)
})

test('删除连接需两步确认，避免手滑直接改配置', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  assert.match(source, /confirmDeleteId/)
  assert.match(source, /confirmDeleteId === c\.id \? '确认删除' : '删除'/)
  assert.match(source, /再次点击「确认删除」将删除连接/)
  // 切换标签页/选中项/编辑时撤销待确认状态。
  assert.match(source, /setConfirmDeleteId\(''\) \}, \[tab, effectiveActiveId, editing\]/)
})

test('树箭头：折叠朝右、展开朝下，叶子节点仅留等宽占位', () => {
  const handoffs = []
  const sandbox = {
    console,
    window: { __ModuleLoader__: { load: (handoff) => handoffs.push(handoff) } },
  }
  sandbox.window.window = sandbox.window
  vm.createContext(sandbox)
  vm.runInContext(fs.readFileSync(CLIENT_BUNDLE, 'utf8'), sandbox)
  const exports = handoffs[0].factory(() => ({
    createElement: (type, props, ...children) => ({ type, props, children }),
  }))
  const triangleOf = (props) => exports.TreeChevron(props).children[0].props.style
  const collapsed = triangleOf({ open: false, expandable: true })
  const expanded = triangleOf({ open: true, expandable: true })
  const leaf = triangleOf({ expandable: false })
  assert.equal(collapsed.borderLeft, '6px solid currentColor')
  assert.equal(collapsed.borderTop, '5px solid transparent')
  assert.equal(expanded.borderTop, '6px solid currentColor')
  assert.equal(expanded.borderLeft, '5px solid transparent')
  assert.equal(leaf.width, 3)
  assert.equal(leaf.background, 'currentColor')
})

test('连接树、连接下拉与键树统一使用 DBeaver 风格展开箭头', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  const usages = source.match(/h\(TreeChevron, \{/g) ?? []
  assert.ok(usages.length >= 6, `应覆盖三棵树的目录/根目录/叶子节点，实际 ${usages.length} 处`)
  // 直挂连接也算可展开内容，空目录的箭头仍能正确折叠。
  assert.match(source, /const expandable = node\.children\.length > 0 \|\| directConns\.length > 0/)
  assert.match(source, /rootOpen && rootConnections\.length > 0/)
  assert.doesNotMatch(source, /isCollapsed \? '▸' : '▾'/)
  assert.doesNotMatch(source, /open \? '▾' : '▸'/)
})

test('键树叶子在键名后显示 string/hash/set 类型标签', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  assert.match(source, /node\.redisType && node\.redisType !== 'none'/)
  assert.match(source, /title: `类型：\$\{node\.redisType\}`/)
  // 标签只在叶子节点渲染，目录行不加，避免层级混乱。
  assert.equal((source.match(/node\.redisType && node\.redisType !== 'none'/g) ?? []).length, 1)
})

test('JSON 视图把 JSON 文本字符串缩进格式化，不二次转义成字符串', () => {
  const { exports } = loadBundle()
  const jsonText = '{"id":25,"name":"测试用户","items":[1,2]}'
  const out = exports.formatValue(jsonText, 'json')
  assert.ok(out.startsWith('{'), '不应以引号开头')
  assert.match(out, /\n  "id": 25/)
  assert.match(out, /\n  "items": \[\n    1,\n    2\n  \]/)
  assert.deepEqual(JSON.parse(out), JSON.parse(jsonText))
  // 非 JSON 文本保持原文，不能显示成 "普通文本"。
  assert.equal(exports.formatValue('普通文本', 'json'), '普通文本')
  // 已经是对象的场景仍然缩进。
  assert.match(exports.formatValue({ a: 1 }, 'json'), /"a": 1/)
})

test('表格视图把 JSON 文本字符串解析成字段/值表', () => {
  const { exports } = loadBundle()
  const out = exports.formatValue('{"id":25,"name":"测试用户"}', 'table')
  assert.match(out, /字段/)
  assert.match(out, /值/)
  assert.match(out, /id\s+25/)
  assert.match(out, /name\s+测试用户/)
  assert.equal(exports.formatValue('普通文本', 'table'), '普通文本')
})

test('键值浏览的键树与详情之间有可拖拽分隔条', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  assert.match(source, /const \[treeWidth, setTreeWidth\] = react\.useState\(0\)/)
  assert.match(source, /role: 'separator'/)
  assert.match(source, /onPointerDown: startResize/)
  assert.match(source, /gridTemplateColumns: treeWidth > 0\s*\? `\$\{treeWidth\}px 6px minmax\(0, 1fr\)`/)
  assert.match(source, /onDoubleClick: \(\) => setTreeWidth\(0\)/)
})

test('Hook 依赖里的 effectiveActiveId 必须在其声明之后（防 TDZ 崩溃）', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  const decl = source.indexOf('const effectiveActiveId =')
  const confirmEffect = source.indexOf('[tab, effectiveActiveId, editing]')
  const infoEffect = source.indexOf('[state.status, effectiveActiveId, refreshInfo]')
  assert.ok(decl > 0, '应声明 effectiveActiveId')
  assert.ok(confirmEffect > decl, '待确认删除的 effect 必须在 effectiveActiveId 声明之后')
  assert.ok(infoEffect > decl, '服务器信息 effect 必须在 effectiveActiveId 声明之后')
})

test('连接字段转换：host/username 原样保留，只有 number 字段转数字', () => {
  const { exports } = loadBundle()
  const fields = exports.CONNECTION_FIELDS
  const errors = []
  const notify = (kind, text) => errors.push({ kind, text })
  // 返回值来自 vm 沙箱，跨上下文的原型与宿主不同，deepStrictEqual 会误判；统一走 JSON 比较。
  const coerce = (key, value) => JSON.parse(JSON.stringify(exports.coerceConnectionField(key, value, fields, notify)))

  // 回归：IP / 主机名 / localhost / ACL 用户名都含点或字母，绝不能被 Number() 吞掉。
  assert.deepEqual(coerce('host', '192.194.222.136'), { ok: true, value: '192.194.222.136' })
  assert.deepEqual(coerce('host', '127.0.0.1'), { ok: true, value: '127.0.0.1' })
  assert.deepEqual(coerce('host', 'localhost'), { ok: true, value: 'localhost' })
  assert.deepEqual(coerce('host', 'redis-prod.internal'), { ok: true, value: 'redis-prod.internal' })
  assert.deepEqual(coerce('username', 'admin'), { ok: true, value: 'admin' })
  assert.equal(errors.length, 0, '字符串字段不应产生「必须是数字」报错')

  // 数字字段照旧转换。
  assert.deepEqual(coerce('port', '6379'), { ok: true, value: 6379 })
  assert.deepEqual(coerce('db', '10'), { ok: true, value: 10 })
  assert.deepEqual(coerce('connectTimeout', '5000'), { ok: true, value: 5000 })
  assert.deepEqual(coerce('maxRetriesPerRequest', '1'), { ok: true, value: 1 })

  // 数字字段填非数字仍然拦截，且报错用中文 label。
  assert.deepEqual(coerce('port', '6379x'), { ok: false })
  assert.deepEqual(errors, [{ kind: 'error', text: '「端口」必须是数字' }])
})
