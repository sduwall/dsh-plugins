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
  // 侧边栏入口展示名用中性的「数据工作台」，不再绑定具体数据库类型（未来可扩展 ES/Kafka）。
  assert.equal(registered.find((r) => r.name === 'sidebar.footer.action')?.label(), '数据工作台')
})

test('入口与抽屉标题统一为「数据工作台」，不再写死 Redis 客户端', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  assert.equal((source.match(/数据工作台/g) || []).length >= 3, true, '入口 label、抽屉标题、slot label 三处均使用新名')
  assert.doesNotMatch(source, /'Redis 客户端'|"Redis 客户端"/, '不应残留旧的 Redis 客户端展示文案')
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
  // 根目录也要能建子目录：根目录行带独立的「＋」按钮，parent 固定为空串。
  assert.match(source, /在根目录下新建子目录/)
  assert.match(source, /startNewFolder\(''\)/)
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
  // 转义符号可配置：默认 []{}，可编辑并持久化，无需改代码即可支持别的符号。
  assert.match(body, /按字面匹配的符号/)
  assert.match(body, /onSaveEscapeChars/)
  assert.match(body, /DEFAULT_ESCAPE_CHARS/)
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
  // 累加式「加载更多」：逐步展示后面的页，已加载的键不被替换掉。
  assert.match(body, /加载更多/)
  assert.match(body, /loadKeys\(pattern, next, true\)/)
})

