# Prime Memory 架构与接入指南

Prime Memory 使用独立的 Node.js 内置 SQLite 内核，让用户在对话中建立、更正和取消项目约定，同时为 Antigravity、Jarvis 2.0 与 SecondBrain 提供统一的库身份、授权与条件写入能力。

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

每个记忆库由单个本机守护进程协调写入，仅监听回环地址。宿主后端持有对应授权或服务令牌，守护进程统一执行身份校验、范围隔离与事务提交。

```mermaid
flowchart TD
    AGY["Antigravity MCP / Hook"] --> Boot["boot.mjs / hook-client.mjs"]
    JarvisProj["Jarvis 2.0 项目通道"] --> HTTP["server.mjs · 本机 HTTP"]
    JarvisPers["Jarvis 2.0 个人 V2"] --> HTTP
    SB["SecondBrain V2"] --> HTTP
    Boot --> HTTP
    HTTP --> Contract["host-contract.mjs · 内核/身份/就绪校验"]
    Contract --> Engine["core-engine.mjs / core-api.mjs"]
    Engine --> Learn["core-learning.mjs · 许可与项目约定"]
    Learn --> Store["core-store.mjs · prime.sqlite 单事务"]
    Engine --> Store
    Store --> Views["FTS5 / 可选向量 / L2 摘要 / L3 画像"]
```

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

三个宿主使用**同一个独立内核、同一套库身份（`library_id` + `generation`）与就绪约束**，由 PM 侧 [src/host-contract.mjs](src/host-contract.mjs) 统一把关（包括仅允许 `independent` 内核、回环地址白名单、`libraryBinding` 核对与就绪探活）。但各宿主保持各自的正当路径与最小权限，不互相借用凭据或越权读库：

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

## 正式接入、J1 边界与离线恢复区分

- **既有正式库历史事实**：2027-01-02，一套本地部署在备份、停写与副本核验后切换到独立内核（主库 5,994 条记录，3,526 条有效、2,468 条已撤回，3,808 轮缺少独占归属证据的历史隔离保存；详见[切换记录](docs/independent-core-acceptance.md#正式切换记录)）。既有格式 1 库保留其 `migration.json`、授权与双库保活约束。
- **PM-J1 实验边界**：J1 没有老项目，不做项目迁移，仅在 `scripts/project.mjs init-lab` 创建的全新独立实验库中开放第一阶段项目登记、移交与联合恢复。不改正式库、无部署；正式主库、个人库及保活入口拒绝带实验标记的库。
- **现行离线维护恢复 vs 冻结历史迁移**：
  - **现行单库维护与恢复**（`scripts/core.mjs` + `src/core-recovery.mjs`）：用于独立库的 `status`、`grant`、`revoke`、`snapshot`、`clone`、`move`、`freeze` 与带最终位置证明的 `restore`。
  - **现行实验库联合恢复**（`scripts/project-recovery.mjs` + `src/project-recovery.mjs`）：仅面向 PM-J1 实验库，冻结权威原库、核验宿主证明与检查点、发布前可中止、提交后仅允许向前恢复并清空旧授权。
  - **已冻结的历史 DSH 迁移/跨格式回退**（`archive/dsh/`）：包含原 `scripts/migrate.mjs`、`rebind-jarvis.mjs`、`src/core-migrate.mjs`、`legacy-roundtrip.mjs` 与旧专测。仅作历史归档留存，不作为主包运行或日常恢复手段。

---

## 故障定位

| 现象 | 排查方向 |
| --- | --- |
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
