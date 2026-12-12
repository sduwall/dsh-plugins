# dsh-wall-mdb-manager

DSH 插件：多连接 Redis 可视化客户端，支持键值浏览（键树/翻页/受控编辑）、命令工作台、结果格式化与只读/黑名单/白名单安全策略。架构上已引入**数据库类型**维度，当前默认只有 Redis，后续接入 MySQL / PostgreSQL 等类型时在 `DB_TYPES` 登记即可联动 UI。

## 当前能力

侧边栏常驻入口「数据工作台」，打开右侧抽屉，四个标签页：

- **键值浏览**：仿 Redis Desktop Manager 的双栏布局。左侧用 `SCAN` 获取键并按 `:` 组织成可展开的键树，支持匹配模式搜索；点击键后右侧显示类型、TTL、大小与值，支持原始 / JSON / 表格 / 十六进制视图。编辑与删除默认禁用，需打开「允许编辑/删除」开关且连接本身为可写；删除还需二次确认。字符串、哈希、列表、集合、有序集合支持字段级编辑，stream 仅支持查看与整键删除。
- **命令工作台**：选择连接 → 输入命令 → 点「执行」→ 查看结果。命令输入框是自动扩展的多行文本框（随内容增高，最多约 8 行后内部滚动），长命令与 JSON 值不用横向拖动；Enter 只换行，执行统一点「执行」按钮。支持历史命令（↑/↓ 回溯）与四种结果视图：

**执行历史**：按命令聚合成行，每行显示执行次数与最近执行时间；展开后逐次列出时间戳、成功/失败、耗时与结果，点「查看结果」回看任意一次。支持删除单次、删除整条命令、清空全部（两步确认）。超出保留条数时先提示用户自行清理、不静默删除；若未处理就继续执行，则先把新命令加入再从最早执行的命令删起，回到上限条数。历史存在浏览器 `localStorage`，不写宿主配置；保留命令数（默认 20）、是否截断结果（默认开）、**单次执行**结果上限（默认 8192 字节，不是所有历史共用的总量）均可在页面配置，配额不足时自动裁剪最旧记录。
  - 原始文本：`0) value` 编号列表，`(nil)` 表示空值；
  - `JSON`：缩进格式化的 JSON；
  - `表格`：偶数字符串数组按「键/值」两列展示（适合 `HGETALL`），否则退化为单列表；
  - `十六进制`：UTF-8 字节的十六进制表示。
- **连接管理**：目录树 + 连接。新增、编辑、删除、测试连接。每个连接独立保存数据库类型（当前仅 Redis）、所在目录、主机、端口、用户名、密码、DB、TLS、超时与重试参数。
- **安全策略**：按连接配置只读开关、高危命令黑名单、可选命令白名单。

**连接目录**：目录用「路径字符串」表示，层级不限（默认上限 12 层，防止配置无限膨胀），例如 `订单服务/生产/主库`。左侧目录树支持新建子目录（也可以一次输入 `a/b/c` 建多层）、重命名、删除、展开折叠；右侧只显示当前目录**直接包含**的连接，子目录以快捷标签列出。新建连接默认落在当前目录，编辑表单里的「所在目录」下拉可随时移动连接。删除目录时子目录一并删除，但**连接会移到父目录而不是被删掉**；重命名目录会整段改写前缀，子目录与连接的归属一起迁移。目录清单保存在 `Config.folders`，连接用 `group` 字段记录所在路径。

**删除连接**：卡片上的「删除」需要点两次（第一次变成「确认删除」并给提示），避免手滑改配置。删除最后一个连接后列表就是 0 个连接、显示空状态，不会再把旧版单连接配置迁移回来（`connections: []` 就是真的没有连接；只有完全缺 `connections` 字段的老 profile 才迁移）。

**连接选择器**：键值浏览、命令工作台、安全策略三处的「连接」都使用同一个目录树下拉（而不是扁平的原生 `select`），层级、折叠状态与连接管理一致，选中项显示为 `路径 / 名称`，所以同名连接也能区分。三处共用同一份 `connections` / `folders` 状态：在连接管理里改名、移动、删目录后，其他标签页的下拉立即同步，无需刷新。连接或目录在别的窗口/设置页被改动时，抽屉会在获得焦点、切回可见状态以及每 8 秒轮询时静默重读一次，保证任一处改动处处一致；选中值分两段显示（目录路径淡显 + 连接名加粗），悬停可看完整 `路径 / 名称`。