test('mergeKeyTrees 跨页归并键树：folder 合并、key 去重、排序稳定', () => {
  const { exports } = loadBundle()
  const a = [
    { type: 'folder', label: 'artifact', path: 'artifact', children: [
      { type: 'key', label: 'artifact:a', key: 'artifact:a' },
    ] },
    { type: 'key', label: 'plain', key: 'plain' },
  ]
  const b = [
    { type: 'folder', label: 'artifact', path: 'artifact', children: [
      { type: 'key', label: 'artifact:a', key: 'artifact:a' }, // 重复键
      { type: 'key', label: 'artifact:b', key: 'artifact:b' },
    ] },
    { type: 'folder', label: 'demo', path: 'demo', children: [
      { type: 'key', label: 'demo:x', key: 'demo:x' },
    ] },
  ]
  const merged = JSON.parse(JSON.stringify(exports.mergeKeyTrees(a, b)))
  assert.deepEqual(merged.map((n) => n.path ?? n.key), ['artifact', 'demo', 'plain'])
  const artifact = merged.find((n) => n.path === 'artifact')
  assert.deepEqual(artifact.children.map((n) => n.key), ['artifact:a', 'artifact:b'])
  // 不修改入参
  assert.equal(a[0].children.length, 1)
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

test('命令历史配置归一化：默认值、字符串数字、边界裁剪与截断开关', () => {
  const { exports } = loadBundle()
  const norm = (input) => JSON.parse(JSON.stringify(exports.normalizeHistoryConfig(input)))
  assert.deepEqual(norm(undefined), { limit: 20, truncate: true, resultLimit: 8192 })
  assert.deepEqual(norm({ limit: '5', resultLimit: '2048', truncate: false }),
    { limit: 5, truncate: false, resultLimit: 2048 })
  assert.deepEqual(norm({ limit: 0, resultLimit: 1 }),
    { limit: 1, truncate: true, resultLimit: 512 })
  assert.deepEqual(norm({ limit: 9999, resultLimit: 99999999 }),
    { limit: 200, truncate: true, resultLimit: 1024 * 1024 })
})

test('命令历史 UTF-8 字节计数与截断：中文/emoji 不会截成半个字', () => {
  const { exports } = loadBundle()
  assert.equal(exports.utf8ByteLength('abc'), 3)
  assert.equal(exports.utf8ByteLength('中文'), 6)
  assert.equal(exports.utf8ByteLength('😀'), 4)
  const plain = JSON.parse(JSON.stringify(exports.truncateHistoryResult('hello world', { resultLimit: 512 })))
  assert.deepEqual(plain, { text: 'hello world', bytes: 11, truncated: false })
  // 默认上限 8192 字节，用 3000 个中文（9000 字节）触发截断。
  const cut = JSON.parse(JSON.stringify(exports.truncateHistoryResult('中'.repeat(3000), {})))
  assert.equal(cut.truncated, true)
  assert.equal(cut.bytes, 9000)
  // 8192 字节正好容纳 2730 个中文（8190 字节），第 2731 个会被截掉。
  assert.ok(cut.text.startsWith('中'.repeat(2730)))
  assert.match(cut.text, /已截断：原 9000 字节，上限 8192 字节/)
  const noCut = JSON.parse(JSON.stringify(exports.truncateHistoryResult('中'.repeat(3000), { truncate: false })))
  assert.equal(noCut.text, '中'.repeat(3000))
  assert.equal(noCut.truncated, false)
})

test('命令历史按命令聚合并累加次数，保留每次时间与结果，超限暂不裁剪', () => {
  const { exports } = loadBundle()
  const cfg = { limit: 2, truncate: true, resultLimit: 8192 }
  const raw = []
  let h = JSON.parse(JSON.stringify(exports.buildCommandHistory(raw,
    { command: 'GET foo', at: '2026-12-08T10:00:00.000Z', ok: true, elapsedMs: 12, result: 'v1' }, cfg)))
  h = JSON.parse(JSON.stringify(exports.buildCommandHistory(h,
    { command: 'GET foo', at: '2026-12-08T10:01:00.000Z', ok: false, elapsedMs: 8, result: 'ERR unknown' }, cfg)))
  assert.equal(h.length, 1)
  assert.equal(h[0].command, 'GET foo')
  assert.equal(h[0].count, 2)
  assert.equal(h[0].runs.length, 2)
  assert.equal(h[0].runs[0].at, '2026-12-08T10:01:00.000Z')
  assert.equal(h[0].runs[0].ok, false)
  assert.equal(h[0].runs[0].result, 'ERR unknown')
  assert.equal(h[0].runs[1].at, '2026-12-08T10:00:00.000Z')
  assert.equal(h[0].lastAt, '2026-12-08T10:01:00.000Z')
  h = JSON.parse(JSON.stringify(exports.buildCommandHistory(h,
    { command: 'PING', at: '2026-12-08T10:02:00.000Z', ok: true, elapsedMs: 1, result: 'PONG' }, cfg)))
  h = JSON.parse(JSON.stringify(exports.buildCommandHistory(h,
    { command: 'DBSIZE', at: '2026-12-08T10:03:00.000Z', ok: true, elapsedMs: 2, result: '10' }, cfg)))
  assert.deepEqual(h.map((item) => item.command), ['DBSIZE', 'PING', 'GET foo'])
  assert.equal(h.length, 3, '聚合不裁剪，超限状态保留供 UI 提示')
  // 不改入参
  assert.deepEqual(raw, [])
})

test('trimHistoryToLimit 只在下次执行时删列表末尾（最早执行）的命令', () => {
  const { exports } = loadBundle()
  const cfg = { limit: 2 }
  const history = [
    { command: 'C', count: 1, lastAt: '2026-12-08T10:03:00.000Z', runs: [] },
    { command: 'B', count: 1, lastAt: '2026-12-08T10:02:00.000Z', runs: [] },
    { command: 'A', count: 1, lastAt: '2026-12-08T10:01:00.000Z', runs: [] },
  ]
  const result = JSON.parse(JSON.stringify(exports.trimHistoryToLimit(history, cfg)))
  assert.deepEqual(result.history.map((i) => i.command), ['C', 'B'], '删末尾最早执行的 A')
  assert.deepEqual(result.removed, ['A'])
  assert.equal(history.length, 3, '不改入参')
  // 未超限不删
  const within = JSON.parse(JSON.stringify(exports.trimHistoryToLimit(history.slice(0, 2), cfg)))
  assert.deepEqual(within, { history: history.slice(0, 2), removed: [] })
  // 时间戳相同时按列表顺序，删末尾那条
  const tied = [
    { command: 'X', lastAt: 't', runs: [] },
    { command: 'Y', lastAt: 't', runs: [] },
    { command: 'Z', lastAt: 't', runs: [] },
  ]
  const tiedResult = JSON.parse(JSON.stringify(exports.trimHistoryToLimit(tied, cfg)))
  assert.deepEqual(tiedResult.history.map((i) => i.command), ['X', 'Y'])
  assert.deepEqual(tiedResult.removed, ['Z'])
})

test('命令历史删除：单次执行 count 减一、删整条命令、清空全部', () => {
  const { exports } = loadBundle()
  const { buildCommandHistory, removeHistoryEntry } = exports
  const cfg = { limit: 20, truncate: true, resultLimit: 8192 }
  let h = buildCommandHistory([], { command: 'GET foo', at: 't1', ok: true, result: 'a' }, cfg)
  h = buildCommandHistory(h, { command: 'GET foo', at: 't2', ok: true, result: 'b' }, cfg)
  h = buildCommandHistory(h, { command: 'PING', at: 't3', ok: true, result: 'PONG' }, cfg)
  const one = JSON.parse(JSON.stringify(removeHistoryEntry(h, { command: 'GET foo', at: 't2' })))
  assert.equal(one.find((i) => i.command === 'GET foo').count, 1)
  assert.deepEqual(one.find((i) => i.command === 'GET foo').runs.map((r) => r.at), ['t1'])
  const whole = JSON.parse(JSON.stringify(removeHistoryEntry(h, { command: 'GET foo' })))
  assert.deepEqual(whole.map((i) => i.command), ['PING'])
  assert.deepEqual(JSON.parse(JSON.stringify(removeHistoryEntry(h, { all: true }))), [])
  assert.equal(h.length, 2, '3 次执行聚合成 2 条命令，删除不改入参')
  assert.equal(h.find((i) => i.command === 'GET foo').count, 2)
})

test('历史时间格式稳定为 MM-DD HH:mm:ss', () => {
  const { exports } = loadBundle()
  assert.equal(exports.formatHistoryTime('2026-12-08T10:03:04.000Z'), '12-08 18:03:04')
  assert.equal(exports.formatHistoryTime(undefined), '')
})

test('命令工作台历史 UI 提供逐行列表、结果查看、删除与三项配置', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  assert.match(source, /HISTORY_STORAGE_KEY/)
  assert.match(source, /HISTORY_CONFIG_KEY/)
  assert.match(source, /保存设置/)
  assert.match(source, /执行结果上限/)
  assert.match(source, /超过上限时截断/)
  assert.match(source, /字节 \/ 次/)
  assert.match(source, /不是所有历史共用的总量/)
  assert.match(source, /确认清空/)
  assert.match(source, /查看结果/)
  assert.match(source, /展开\(\$\{runs\.length\}\)/)
  assert.match(source, /×\$\{item\.count \?\? runs\.length\}/)
  assert.match(source, /deleteHistoryRun/)
  assert.match(source, /deleteHistoryCommand/)
})

test('copyTextToClipboard 优先 Clipboard API，失败降级 textarea + execCommand', async () => {
  const { exports } = loadBundle()
  const copy = exports.copyTextToClipboard

  // 主路径：Clipboard API 可用
  const written = []
  const ok1 = await copy('hello', { navigator: { clipboard: { writeText: async (t) => written.push(t) } } })
  assert.equal(ok1, true)
  assert.deepEqual(written, ['hello'])

  // Clipboard API 抛错时降级：textarea 写入 document.body 后 execCommand 复制，再清理
  const appended = []
  const removed = []
  let selected = ''
  let copied = ''
  const area = {
    value: '', style: {},
    setAttribute() {},
    select() { selected = this.value },
    setSelectionRange() {},
  }
  const doc = {
    createElement: () => area,
    body: {
      appendChild: (node) => appended.push(node),
      removeChild: (node) => removed.push(node),
    },
    execCommand: (cmd) => { copied = cmd === 'copy' ? area.value : ''; return true },
  }
  const ok2 = await copy('中文值', {
    navigator: { clipboard: { writeText: async () => { throw new Error('denied') } } },
    document: doc,
  })
  assert.equal(ok2, true)
  assert.equal(selected, '中文值')
  assert.equal(copied, '中文值')
  assert.equal(appended.length, 1)
  assert.equal(removed.length, 1, '降级节点必须清理，避免 DOM 泄漏')

  // 两条路径都失败时返回 false，不抛异常
  const ok3 = await copy('x', {
    navigator: { clipboard: { writeText: async () => { throw new Error('denied') } } },
    document: { createElement: () => { throw new Error('no dom') } },
  })
  assert.equal(ok3, false)
})

test('三处复制按钮：命令结果、键名、键值都提供复制入口', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  assert.match(source, /复制结果/)
  assert.match(source, /复制键名/)
  assert.match(source, /复制值/)
  assert.match(source, /copyCommandResult/)
  assert.match(source, /copySelectedKey/)
  assert.match(source, /copySelectedValue/)
  assert.match(source, /execCommand\?\.\('copy'\)/)
})

