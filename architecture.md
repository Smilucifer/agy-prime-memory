# Prime Memory 架构与接入指南

Prime Memory 使用独立的 Node.js 内置 SQLite 内核，让用户在对话中建立、更正和取消项目约定，同时为 Antigravity、Jarvis 2.0 与 SecondBrain 提供统一的库身份、授权与条件写入能力。

**当前部署基线**　2027-01-02，一套 Windows 受管双库从 `263f57b` 升级到 `3c5567d`。两版使用相同的格式 1。此次更换了运行包与宿主加载的代码，沿用两库各自的身份、代次和授权。既有库不需要执行 DSH 迁移或 J1 登记。见[本次切换与回退实测](docs/independent-core-acceptance.md#独立运行包正式接管)。

| 你想做什么 | 从哪里开始 |
| --- | --- |
| 在隔离目录首次试跑独立内核 | [独立内核运行手册](docs/native.md#在独立目录试跑) |
| 了解三宿主统一契约与各自接口边界 | [三宿主统一契约与接入边界](#三宿主统一契约与接入边界) · [宿主接入](docs/native.md#宿主接入) |
| 运维受管双库、检查就绪和保活 | [双库部署与故障恢复](docs/managed-libraries.md) |
| 了解存储、学习资格、操作回执与恢复设计 | [独立内核设计](docs/independent-core.md) · [验收清单](docs/independent-core-acceptance.md) |
| 了解 PM-J1 实验库协议与联合恢复 | [独立库接入](docs/project-wire.md) · [项目记忆协议](docs/project-memory.md) · [离线联合恢复](docs/joint-recovery.md) · [Jarvis 2.0 交接单](docs/jarvis-2-handoff.md) · [八项复核](docs/project-memory-review.md) |

---

## 独立内核模块总览

新版只支持独立内核（`kernel: "independent"`），禁止 DSH 回退、自动安装或目录探测。保留历史来源标记、响应兼容别名，以及旧 AGY 配置中 `--import src/esm-shim-register.mjs` 的无副作用兼容入口。

| 职责 | 核心模块 | 说明 |
| --- | --- | --- |
| 配置与宿主契约 | [src/config.mjs](src/config.mjs) · [src/host-contract.mjs](src/host-contract.mjs) | 强制独立内核，统一校验三宿主的库身份（`library_id`、`generation`）、回环端点、`libraryBinding` 与就绪条件 |
| 进程与接口入口 | [src/boot.mjs](src/boot.mjs) · [src/daemon.mjs](src/daemon.mjs) · [src/server.mjs](src/server.mjs) · [src/hook-client.mjs](src/hook-client.mjs) | 单例守护进程、启动锁、MCP stdio 代理、本地 Hook 与 HTTP API 服务 |
| 引擎与召回 | [src/core-engine.mjs](src/core-engine.mjs) · [src/core-vectors.mjs](src/core-vectors.mjs) | 核对工作区、时效与可见性后组织上下文；可选本地特征或远程向量检索，失败自动降级到 FTS5 |
| 存储与事务 | [src/core-store.mjs](src/core-store.mjs) | 单库 SQLite 主库（`prime.sqlite`），在事务内统一提交 L0、L1、修订、证据、授权、操作回执、取消标记与派生任务 |
| 学习与意图 | [src/core-learning.mjs](src/core-learning.mjs) | 按来源、会话、轮次与父轮次核对学习许可；明确约定、归档与待提取任务同事务提交 |
| 条件写入与上下文 | [src/core-api.mjs](src/core-api.mjs) | V2 精确解析、条件写入、撤回、恢复、重新声明、操作核实、取消未确认创建与受限全局上下文 |
| 现行离线运维 | [scripts/core.mjs](scripts/core.mjs) · [src/core-recovery.mjs](src/core-recovery.mjs) · [scripts/supervise.mjs](scripts/supervise.mjs) | `status`、`grant`、`revoke`、`snapshot`、`clone`、`move`、`freeze`、`restore` 与双库受管保活 |
| PM-J1 实验库 | [src/project-registry.mjs](src/project-registry.mjs) · [src/project-api.mjs](src/project-api.mjs) · [src/project-transfer.mjs](src/project-transfer.mjs) · [src/project-recovery.mjs](src/project-recovery.mjs) | 仅开放给 `init-lab` 新建实验库的项目登记、移交与离线联合恢复；正式库保持格式 1 并拒绝实验标记 |
| 历史归档 | `archive/dsh/` | 冻结旧 DSH 迁移与跨格式回退工具（`scripts/migrate.mjs`、`rebind-jarvis.mjs`、`src/core-migrate.mjs`、`legacy-roundtrip.mjs`、旧专测与 `README.md`），不参与主包运行 |

---

## 进程与数据流

每个记忆库由一个本机守护进程协调写入，仅监听回环地址。宿主后端持有对应授权或服务令牌。下图中两条数据路径分别执行相同的校验和事务逻辑，保活程序只管理进程，不转发记忆请求。

```mermaid
flowchart TD
    Login["Windows 登录启动脚本"] --> Sup["supervise.mjs · 每个受管根目录一个实例"]
    Sup -. 探测与独立重启 .-> Primary["主库守护进程"]
    Sup -. 探测与独立重启 .-> Personal["个人库守护进程"]
    AGY["Antigravity MCP / Hook"] --> Primary
    JP["Jarvis 2.0 项目通道"] --> Primary
    SB["SecondBrain V2"] --> Primary
    JU["Jarvis 2.0 个人 V2"] --> Personal
    Primary --> P[("primary/prime.sqlite")]
    Personal --> U[("personal/prime.sqlite")]
```

库内请求从 `server.mjs` 进入 `core-engine.mjs` 或 `core-api.mjs`。涉及归档和学习时，`core-learning.mjs` 判断许可，`core-store.mjs` 在目标库内提交变更。重试时按该库的身份、来源及回执核实结果。

### 如何判断双库就绪

1. **确认保活实例。** [保活程序](scripts/supervise.mjs) 每次启动生成新的 `supervisorInstanceId`。Windows 复用单例命名管道，POSIX 保留 SQLite 单例锁并通过 Unix 域套接字应答。`--status` 比对受管根目录摘要、进程号、启动时间及实例标识。即使操作系统复用了 PID，缺少对应实例应答也会判为未就绪。
2. **分别确认两个库。** 每个角色都要通过配置、身份和代次校验，实时认证健康响应还要与记录的进程和端点一致。主库和个人库分别退避、重启。一个角色恢复期间，另一个健康进程可以继续运行。
3. **合并判断。** 保活实例有效、心跳未过期、未暂停或停止、快照与两个角色实时检查均通过，顶层才返回 `ready=true`。`--once` 只探测两库，可用来区分保活故障与库故障。

有序暂停或停止时，保活程序把 `status.json` 顶层和两个角色的 `ok`、`ready` 一并设为 `false`，保留进程信息供核对。进程被强制结束时可能来不及更新快照。运维判断以[同版本实时检查](docs/managed-libraries.md#启动与观察)为准。

### 数据落盘位置

| 文件 | 位置 | 说明 |
| --- | --- | --- |
| `prime.sqlite` | 库目录（默认 `$PLUGIN_DATA/memory` 或受管 `primary/`、`personal/`） | SQLite WAL 主库，保存库身份、代次、L0 归档、L1 原子记忆、修订、证据、授权、操作回执与派生任务 |
| `migration.json` | 既有迁移库目录 | 保留的格式 1 迁移与激活清单，受管启动时用于核验库身份与合法性 |
| `agy-prime-memory-daemon.json` | 每个独立库目录 | 私有守护进程描述文件，含本机服务令牌，限可信本机后端读取（主库与个人库各自生成、身份不同） |
| `prime-host.json` | 每个独立库目录 | 公开描述文件，仅发布回环端点、PID、库身份与代次，不含服务令牌（主库与个人库各自生成、身份不同） |
| 角色卡与日志 | `<memoryDir>/souls` / `daemon.logFile` | 角色卡现行保存在 `<memoryDir>/souls`（不再由 `soul.dataDir` 选择），需单独备份；日志做脱敏尾读 |

---

## 三宿主统一契约与接入边界

三个宿主共用 [PM 宿主契约](src/host-contract.mjs)。每个通道绑定目标库自己的 `library_id` 和 `generation`，核实独立内核、回环地址与就绪状态。库身份用于确认连接目标，操作权限由服务令牌或该来源的授权决定。主库和个人库使用不同身份，凭据不可互换。

```text
Antigravity (AGY)
  MCP (boot.mjs) + Hook (hook-client.mjs) → 受管主库 primary.json / agy-prime-memory-daemon.json
Jarvis 2.0
  项目会话 → 工作区白名单 → 主库 Hook / /api/v1/ingest / /api/v1/tool → 原生项目约定
  个人记忆 → 个人专用授权 (jarvis2-personal) → 独立个人库 prime-host.json → 个人 V2 接口
SecondBrain
  业务库与同步队列 → 专用授权 (secondbrain, --context) → 主库 prime-host.json → V2 同步与受限上下文接口
```

- **Antigravity 与 Jarvis 项目通道**：保留现有 Hook（`/hook/session-start`、`/hook/pre-invocation`、`/hook/stop`）、`/api/v1/ingest` 与 `/api/v1/tool`。宿主传入稳定的 `sessionId`/`conversationId` 与项目根目录真实路径；无工作区时显式传 `"workspaceScope": "none"`。
- **Jarvis 2.0 个人通道**：保留 Jarvis 个人 V2 接口，个人库与项目主库物理分离且身份不同。只接收明确保存的个人记忆，默认 `search_only`，本机提醒与设置留在 Jarvis 本地。
- **SecondBrain**：保留 SecondBrain V2 接口（`GET /api/v1/self-check`、`POST /api/v2/context`、`/api/v2/memory/*`、`/api/v2/operations/*`）。仅在授权带 `--context` 时开放受限全局上下文，项目记录、外部回写、仅供搜索、已过期与已暂停记录不进入该上下文。

### 可重复 HTTP 示例

在隔离空库启动 `node src/boot.mjs --http-only` 后，可通过主库令牌验证项目约定写入与召回（将 `<workspace>` 替换为测试项目根目录）：

1. 写入一轮明确约定到 `POST /api/v1/ingest`：

```json
{
  "source": "desktop",
  "sessionId": "demo-001",
  "workspacePath": "<workspace>",
  "turns": [
    { "turnIndex": 0, "role": "user", "interaction_id": "i0", "content": "这个仓库以后统一用 pnpm。" },
    { "turnIndex": 1, "role": "assistant", "interaction_id": "i0", "parent_turn_index": 0, "content": "收到。" }
  ]
}
```

2. 在同一项目新会话调用 `POST /hook/pre-invocation`：

```json
{
  "conversationId": "demo-002",
  "workspacePath": "<workspace>",
  "lastUserInput": "这个项目怎么安装依赖？"
}
```

核对返回的 `injectSteps[].systemMessage.systemMessage` 中包含 `<relevant-memories>` 与 `pnpm`；换用另一隔离项目与新会话 ID 时不应召回该约定。V2 授权与条件写入示例见[独立内核运行手册](docs/native.md#宿主授权与条件写入)。

---

## 换版与恢复边界

| 场景 | 操作与约束 |
| --- | --- |
| 格式 1 程序升级或回退 | [停写、冷备并核验](docs/managed-libraries.md#停写与恢复)，切换经双向验证的程序包，保留最新数据、回执、撤回、`migration.json` 与授权。单独检查 AGY 的 MCP 与 Hook 实际加载路径，退出仍使用旧代码的客户端 |
| 独立库数据恢复 | 使用 [`scripts/core.mjs`](scripts/core.mjs) 管理快照、克隆、搬迁与冻结。原身份恢复须核实当前事件链、最终位置和宿主差异，遵循[离线恢复流程](docs/native.md#离线维护) |
| PM-J1 项目登记、移交与联合恢复 | 仅面向 `init-lab` 新建的独立实验库。无旧项目需要迁移。正式双库拒绝实验标记。实验库按[联合恢复协议](docs/joint-recovery.md)核验宿主证明与检查点，提交后只允许向前恢复并清空旧授权 |
| 历史 DSH 跨格式迁移 | [冻结工具与说明](archive/dsh/README.md)仅保存在源码仓库。运行包不包含该工具链，日常接管无需安装 DSH |

---

## 故障定位

| 现象 | 排查方向 |
| --- | --- |
| 两库可访问，保活却未就绪 | 用当前运行包的 `--status` 查看 `reason`、`supervisorCheckReason` 和心跳，再对照 `--once`。部署任务退出后重新检查，不能仅凭缓存或存活的 PID 判定成功 |
| 宿主连不上或启动拒绝就绪 | 核对 `GET /health` 与 `GET /api/v1/self-check` 的 `ready`、`library_id`、`generation`、`memoryDir` 与 `libraryBinding`；确认未缓存旧端口或已失效授权 |
| 对话历史里有原话，但未自动召回 | 检查工作区真实路径、排除列表、`distill.enabled`、是否被“不要记住”或撤回拦截、是否已过期或为 `search_only` |
| 条件写入返回 `409` 或 `401` | `401` 检查授权是否已轮换或吊销；`409` 检查记录修订冲突或键级取消标记，先调用 `operations/resolve` 与 `memory/resolve` 核实，禁止拿最新修订覆盖未知写 |
| 工作台未体现前端修改 | 修改 `ui/` 后运行 `npm run build:ui` 重新生成 [dist/app.html](dist/app.html) |

---

## 改动与验证入口

| 任务 | 优先阅读或修改 | 验证命令 |
| --- | --- | --- |
| 独立内核存储、学习、召回、V2 接口与单库恢复 | [src/core-store.mjs](src/core-store.mjs) · [src/core-learning.mjs](src/core-learning.mjs) · [src/core-engine.mjs](src/core-engine.mjs) · [src/core-api.mjs](src/core-api.mjs) · [src/core-recovery.mjs](src/core-recovery.mjs) | `npm run test:core` · `npm test` |
| 三宿主契约、守护进程、就绪交接与双库保活 | [src/host-contract.mjs](src/host-contract.mjs) · [src/config.mjs](src/config.mjs) · [src/daemon.mjs](src/daemon.mjs) · [src/server.mjs](src/server.mjs) · [scripts/supervise.mjs](scripts/supervise.mjs) | `npm run test:operations` |
| Jarvis 2.0 与 SecondBrain 联调 | [test/verify-hosts.mjs](test/verify-hosts.mjs) | `npm run test:hosts` · `npm run test:phase2` |
| PM-J1 实验库登记、移交与联合恢复 | [src/project-registry.mjs](src/project-registry.mjs) · [src/project-api.mjs](src/project-api.mjs) · [src/project-transfer.mjs](src/project-transfer.mjs) · [src/project-recovery.mjs](src/project-recovery.mjs) | `npm run test:project` · `npm run test:joint-recovery` |
| 工作台 UI 构建与独立包导出 | [ui/](ui/) · [scripts/build-ui.mjs](scripts/build-ui.mjs) · [scripts/pack-core.mjs](scripts/pack-core.mjs) | `npm run build:ui` · `npm run pack:core -- <dir>` |

完整命令清单见 [README](README.md)。复用或分发代码时请保留 [MIT 许可证](LICENSE) 要求的声明。