**数据库类型**：界面顶部有「数据库类型」选择器（当前只有 Redis），选择后下方 tab 与连接列表只展示该类型的连接；新建连接默认归属当前选中类型。服务端为每个 Redis 专属入口（命令执行、键值浏览、服务器信息、试连）加了类型守卫，非 redis 连接会收到明确报错而不是误走 Redis 命令逻辑。

宿主侧服务 `@sduwall/dsh-wall-mdb-manager`：`execute(connectionId, command, args)`、`probe(connectionId)`、
`status(connectionId)`、`listConnections()`、`browseKeys(connectionId, options)`、
`keyDetail(connectionId, key)`、`writeKey(connectionId, body)`。

回环配置桥：`describe` / `mutate` / `probe` / `status` / `connections` / `save-connections` /
`server-info` / `commands` / `execute` / `key-browser/keys` / `key-browser/detail` /
`key-browser/write`。
凭据只写不回传，连接列表只包含 `passwordSet` 标记，不含密码原文。密码存放在宿主凭据服务
（`ctx.credentials`）中，配置层只保存引用名，凭据库缺席时回退为配置内明文（运行时仍可用）。

## 安全默认值

- `enabled` 默认 `false`，必须由用户显式打开。
- 每条连接的 `readOnly` 默认 `true`，只允许读命令（`GET`、`MGET`、`SCAN`、`HGETALL`、`INFO`、`DBSIZE` 等）。
- 默认黑名单包含 `FLUSHALL`、`FLUSHDB`、`SHUTDOWN`、`DEBUG`、`SCRIPT FLUSH`、
  `SCRIPT KILL`、`CONFIG SET`、`CONFIG REWRITE`、`SLAVEOF`、`REPLICAOF`、
  `MIGRATE`、`RESTORE`、`SELECT`、`SWAPDB`、`KEYS` 等高危指令。
- 白名单默认为空；一旦填写，只有名单内的命令可执行，且仍受只读与黑名单约束。
- 命令身份归一：`CONFIG SET` 连写与 `execute('CONFIG', ['SET', ...])` 参数写法视为同一条命令，无法绕过黑名单。
- 所有命令（包括工作台执行的）在建立连接之前先过网关，被拒命令不会发送到 Redis。
- 键值浏览的键列表走 `SCAN`（不是 `KEYS`）：搜索模式填 `*` 时用游标逐页扫描，每页默认 200 条，可通过「上一页 / 下一页」逐步看完所有键，不会一次性扫库或截断丢数据；大 hash / list / set / zset / stream 只读取前若干项。
- 搜索模式区分「浏览」与「渐进扫描」：`*` 视为浏览，每页少量扫描，用「上一页 / 下一页 / 加载更多」手动翻页，不自动扫全库；填入通配符（如 `*max*`）或完整键名则自动渐进扫描——每批只扫一小段快速返回并累加显示，边扫边找，直到扫完或点「停止扫描」，停止后可点「继续扫描」恢复。这样稀有键不会被单批预算漏掉，大库扫描也不会卡住界面。页面实时显示「累计扫描 N 个键 / M 轮」；整轮累计上限为 5000 轮 / 200 万键，触顶仍未找到会提示收窄匹配模式。自动续扫的**批间隔**在该页「扫描间隔(毫秒)」可配：默认 300ms，范围 300–2000ms，改完立即生效；只能调慢不能调快，下限等于默认值以保护生产 Redis（避免误填 0 打爆服务端），间隔越大压力越小、但找全键越慢。输入负数/0/超范围等非法的数字时，会明确提示"值非法，已设为默认值"并把输入框同步回实际生效值，不会让用户误以为非法值生效了。此偏好只存本浏览器，不写入宿主配置。
- 命令工作台的联想候选：点击任意一行即可把命令填入输入框（不限于最后一行），也支持 `↑` / `↓` 键选中候选后按 `Enter` 确认补全；只敲了命令前缀时按 `Enter` 补全第一条；输入已是完整合法命令时 `Enter` 只换行。强制换行用 `Shift`+`Enter`，`Enter` 不触发执行。
- 键值浏览的编辑/删除除了连接安全网关，还要求请求显式带 `allowWrite=true`：这是界面「允许编辑/删除」开关的服务端对应物，默认关闭；关闭开关或切换连接都会重置。
- 「允许编辑/删除」开关本身需要**二次确认**：勾选后先弹出确认条，点「确认开启」才真正放开写权限；若连接仍是只读，确认时会**自动把连接切换为可写并持久化**，一步到位。点「取消」不会生效；关闭开关是安全方向，直接生效无需确认。删除单个键还有独立的「确认删除」二次确认。
- 开关未开启时，详情区的「编辑」「删除」按钮**不显示**，只显示开启路径提示；点「确认开启」后按钮出现（连接自动切可写），可执行更新与删除。
- 连接的只读/可写在「连接管理」→ 编辑连接表单里的「只读模式」复选框修改（与 TLS 开关并列）；「安全策略」页的只读复选框仅作状态展示。