test('历史超限提示：暂缓删除，提示用户自行清理后再下次执行自动删最早', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  assert.match(source, /超过保留上限/)
  assert.match(source, /将自动删除最早执行的命令/)
  assert.match(source, /历史超出上限，已自动删除最早的命令/)
})

test('命令输入框自动扩展高度计算：下限、按内容增高、上限封顶、非法值兜底', () => {
  const { exports } = loadBundle()
  assert.equal(exports.COMMAND_INPUT_MIN_HEIGHT, 34)
  assert.equal(exports.COMMAND_INPUT_MAX_HEIGHT, 176)
  assert.equal(exports.autoGrowHeight(20), 34, '低于下限取 min')
  assert.equal(exports.autoGrowHeight(34), 34)
  assert.equal(exports.autoGrowHeight(90), 90, '区间内按内容高度')
  assert.equal(exports.autoGrowHeight(300), 176, '超过上限封顶，交由内部滚动')
  assert.equal(exports.autoGrowHeight(undefined), 34, '非法值兜底为 min')
  assert.equal(exports.autoGrowHeight(80, 40, 60), 60, '自定义上下限')
})

test('命令输入框为自动扩展 textarea，Enter 换行、执行走按钮', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  // onCommandKeyDown 是组件内箭头函数，用起止锚点截取其片段
  const kStart = source.indexOf('const onCommandKeyDown = (e) => {')
  const kEnd = source.indexOf('\n      const startNew = ', kStart)
  assert.ok(kStart >= 0 && kEnd > kStart, '应存在 onCommandKeyDown 处理函数')
  const keydown = source.slice(kStart, kEnd)
  // 输入框换成 textarea 并挂 ref 自动增高
  assert.match(source, /h\('textarea', \{/)
  assert.match(source, /ref: commandRef/)
  assert.match(source, /el\.style\.height = '\$?\{?auto/)
  assert.match(source, /COMMAND_INPUT_MIN_HEIGHT/)
  assert.match(source, /COMMAND_INPUT_MAX_HEIGHT/)
  // Enter 只换行，不再 void runCommand()（该方法只在「执行」按钮的 onClick 里）
  assert.match(keydown, /e\.key === 'Enter'/)
  assert.doesNotMatch(keydown, /void runCommand\(\)/)
  assert.match(source, /点「执行」运行/)
  // Enter 在有高亮候选时确认补全，没有高亮时补全第一条；输入已是完整命令则只换行
  assert.match(keydown, /suggestIndex >= 0/)
  assert.match(keydown, /isExactCommand\(command, catalog\)/)
  assert.match(keydown, /applySuggestion\(picked\)/)
  assert.match(keydown, /e\.preventDefault\(\)/)
  // Shift+Enter 强制换行
  assert.match(keydown, /e\.shiftKey/)
})

test('isExactCommand 区分「已敲完整命令」与「只敲了前缀」', () => {
  const { exports } = loadBundle()
  const catalog = [{ name: 'GET' }, { name: 'GETRANGE' }, { name: 'SET' }]
  assert.equal(exports.isExactCommand('GET', catalog), true, 'GET 是完整命令')
  assert.equal(exports.isExactCommand('get', catalog), true, '大小写不敏感')
  assert.equal(exports.isExactCommand('GE', catalog), false, 'GE 只是前缀')
  assert.equal(exports.isExactCommand('GET mykey', catalog), false, '含空格不是命令名')
  assert.equal(exports.isExactCommand('', catalog), false)
  assert.equal(exports.isExactCommand('GET', []), false, '目录为空时不算精确匹配')
})

test('键浏览渐进扫描：停止/继续按钮、累计进度、触顶收窄提示', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  // 停止/继续控制与扫描状态
  assert.match(source, /停止扫描/)
  assert.match(source, /继续扫描/)
  assert.match(source, /scanStopRef/)
  assert.match(source, /autoContinue/)
  assert.match(source, /scanStatus/)
  // 跨批累计进度由服务端回显 totals，前端本地 ref 兜底
  assert.match(source, /scannedTotal: carry\.scannedKeys/)
  assert.match(source, /value\.totals/)
  assert.match(source, /累计扫描 \$\{scanTotals\.scannedKeys\} 个键/)
  // 触顶收窄
  assert.match(source, /value\.limitReached/)
  assert.match(source, /达到扫描上限。请收窄匹配模式再试/)
  // 浏览模式仍保留手动翻页
  assert.match(source, /本批次未匹配到键，但后面还有数据/)
})

test('扫描间隔归一化：默认/下限 300ms、脏值回落、只能调慢（300–2000ms）', () => {
  const { exports } = loadBundle()
  assert.equal(exports.DEFAULT_SCAN_INTERVAL_MS, 300)
  // 下限等于默认值：用户只能调慢、不能调快，更强生产保护
  assert.deepEqual(JSON.parse(JSON.stringify(exports.SCAN_INTERVAL_RANGE)), { min: 300, max: 2000 })
  assert.equal(exports.normalizeScanInterval(undefined), 300)
  assert.equal(exports.normalizeScanInterval(null), 300)
  assert.equal(exports.normalizeScanInterval('abc'), 300, '脏值回落到默认')
  assert.equal(exports.normalizeScanInterval(''), 300)
  assert.equal(exports.normalizeScanInterval('500'), 500, '范围内的字符串数字可解析')
  assert.equal(exports.normalizeScanInterval(500.6), 501, '范围内四舍五入')
  // 生产保护：低于 300 的值（含 0/负数）全部夹到下限 300，杜绝紧密循环打爆 Redis
  assert.equal(exports.normalizeScanInterval(0), 300)
  assert.equal(exports.normalizeScanInterval(-100), 300)
  assert.equal(exports.normalizeScanInterval('1'), 300)
  assert.equal(exports.normalizeScanInterval('120'), 300, '低于下限夹到 300，不能调快')
  // 超大值夹到上限，避免误填导致扫描慢到不可用
  assert.equal(exports.normalizeScanInterval(99999), 2000)
})

test('扫描间隔非法判定：负数/0/超范围/非数字需纠正，空值与范围内合法', () => {
  const { exports } = loadBundle()
  const outcome = (input) => JSON.parse(JSON.stringify(exports.scanIntervalOutcome(input)))
  // 合法
  assert.deepEqual(outcome('300'), { value: 300, invalid: false })
  assert.deepEqual(outcome('500'), { value: 500, invalid: false })
  assert.deepEqual(outcome('2000'), { value: 2000, invalid: false })
  assert.deepEqual(outcome(''), { value: 300, invalid: false }, '空值静默回落默认')
  // 非法：负数 / 0 / 低于下限 / 超上限 / 非数字 → invalid=true，value 为纠正后值
  assert.deepEqual(outcome('-400'), { value: 300, invalid: true })
  assert.deepEqual(outcome('-1'), { value: 300, invalid: true })
  assert.deepEqual(outcome('0'), { value: 300, invalid: true })
  assert.deepEqual(outcome('120'), { value: 300, invalid: true })
  assert.deepEqual(outcome('9999'), { value: 2000, invalid: true })
  assert.deepEqual(outcome('abc'), { value: 300, invalid: true })
})

test('扫描间隔配置：localStorage 持久化、续扫用配置值、UI 提示生产性能', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  // 存储键与默认常量
  assert.match(source, /SCAN_INTERVAL_STORAGE_KEY = 'sduwall:dsh-wall-mdb-manager:scan-interval-config:v1'/)
  // 保存走 localStorage，不落插件配置
  assert.match(source, /writeHistoryStorage\(window\?\.localStorage, SCAN_INTERVAL_STORAGE_KEY, next\)/)
  assert.match(source, /readHistoryStorage\(storage, SCAN_INTERVAL_STORAGE_KEY, DEFAULT_SCAN_INTERVAL_MS\)/)
  // 自动续扫的批间隔用的是配置值（ref），而非硬编码 60ms
  assert.match(source, /}, scanIntervalRef\.current\)/)
  assert.doesNotMatch(source, /}, 60\)/)
  assert.match(source, /scanIntervalRef\.current = normalizeScanInterval\(props\.scanInterval\)/)
  // UI：设置项与生产性能提示
  assert.match(source, /扫描间隔\(毫秒\)/)
  assert.match(source, /保存间隔/)
  assert.match(source, /最快\/默认 \$\{DEFAULT_SCAN_INTERVAL_MS\}ms，范围 \$\{SCAN_INTERVAL_RANGE\.min\}–\$\{SCAN_INTERVAL_RANGE\.max\}ms（只能调慢）/)
  // 父组件把配置与保存函数传给 KeyBrowser
  assert.match(source, /scanInterval: scanIntervalConfig/)
  assert.match(source, /onSaveScanInterval: saveScanInterval/)
  // 非法输入：warn 提示 + 输入框同步为实际生效值（避免显示被拒的非法值）
  assert.match(source, /输入值「\$\{String\(value \?\? ''\)\.trim\(\)\}」非法，已设为默认值/)
  assert.match(source, /notify\('warn'/)
  assert.match(source, /if \(saved !== undefined\) setScanIntervalDraft\(saved\)/)
  assert.match(source, /const \{ value: next, invalid \} = scanIntervalOutcome\(value\)/)
})

