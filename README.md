# DSH Plugins

DSH（DeepSeek Harness）插件 monorepo，统一管理与发布新开发的 DSH 插件。

- GitHub：<https://github.com/sduwall/dsh-plugins>
- Gitee：<https://gitee.com/sduwall/dsh-plugins>

## 插件一览

| 插件 | 版本 | 功能摘要 | 详细文档 |
| --- | --- | --- | --- |
| [dsh-wall-mdb-manager](./dsh-wall-mdb-manager) | 0.1.2 | 多连接 Redis 可视化客户端：键值浏览、命令工作台、连接管理与安全策略 | [README](./dsh-wall-mdb-manager/README.md) |

### dsh-wall-mdb-manager

侧边栏常驻「Redis 客户端」入口，打开右侧抽屉，四个标签页：

- **键值浏览**：以 `SCAN` 游标分页取键、按 `:` 组织成可展开键树，支持匹配模式搜索；值支持原始 / JSON / 表格 / 十六进制视图。编辑与删除默认禁用，需显式开启并二次确认。
- **命令工作台**：选择连接 → 输入命令 → 查看结果，支持历史命令回溯与四种结果视图。
- **连接管理**：不限层级的目录树，连接的增删改查与试连；每个连接独立保存主机、端口、认证、TLS、超时与重试参数。
- **安全策略**：按连接配置只读开关、高危命令黑名单与可选命令白名单；所有命令在建立连接前先过网关，被拒命令不会发往 Redis。

其他特性：三处连接选择器共用目录树状态并跨窗口同步、凭据只写不回传（仅返回 `passwordSet` 标记）、密码存放在宿主凭据服务中而配置层只留引用、0.1.x 单连接配置自动迁移。架构上已引入「数据库类型」维度，当前默认仅 Redis，后续接入 MySQL / PostgreSQL 等只需在 `DB_TYPES` 登记即可联动 UI。

详细能力与配置说明见 [插件 README](./dsh-wall-mdb-manager/README.md)，版本变更见 [CHANGELOG](./dsh-wall-mdb-manager/CHANGELOG.md)。各插件自行维护各自的功能细节，本文件只做总览。

## 开发

```bash
pnpm install --node-linker=hoisted
pnpm test              # 运行所有子包测试
pnpm verify:env        # 跨版本契约验证（增量，命中本地缓存）
pnpm verify:env:all    # 跨版本契约验证（全量重验）
```

约定：入库文本文件统一 LF（见 `.gitattributes`）；忽略规则集中在根 `.gitignore`；锁文件只保留根 `pnpm-lock.yaml`。

## 兼容性验证

插件在 cordis `^4.0.5 || ^4.1.0 || ^4.2.0-alpha.2` 与 dsh-settings `>=0.2.1-rc.5 <0.2.4` 范围内的 19 个已发布版本上完成真机安装、动态 import 与契约探测，结果记录在插件 `package.json` 的 `dsh.compatibility`。共享验证器见 `scripts/verify-dsh-env.mjs`，本地验证缓存 `dsh-check-env/` 不入库。

## 平台支持

插件代码不含平台相关分支，不依赖原生模块，Windows / macOS / Linux 均可运行，无需分平台构建。目前仅在 Windows 上完成真机验证，详见各插件 README 的「平台支持」小节。

## 许可

本项目以 MIT 协议开源，详见根目录 [LICENSE](./LICENSE)（各插件目录内亦附同一协议）。连接密码存放在宿主凭据服务中，配置层只保留引用名；插件自身不收集、不上传连接凭据。