## 配置兼容

0.1.x 的单连接配置（`Config.redis`）会自动迁移为一条名为「默认连接」的连接，无需手动导入。
添加连接后以 `Config.connections` 为准。

连接配置保存在 profile 的 `cordis.patch.yml` 的 `'@sduwall/dsh-wall-mdb-manager':` 段；界面保存后即时生效，无需重启 DSH。
但**新增/修改路由与服务端代码后必须重启宿主**，因为服务端入口在进程启动时一次性加载。

### 密码存放位置

密码不写在配置里。配置层每条连接只保留一个 `credentialRef` 引用名，实际密码存放在宿主凭据服务
（`$DSH_HOME/.credentials.yaml`）中：

| 位置 | 内容 |
|---|---|
| 配置层 `connections[].credentialRef` | `sduwall--dsh-wall-mdb-manager/<连接 id>` |
| 凭据库 `records` | 该 key 对应的密码载荷 |

凭据 key 的两段各自必须匹配 `^[a-z][a-z0-9-]*$`（宿主凭据服务的语法限制，不接受 `@` 与 `/`），
因此 npm scoped 包名 `@sduwall/dsh-wall-mdb-manager` 编码为 `sduwall--dsh-wall-mdb-manager`——
双连字符是分隔符，可反解回原包名。

从旧版本升级时，配置里遗留的明文密码会在插件加载后一次性搬进凭据库，随后从配置中清除；
搬移失败时明文保留，运行时仍可连接。

## 开发

```bash
pnpm install --node-linker=hoisted
npm test
```

## 环境要求与兼容性

### 运行环境

- **Node.js**：`>= 20.0.0`（插件自身最低要求；DSH 宿主进程的 Node 要求以所用 DSH 版本为准，0.2.2-rc.5 起宿主要求 `>=24.9.0`）。
- **DSH（DeepSeek Harness）宿主**：插件通过 Cordis 插件机制接入，依赖宿主提供 `settings` 与 `webServer` 服务；在 DSH 0.2.1-rc.5 ~ 0.2.2-rc.5 系列上实测可装配。
- **Redis 服务端**：任意兼容 RESP2/RESP3 的 Redis 实例（含 Sentinel/Cluster 之外的单节点；当前连接配置按单节点 `host:port` 建模）。

### 平台支持

插件不含平台相关分支，不依赖原生模块：

- 服务端代码无 `process.platform` 判断、无 `os.*` 调用、无 `child_process`、无文件系统路径拼接；
- 生产依赖 `ioredis` 与 `schemastery` 均为纯 JS 包，未声明 `os` / `cpu` 限制，无 install / postinstall 脚本；
- 客户端仅使用标准 Web API，不含宿主平台判断；
- 连接目录使用逻辑路径（`/` 分隔的字符串前缀关系），与文件系统路径无关。

因此可在 Windows、macOS、Linux 上运行，无需分平台构建。

> **验证范围**：目前仅在 **Windows** 上完成真机验证（宿主启动、配置保存、凭据入库、Redis 读写全链路）。
> macOS 与 Linux 上未做实机运行验证。已知的主要差异点是凭据文件的权限模型：
> 宿主凭据服务在本地存储下依赖文件系统权限实现「仅当前用户可读」，
> Windows（NTFS ACL）与 macOS / Linux（POSIX 权限）行为不同。
> 在这两个平台上使用前，建议先确认凭据文件权限符合预期。

### 核心依赖版本范围

| 依赖 | 角色 | 声明范围 | 说明 |
| --- | --- | --- | --- |
| `@deepseek-ai/cordis` | peer | `^4.0.5 \|\| ^4.1.0 \|\| ^4.2.0-alpha.2` | 插件容器与依赖注入；4.0 / 4.1 / 4.2-alpha 三个代际均已装配验证。 |
| `@deepseek-ai/dsh-settings` | peer | `>=0.2.1-rc.5 <0.3.1` | 配置读写、secret 脱敏与 volatile 字段；0.2.1-rc.5、0.2.2-rc.5、0.2.3-alpha.4、0.3.0-alpha.1 已验证。 |
| `@deepseek-ai/schemastery` | dependency | `^3.18.1` | 配置 Schema 校验；实测 3.18.5 / 3.19.0 / 3.20.0-alpha.2。 |
| `ioredis` | dependency | `^5.11.1` | Redis 客户端，要求 Node `>=12.22.0`。 |

