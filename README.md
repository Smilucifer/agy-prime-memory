<div align="center">

<img src="assets/logo.svg" width="84" height="84" alt="Prime Memory Logo" />

# agy-prime-memory

**Google Antigravity 与本机宿主的独立 SQLite 分层长期记忆内核 + 跨会话全文检索 + 角色卡系统 + 交互式 MCP App 工作台**

本版本仅使用 Prime Memory 独立 SQLite 内核。项目约定离线生效，归档与学习分别控制，宿主通过统一契约核实每次保存与撤回。

<p>
  <img src="https://img.shields.io/badge/Version-0.3.0-0f172a?style=flat-square" alt="Version 0.3.0" />
  <img src="https://img.shields.io/badge/Node.js-22.16%2B-16a34a?style=flat-square" alt="Node.js 22.16+" />
  <img src="https://img.shields.io/badge/MCP%20App-Interactive%20UI-7c3aed?style=flat-square" alt="MCP App" />
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-1e293b?style=flat-square" alt="Platform" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-2563eb?style=flat-square" alt="License: MIT" /></a>
</p>

</div>

**主发行包随附文档（仅以下 4 份）**：
- [独立内核运行手册](docs/native.md)：独立库试跑、授权、条件写入、现行离线维护恢复与三宿主接入说明。
- [双库部署与故障恢复](docs/managed-libraries.md)：已激活格式 1 主库与个人库的保活、健康检查、停写与恢复。
- [PM-J1 独立实验库接入说明](docs/project-wire.md) 与[离线联合恢复](docs/joint-recovery.md)适用于 `init-lab` 新建的独立实验库。J1 没有旧项目需要迁移，正式双库拒绝实验登记。

> 在完整源码仓库中，从[架构与接入指南](architecture.md)了解数据流和进程边界。运行包用户可直接查阅[双库运维手册](docs/managed-libraries.md)。

## 独立运行包接管

2027-01-02，一套 Windows 双库部署完成从 `263f57b` 到 `3c5567d` 的程序切换。正式主库与个人库继续使用格式 1，保留各自的身份、代次和授权。旧程序已退出，回退包离线保存。AGY、Jarvis 2.0 和 SecondBrain 的实际接入模块已在新副本上通过往返验证，PM-J1 仍限实验库使用。