test('新建连接首次保存即生成非空唯一 id，避免密码凭据键错配', () => {
  const source = fs.readFileSync(CLIENT_BUNDLE, 'utf8')
  const start = source.indexOf('const saveConnection = async () => {')
  const end = source.indexOf('\n      const saveSecurity = ', start)
  assert.ok(start >= 0 && end > start, '应存在 saveConnection 函数片段')
  const fn = source.slice(start, end)
  // 必须按 id 判断新建（startNew 给的 editing.id 是空串）
  assert.match(fn, /const isNew = !editing\?\.id/)
  // 关键回归点：新建分支显式构造带 id 的 base，不能再用 `editing ?? {默认}` —— 
  // 空串 id 对象会短路默认值，导致 merged.id 为空、密码写到 .../conn 而配置补成 conn-1。
  assert.doesNotMatch(fn, /applyDraftToConnection\(editing \?\?/)
  assert.match(fn, /const base = isNew/)
  assert.match(fn, /applyDraftToConnection\(base\)/)
  // id 生成要避开已有连接（与服务端 nextConnectionId 同策略），保证唯一且非空
  assert.match(fn, /const taken = new Set\(connections\.map\(\(c\) => c\?\.id\)\)/)
  assert.match(fn, /while \(taken\.has\(`conn-\$\{n\}`\)\) n\+\+/)
  assert.match(fn, /id: newId/)
})