### 实测兼容矩阵

下表为在隔离临时目录中安装对应版本依赖、用 Cordis `Context` 装载插件并跑装配冒烟（服务 provide、未启用拦截、脱敏、不建连）的结果。冒烟不连接真实 Redis；真实读写仍需在宿主内配合可用实例验证。

| DSH 代际 | cordis | dsh-settings | schemastery | cosmokit | 装配冒烟 |
| --- | --- | --- | --- | --- | --- |
| 0.2.1-rc.5 | 4.0.5 | 0.2.1-rc.5 | 3.18.5 | 1.8.6 | ✅ 通过 |
| 0.2.2-rc.5（当前宿主） | 4.1.0 | 0.2.2-rc.5 | 3.19.0 | 1.9.0 | ✅ 通过 |
| 0.2.3-alpha.4（前瞻） | 4.2.0-alpha.3 | 0.2.3-alpha.4 | 3.20.0-alpha.2 | 1.10.0-alpha.2 | ✅ 通过 |
| 0.3.0-alpha.1（前瞻） | 4.2.0-alpha.4 | 0.3.0-alpha.1 | 3.20.0-alpha.4 | 1.10.0-alpha.4 | ✅ 通过 |

> 0.1.x / 0.2.0-rc.x 宿主使用 cordis ~4.0.4、schemastery ~3.18.4，与 4.0.5 代际同属 cordis 4.0 线，理论可兼容，但未在本机逐一装配验证；如在这些老版本上遇到问题，欢迎反馈宿主版本与报错。

### 本地验证方式

仓库内的单元测试用隔离的假构造函数，不需要起 Redis：

```bash
# 全量单测（含配置模型、安全网关、桥接路由、客户端 bundle 握手）
npm test

# 语法检查前端 bundle
node --check lib/client.js
```

跨版本装配冒烟可在一个空目录中按上表某一行安装对应依赖，再指向本插件目录执行：

```bash
npm install --save-exact \
  "@deepseek-ai/cordis@<cordis版本>" \
  "@deepseek-ai/dsh-settings@<settings版本>" \
  "@deepseek-ai/schemastery@<schemastery版本>" \
  ioredis@^5.11.1
node smoke.mjs /path/to/dsh-wall-mdb-manager
```

peer 声明范围内的**全部 21 个已发布版本**（cordis 8 个 + dsh-settings 13 个）另有
monorepo 共享验证器做真机契约核对——真实 npm install、动态 import 后用原型方法签名
判定世代、确认插件探测逻辑与真实契约一致。结果记在 `package.json` 的 `dsh.compatibility`。
在 monorepo 根执行：

```bash
pnpm verify:env        # 增量，命中缓存
pnpm verify:env:all    # 全量重验
```

`dsh-check-env/` 是各插件共用的本地验证缓存，已加入 `.gitignore`，不进版本库；
实现见仓库根 `scripts/verify-dsh-env.mjs`。

## 安装到 DSH

包名：`@sduwall/dsh-wall-mdb-manager`，已发布到 npmjs 与 GitHub Packages。

1. 打包本插件：`npm pack` 生成 `sduwall-dsh-wall-mdb-manager-<version>.tgz`（scoped 包名会去掉 `@` 并把 `/` 换成 `-`）。
2. 在 DSH 插件管理中安装该 tgz（或把目录链接进对应 profile 的 `node_modules`；也可从 npm 安装 `@sduwall/dsh-wall-mdb-manager`）。
3. 重启宿主使服务端路由生效；打开「数据工作台」抽屉，在「连接管理」里打开总开关并添加连接。

> 标识约定：npm 包名、cordis id、service 名、配置桥路由前缀与 settings 配置段名统一为 `@sduwall/dsh-wall-mdb-manager`，避免与其他插件重名。settings 段名带 `@`，在 YAML 中会自动加引号。0.1.2 为干净基线，不兼容更早已安装版本留下的 `dsh-wall-mdb-manager` 旧段。

## 许可

本插件以 **MIT** 协议开源，详见 [LICENSE](./LICENSE)。插件自身不收集、不上传任何连接凭据；密码存放于宿主凭据服务，配置层只保留引用名，界面与桥接响应只返回 `passwordSet` 标记，不回传原文。