升级已有部署时，先核对宿主入口，再按[停写与恢复](docs/managed-libraries.md#停写与恢复)换包。待部署任务退出后，使用当前运行包的[实时检查命令](docs/managed-libraries.md#启动与观察)，用 `--status` 检查保活实例，再用 `--once` 探测两库。完整源码仓库提供[六阶段演练与切换记录](docs/independent-core-acceptance.md#独立运行包正式接管)。

---

## 快速开始

需要 Node.js 22.16 或更高版本。新库默认在 `$PLUGIN_DATA/memory` 中创建 `prime.sqlite`，不会探测、回退或自动安装 DSH 运行时。完整配置模板见 [config.example.json](config.example.json)。首次试跑请使用全新临时目录，避免直接连接默认库：

```powershell
$env:PLUGIN_DATA = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $env:PLUGIN_DATA | Out-Null
$env:AGY_PRIME_MEMORY_CONFIG = Join-Path $env:PLUGIN_DATA 'config.json'
Copy-Item ./config.example.json $env:AGY_PRIME_MEMORY_CONFIG
npm run setup
node src/boot.mjs --http-only
```

完整隔离试跑与停止方式见[独立内核运行手册](docs/native.md#在独立目录试跑)。

- 通过 Antigravity 接入时使用 [mcp_config.json](mcp_config.json) 和 [hooks.json](hooks.json)。
- 对话中说“以后用 pnpm”即可建立项目约定，“这次用 npm”只影响当前轮次，“取消默认包管理器”撤回原约定，无需打开工作台逐条审批。后台提取模型默认关闭，明确开启后仅处理获准消息。

---

## 兼容边界与历史归档

- **仅支持独立内核**：新版只接受 `kernel: "independent"`（省略时默认独立内核），不允许回退到旧 DSH 适配器，不探测外部 DSH 目录，也不自动下载或安装上游包。
- **保留的历史兼容项**：
  - 保留既有原生格式 1 库、`migration.json` 迁移清单、历史来源标记与授权/保活约束；
  - 保留对外响应兼容别名；
  - 保留旧 Antigravity 配置可能附带的 `--import src/esm-shim-register.mjs` 参数入口，当前实现为无副作用空壳，不加载任何旧运行时。
- **已冻结的旧 DSH 工具**：旧 DSH 迁移与跨格式回退工具已整体冻结至 `archive/dsh/`（含 `scripts/migrate.mjs`、`rebind-jarvis.mjs`、`src/core-migrate.mjs`、`legacy-roundtrip.mjs`、旧迁移专测及 `archive/dsh/README.md`）。`npm run test:migration` 仅在 `archive/dsh/` 目录内执行，不属于主包维护或发布链路。

---

## 三宿主接入与接口边界

Antigravity、Jarvis 2.0 与 SecondBrain 通过 [PM 宿主契约](src/host-contract.mjs)核验目标库和就绪状态。主库与个人库各有自己的 `library_id` 和 `generation`。每个通道只使用该库授予的权限。

| 宿主与通道 | 接入路径与凭据 | 保持不变的接口与权限边界 |
| --- | --- | --- |
| **Antigravity (AGY)** | 通过 `src/boot.mjs`（MCP）与 `src/hook-client.mjs`（Hook）接入受管主库 `primary.json`，使用主库 `agy-prime-memory-daemon.json` 本机令牌 | 保留 `SessionStart` / `PreInvocation` / `Stop` Hook、11 个模型可见 MCP 工具与工作台 UI |
| **Jarvis 2.0（项目通道）** | 通过主库 `agy-prime-memory-daemon.json` 接入受管主库，按工作区白名单严格约束 | 保留现有 Hook、`/api/v1/ingest` 与 `/api/v1/tool` 接口，仅对获准工作区读写原生项目约定 |
| **Jarvis 2.0（个人通道）** | 通过独立个人库的 `prime-host.json` 与个人专属授权（`jarvis2-personal`）接入 | 保留 Jarvis 个人 V2 条件写入、撤回与操作核实接口，与项目主库严格隔离 |
| **SecondBrain** | 通过 `prime_memory_dir` 与专属授权 `prime_memory_grant`（`secondbrain`）连接主库 `prime-host.json` | 保留 SecondBrain V2 接口（`/api/v1/self-check`、`/api/v2/context`、条件写入与操作核实），仅 `--context` 授权读取受限全局上下文 |

---

## 核心能力

- **L0–L3 分层长期记忆（Node.js 内置 SQLite WAL + FTS5 + 可选向量）**：
  - L0 授权对话归档与证据引用、L1 原子记忆（FTS5 检索 + 可选本地特征或远程 OpenAI 兼容向量）、L2 按工作区隔离的项目摘要与 L3 全局偏好画像。
- **无感生命周期 Hook（严格 Fail-Open）**：
  - `SessionStart` 注入画像、场景导航与工具规则；`PreInvocation` 按工作区与时效实时检索并注入 `<relevant-memories>` 及角色卡锚点；`Stop` 增量解析对话记录并按学习许可更新约定。
- **项目约定自动更新与明确遗忘**：
  - 区分长期约定（“以后用 pnpm”）、临时例外（“这次用 npm”）、更新（“改用 Bun”）、取消（“取消默认包管理器”）与拒绝记忆（“不要记住”）。撤销保留顺序与修订，防止旧消息重放复活。
- **跨会话全文检索**：
  - 内置 SQLite FTS5 全文检索，按库与工作区排除规则严格隔离，支持按轮次精准切片阅读。
- **灵魂人设（Soul 角色卡系统）**：
  - 支持全局 / 工作区 / 单会话三级绑定、暂停（OOC）/ 恢复 / 重新锚定与角色卡管理。
- **受控外部同步与条件写入（V2）**：
  - 本地守护进程仅监听回环地址并校验 Host 白名单与 Bearer 令牌（常时间比对）。
  - 通过 `GET /api/v1/self-check`、`POST /api/v1/memory/resolve`、`POST /api/v2/memory/upsert|retire|restore|redeclare`、`POST /api/v2/operations/resolve|cancel-create` 实现幂等、修订检查、未确认创建取消与授权轮换后的精确核实。
- **交互式 MCP App 工作台（8 个面板）**：
  - 通过 `memory_open_dashboard` 暴露 `ui://prime-memory/app.html`，提供概览、记忆库、图谱、场景与画像、跨会话检索、灵魂人设、召回追踪与设置日志面板。

---

## 模型可见 MCP 工具（11 个）

| 工具名 | 作用说明 |
| :--- | :--- |
| `memory_open_dashboard` | 打开 Prime Memory 交互式 MCP App 工作台（可指定初始标签页） |
| `memory_search` | 检索 L1 记忆，支持 `family`、`type`、`workspacePath`。传 `includeHistory: true` 可查时效范围外或已取消约定，不恢复软删除记录 |
| `memory_read_scene` | 读取指定 L2 场景文档或 L3 画像文件（`persona-work.md` / `persona-chat.md`） |
| `memory_list_scenes` | 列出全部可用的 L2 场景文档与 L3 画像列表 |
| `memory_add` | 写入 L1 记忆。传 `workspacePath` 可限定项目，省略时写为全局 |
| `memory_delete` | 按记录 ID 与预期修订软删除（退场）L1 长期记忆 |
| `memory_status` | 查看记忆库计数、向量状态、待办队列及 Soul 绑定摘要 |
| `memory_distill_now` | 立即触发待处理获准对话切片的提取 |
| `session_search` | 跨历史会话全文检索，自动排除隔离工作区 |
| `session_read` | 按轮次窗口或 `offset`/`limitTurns` 精准读取命中会话的原文切片 |
| `soul_control` | 查看、切换（全局/工作区/会话）、继承、暂停（OOC）、恢复或重新锚定 AI 角色卡 |

> 其余 `app_*` 内部管理接口仅面向工作台前端或受信本机管理调用，不占用模型工具上下文。

---

## 配置说明与环境变量

配置文件按以下优先级查找：
1. 环境变量 `AGY_PRIME_MEMORY_CONFIG`
2. 持久化数据目录 `$PLUGIN_DATA/config.json`
3. 插件根目录 `$PLUGIN_ROOT/config.json`
4. 全局插件配置目录 `~/.gemini/config/plugins/prime-memory/config.json`（仅非隔离实例）

关键字段见 [config.example.json](config.example.json)：
- `kernel`：固定为 `"independent"`。
- `memoryDir`：留空时默认使用 `$PLUGIN_DATA/memory`；受管双库部署中须显式填写绝对路径并配套 `libraryBinding`。
- `mode`：`auto` | `work` | `chat` | `off`。
- `excludedWorkspaces`：排除的工作区真实路径列表，命中目录及其子目录不参与记忆注入、采集、检索与角色卡生效。
- `distill`：`enabled` 控制规则与学习开关，`modelEnabled`（默认 `false`）控制是否将获准轮次发给 `agy-cli` 或 `direct` 后端。
- `embedding`：默认仅使用 FTS5；可选 `localFeatures` 本地特征或 `remote` OpenAI 兼容向量服务。
- `soul` & `sessions`：控制角色卡开关与锚点周期（角色卡现行保存在 `<memoryDir>/souls`）及会话检索开关。

| 环境变量 | 作用说明 |
| :--- | :--- |
| `AGY_PRIME_MEMORY_CONFIG` | 显式指定 `config.json` 绝对路径（最高优先级） |
| `PLUGIN_DATA` | Antigravity 宿主传入的插件持久化数据目录，默认存放独立库与配置 |
| `PLUGIN_ROOT` | Antigravity 宿主传入的插件代码根目录 |
| `PRIME_MEMORY_BYPASS` | 设为 `1` 时跳过全部 Hook 注入并以极简旁路模式运行 MCP（防蒸馏递归） |
| `PRIME_MEMORY_APP_HTML` | 覆盖默认预构建 `dist/app.html` 路径（开发调试 UI 时使用） |

---

## 仓库结构

```text
agy-prime-memory/
├── architecture.md                      # 架构设计、三宿主契约与验证入口
├── docs/
│   ├── native.md                        # 独立内核运行手册、授权与现行离线维护
│   ├── managed-libraries.md             # 双库部署、保活与故障恢复
│   ├── independent-core.md              # 独立内核设计与数据边界
│   ├── independent-core-acceptance.md   # 历史切换快照与对抗验收清单
│   ├── project-wire.md                  # PM-J1 实验库接入与报文说明
│   ├── project-memory.md                # PM-J1 项目记忆协议
│   ├── joint-recovery.md                # PM-J1 实验库离线联合恢复协议
│   ├── jarvis-2-handoff.md              # Jarvis 2.0 交接单
│   └── project-memory-review.md         # PM-J1 八项复核记录
├── archive/dsh/                         # 冻结的历史 DSH 迁移与回退工具、专测及 README
├── plugin.json / agy-market.json        # Antigravity 原生插件与市场清单
├── mcp_config.json / hooks.json         # MCP Server 与 Hook 启动配置
├── rules/AGENTS.md                      # 记忆工具使用规则
├── config.example.json                  # 独立内核配置模板
├── dist/app.html                        # 预构建单文件 MCP App 前端
├── scripts/
│   ├── setup.mjs                        # 独立环境检查与初始化
│   ├── core.mjs                         # 独立库状态、授权、快照、克隆、搬迁、冻结与恢复
│   ├── supervise.mjs                    # 双库受管保活与状态检查
│   ├── project.mjs                      # PM-J1 实验库离线初始化与登记
│   ├── project-recovery.mjs             # PM-J1 实验库离线联合恢复
│   ├── pack-core.mjs                    # 独立运行包导出
│   └── build-ui.mjs                     # 单文件 UI 构建脚本
├── src/
│   ├── boot.mjs                         # MCP Server / HTTP 守护启动入口
│   ├── config.mjs                       # 独立配置解析与合并
│   ├── host-contract.mjs                # 三宿主统一的内核、身份、路径与就绪契约校验
│   ├── daemon.mjs                       # 单例守护进程、启动锁与就绪交接
│   ├── server.mjs                       # MCP stdio Server + 本地 Hook/API HTTP 服务
│   ├── core-engine.mjs                  # 独立引擎、召回与本机工具
│   ├── core-store.mjs                   # SQLite 主库、身份、授权、事务、修订与汇总
│   ├── core-learning.mjs                # 对话许可、用户意图与模型证据
│   ├── core-api.mjs                     # V2 条件写入、操作核实与宿主上下文路由
│   ├── core-vectors.mjs                 # 可选本地特征与远程向量检索
│   ├── core-recovery.mjs                # 现行单库备份、克隆、搬迁、冻结与证明恢复
│   ├── project-registry.mjs             # PM-J1 实验库登记与凭据管理
│   ├── project-api.mjs                  # PM-J1 实验库请求与回执路由
│   ├── project-transfer.mjs             # PM-J1 实验库移交与范围隔离
│   ├── project-recovery.mjs             # PM-J1 实验库离线联合恢复核心
│   ├── hook-client.mjs                  # Fail-Open Hook 客户端
│   ├── agy-llm-proxy.mjs                # agy CLI 蒸馏代理（防递归）
│   ├── transcript-parser.mjs            # 增量解析 Antigravity transcript.jsonl
│   ├── esm-shim-register.mjs            # 旧 AGY --import 无副作用兼容入口
│   └── soul/                            # Soul 角色卡系统
├── ui/                                  # MCP App 工作台源码
└── test/                                # 独立内核、宿主联调、运维与实验库隔离验证集
```

---

## 命令与验证

### 运行与运维命令（主发行包与源码仓均可用）

```sh
npm run setup
npm run core -- status <library-dir>
npm run supervise -- <managed-root> --status
npm run supervise -- <managed-root> --once
```

- PM-J1 实验库命令（`npm run project -- ...` 与 `npm run project:recovery -- ...`）须按受控子命令与参数执行，实际示例见 [docs/project-wire.md](docs/project-wire.md) 与 [docs/joint-recovery.md](docs/joint-recovery.md)。

### 构建、打包与测试命令（仅源码仓库使用）

以下 `npm test`、`npm run test:*`、`npm run pack:core`、`npm run build:ui` 仅在完整源码仓库中提供，所有测试均在隔离临时目录运行，不读取或修改本机正式库与用户配置：

```sh
# 独立包导出与 UI 构建（仅源码仓）
npm run pack:core -- <output-dir>   # 导出独立运行文件到新目录（不含旧迁移工具、开发依赖或个人数据）
npm run build:ui                    # 改动 ui/ 后重新生成内置单文件页面 dist/app.html（需先 npm ci）

# 验证命令（仅独立内核，不含旧 DSH 迁移）
npm test                            # 主包独立验证入口
npm run test:core                   # 独立内核、恢复、事件排列与实验库核心验证
npm run test:operations             # 双库受管、保活、就绪与隔离验证
npm run test:project                # PM-J1 实验库协议、隔离与联合恢复验证
npm run test:joint-recovery         # PM-J1 实验库联合恢复与副本演练验证
npm run test:hosts                  # Jarvis 2.0 与 SecondBrain 双宿主联调验证（需独立依赖）
npm run test:phase2                 # 独立内核 + 双宿主联调（不含迁移，需独立依赖）

# 源码内单独可选脚本（可能访问外部 catalog，默认 npm test 不包含）：
npm run test:soul
```

- **宿主联调独立依赖**：运行 `npm run test:hosts` 或 `npm run test:phase2` 时，需要单独准备相邻的 Jarvis 2.0 仓库（已安装项目依赖与 `tsx`，通过 `PM_TEST_JARVIS` 指定）以及 SecondBrain Hub 目录的 `.venv`（通过 `PM_TEST_HUB` 指定），详见[独立内核运行手册](docs/native.md#联调与三宿主接入)。
- 历史 DSH 迁移专测 `npm run test:migration` 已随旧迁移工具冻结至 `archive/dsh/`，仅在归档目录内执行。

---

## 源码仓库文档（仅完整源码仓含有）

主发行包仅随附 `docs/native.md`、`docs/managed-libraries.md`、`docs/project-wire.md`、`docs/joint-recovery.md`。以下架构、设计与验收文档仅保存在完整源码仓库中：

- [架构与接入指南](architecture.md)：三宿主统一契约、进程与数据流、可重复 HTTP 示例与改动入口。
- [独立内核设计](docs/independent-core.md) 与[对抗式验收清单](docs/independent-core-acceptance.md#正式切换记录)涵盖首次数据迁移、同格式程序接管和故障复核。
- [PM-J1 项目记忆协议](docs/project-memory.md)、[Jarvis 2.0 宿主交接单](docs/jarvis-2-handoff.md)与[八项复核记录](docs/project-memory-review.md)。

---

## License

[MIT](./LICENSE) © 2026 [Smilucifer](https://github.com/Smilucifer)
