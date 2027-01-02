# Prime Memory 架构与接入指南

Prime Memory 让用户在对话中建立、更正和取消项目约定。用户说“以后统一用 pnpm”，下次在同一个项目问怎么安装依赖时，助手就能拿到这条约定。用户说“这次临时用 npm”，下一次仍沿用 pnpm。整个过程无需打开工作台逐条审批。

| 你想做什么 | 从哪里开始 |
| --- | --- |
| 拉取后先在隔离库验证 | [新库试跑](docs/native.md#在独立目录试跑) |
| 把记忆接到另一个客户端 | [正式接入与新协议](#正式接入与新协议) · [双宿主接入](docs/native.md#宿主接入) |
| 改进记忆的判断、更新或召回 | [独立内核入口](#独立内核入口) · [学习资格和遗忘](docs/independent-core.md#学习资格与遗忘) |
| 运维两库、检查就绪和保活 | [双库部署与故障恢复](docs/managed-libraries.md) |
| 核对切换、回退和故障恢复 | [切换记录](docs/independent-core-acceptance.md#正式切换记录) · [回退步骤](docs/native.md#两个宿主怎样跟随回退包) |
| 参与下一版项目记忆开发 | [项目记忆协议](docs/project-memory.md) · [离线联合恢复](docs/joint-recovery.md) · [Jarvis 2.0 交接单](docs/jarvis-2-handoff.md) · [对抗复核](docs/project-memory-review.md) |
| 参与独立内核开发或规划旧库迁移 | [独立内核设计与迁移计划](docs/independent-core.md) |

## 独立内核入口

新库默认走 [独立引擎](src/core-engine.mjs) 导出的 `PrimeMemoryEngine`。操作示例、离线管理及授权步骤见[运行手册](docs/native.md)。独立测试使用 `npm run test:core`。完整仓库仍保留旧适配器，用于已明确绑定的旧库。

| 职责 | 实现与验收 |
| --- | --- |
| 选择运行时 | [配置](src/config.mjs) 确认目录和内核，[服务](src/server.mjs) 按选择加载。Hook 复用同一配置。独立发行目录不包含旧适配器 |
| L0 到 L1 | [采集和学习](src/core-learning.mjs) 按来源、会话、消息和父轮次核对资格。明确决定、会话归档和待提取任务在同一事务完成 |
| 撤回与恢复 | [主库](src/core-store.mjs) 保存库身份、修订、证据、操作回执、取消标记和派生任务。[条件写入](src/core-api.mjs) 区分历史终态与当前版本 |
| 召回与派生 | [引擎](src/core-engine.mjs) 先检查工作区、时效和可见性，再按预算组织上下文。按范围版本发布 L2 项目摘要与 L3 全局偏好 |
| 运维 | [管理命令](scripts/core.mjs) 调用[恢复模块](src/core-recovery.mjs)。`status` 输出记录、隔离历史、来源统计、回退阻断项与脱敏授权摘要；备份、克隆和搬迁有不同的身份与授权语义 |
| 可选检索 | [向量检索](src/core-vectors.mjs) 只编码允许自动召回的本地记录。模型返回后按当前范围和修订再次核实，失败时降级到全文检索 |
| 宿主 | [双端联调](test/verify-hosts.mjs) 真实加载 Jarvis 2.0 的个人库模块和 SecondBrain 的队列。凭据只交给本机后端，每个来源独立授权，同库同代轮换 `grant_id` 时旧令牌立即失效而新授权可凭精确回执与修订继续撤回/更新。参见[测试库配置](docs/native.md#第二阶段联调) |
| 旧库 | [离线迁移](src/core-migrate.mjs) 与 [迁移命令](scripts/migrate.mjs) 核对独立库绑定历史证明，提供兼容性演练（`rehearsal`）、可逆历史隔离与批量核验（`verify-history`）、Jarvis v1 遗忘墓碑迁移，以及前置检查防冻结的回退与恢复入口（`rollback-check`/`rollback`/`rollback-retry`/`rollback-abort`/`verify`）。[旧格式回放与核验](src/legacy-roundtrip.mjs) 对照冻结检查点复读导出物并保持 `recordsOnly`/原生历史来源区分。参考[双向演练步骤](docs/native.md#从旧库副本导入)和[回归用例](test/verify-migration.mjs) |
| 回归 | [真实服务](test/verify-core.mjs)、[事件排列](test/verify-orders.mjs)、[恢复](test/verify-recovery.mjs)、[独立目录与进程中断](test/verify-clean.mjs) |

## 正式接入与新协议

2027-01-02，一套本地部署在备份、停写和副本核验后切换到独立内核。主库 5,994 条记录，3,526 条有效，2,468 条已撤回。缺少独占归属证据的 3,808 轮历史隔离保存。两个宿主已接入，双向回退在副本完成。见[切换范围和限制](docs/independent-core-acceptance.md#正式切换记录)。拉取源码不会自动迁移现有库。

```text
当前的 Jarvis 2.0
  项目会话 → 工作区授权 → 主库 Hook 与归档 → 原生项目约定
  个人保存与查询 → 个人专用授权 → 独立个人库
当前的 SecondBrain
  业务数据库与同步队列 → 专用授权 → 主库条件写入与受限上下文
```

项目按本机资料授权。某次切换只启用三个仓库，其他可信仓库也可单独加入。项目记忆许可和工作树写权限分开。现有工作区采用真实路径，当前内核不会替 Jarvis 创建项目文件。

**PM-J1 第一阶段仅开放独立实验库，正式服务继续使用格式 1。** [实验库初始化](docs/project-wire.md)在全新目录中记录库标识、代次和真实路径。离线命令和内核都核验实验资格，登记事务会再检查一次。首次登记才升级至格式 2 并生成检查点。主库和个人库的启动与保活拒绝带实验标记的库，即使格式仍为 1。普通复制、迁移和单库回退不能取得实验资格。联合恢复在验证源库与新目标后，才为新代次重建实验标记。

Jarvis 统一精简页和工程页的工作空间，维护私有文档或明确获准的仓库 Markdown。PM 负责受权归档、个人记忆、原生项目知识、跨客户端归属和操作核实。一个范围只有一个当前知识来源。移交时同时切换写入、主动检索和调用前注入，防止旧约定重新出现。

- [独立库操作与报文](docs/project-wire.md)覆盖 PM 实际实现。离线登记和凭据轮换见 [project-registry](src/project-registry.mjs)，请求与回执见 [project-api](src/project-api.mjs)，移交与限制见 [project-transfer](src/project-transfer.mjs)。新范围使用同一 SQLite 中的独立历史、条目与操作表，旧 Hook、工具和派生任务通过真实路径检查排除受管范围。
- [离线联合恢复协议](docs/joint-recovery.md)由 [project-recovery](src/project-recovery.mjs) 与 [project-recovery CLI](scripts/project-recovery.mjs) 实现。该流程冻结权威原库并核验独立当前受信任宿主证明、发布确认、范围身份、检查点与单次消耗的同目标围栏，决定前可中止，进入不可逆提交后仅允许向前恢复，恢复后清空全部旧授权并要求重新签发。宿主须独立核验私有文档版本与摘要、撤回历史、控制端、本机停写与队列状态。旧 v1 回退与单库 v2 恢复继续阻断。
- [接口与状态转换](docs/project-memory.md) 规定现有 v1 项目链路和新协议的边界，包含请求、回执和断点恢复。
- [Jarvis 会话交接](docs/jarvis-2-handoff.md) 按文件列出改造步骤和联调证据。
- [复核与设计样例](docs/project-memory-review.md) 记录三项现有行为复现、八项设计验收以及 [rehearse-project-copy.mjs](test/rehearse-project-copy.mjs) 和 [rehearse-joint-copy.mjs](test/rehearse-joint-copy.mjs) 的本地隔离演练脱敏汇总。演练与样例均不连接正式库，不构成真实宿主认证。

## 旧适配器参考

**下文仅用于维护 legacy 适配器。** 旧表名、扫描、v1 外部写入和待提取队列均有版本差异。当前独立库请按[运行手册](docs/native.md)操作。

## 设计取舍

- **对话优先。** 召回有时间和长度预算。慢查询可以少注入一些上下文，模型提取放到后台，主对话不必等它结束。
- **历史与当前约定分开。** 会话索引回答“当时说过什么”，长期记忆回答“现在该沿用什么”。用户改主意时，更新当前约定即可，历史对话仍有回查价值。
- **先确定归属，再做汇总。** 同一个用户在不同仓库可能采用不同工具。即使检索时按项目过滤，一旦项目事实被写进共享画像，其他项目仍会读到它。因此提取、汇总和召回都要检查范围。

## 本地验证

使用 Node.js 22.16.0 或更高版本，在仓库根目录运行以下命令。

```sh
npm ci
node ./scripts/setup.mjs --target=data
npm run test:lifecycle
```

`npm ci` 安装开发和 UI 构建依赖。[setup.mjs](scripts/setup.mjs) 检查本机可复用的运行时，缺失时安装到插件数据目录的 `runtime/`。运行时依赖及版本范围见 [runtime-setup.mjs](src/runtime-setup.mjs)。首次安装可能需要联网。

[生命周期测试](test/verify-lifecycle.mjs) 在临时目录创建两个项目、独立记忆库和会话索引，通过真实引擎和本机模拟模型验证写入、召回与恢复。它不需要用户的模型账号。读代码时可先找 `ordinary conversation updates project decisions` 用例，再沿 `ingestExternalTurns` 和 `handlePreInvocation` 进入引擎。

> **试跑自己的宿主之前先隔离数据。** 旧适配器可能复用已有 DSH 记忆库。用 `AGY_PRIME_MEMORY_CONFIG` 指向仓库外的测试配置，显式设置独立的 `dshMemoryDir`、`sessions.dbPath` 和 `soul.dataDir`。如需隔离历史来源，参照上述测试同时使用临时用户目录并关闭 `sessions.includeDsh`。配置字段见 [config.example.json](config.example.json)。

## 进程与职责

默认部署中，同一个记忆目录由一个本机守护进程管理。宿主负责会话身份、工作区和消息交付，守护进程负责判断哪些信息可以记住、如何保存，以及什么时候能再次使用。

```mermaid
flowchart TD
    MCP["Antigravity MCP / 工作台"] --> Boot["boot.mjs · stdio 代理"]
    AGY["Antigravity 事件"] --> Hook["hook-client.mjs"]
    Boot --> HTTP["server.mjs · 本机 HTTP"]
    Hook --> HTTP
    Host["Jarvis 或其他宿主的后端"] --> HTTP
    HTTP --> Engine["PrimeMemoryEngine"]
    Engine --> Index["会话索引 · 原话与待交接引用"]
    Index -->|外部轮次| Dispatch["DistillDispatch"]
    Dispatch --> Plan["MemoryLifecycle.plan"]
    Engine -->|原生增量对话| Plan
    Plan -->|明确的项目约定| Choice["按工作区和主题更新"]
    Plan -->|其余可用证据| Runner["ScopedRunner · 模型蒸馏"]
    Runner -->|有用户证据的默认值| Choice
    Runner -->|普通记忆| L1["L1 原子记忆"]
    Choice --> L1
    Engine -->|检索与可见性判断| L1
    Runner -->|仅共享材料| Shared["L2 场景与 L3 画像"]
```

- **启动与复用**。[boot.mjs](src/boot.mjs) 默认进入 [server.mjs](src/server.mjs) 的 stdio 代理。代理探测已有服务，必要时拉起 [daemon.mjs](src/daemon.mjs)。后者在记忆目录争用启动锁，获锁者初始化引擎，其他进程等待现有实例就绪。关闭一个代理不会关闭共享服务。
- **原生事件**。[hooks.json](hooks.json) 将三个事件交给 [hook-client.mjs](src/hook-client.mjs)。它读取服务描述文件并短时等待。服务未就绪或超时时返回空结果，让对话继续。它不负责启动服务。
- **运行时适配**。[engine.mjs](src/engine.mjs) 组装 `dsh-prime-memory` 的存储、检索、向量服务和蒸馏器。[scoped-runner.mjs](src/scoped-runner.mjs) 在提取和汇总时施加本项目的工作区与可见性规则。升级运行时要验证这层适配，尤其是待处理消息、回调时机和写入接口。
- **工作台与角色卡**。[ui/](ui/) 通过 MCP 工具展示和管理数据。[Soul](src/soul/) 单独维护角色卡、绑定与暂停状态。关闭记忆召回后，角色卡仍可独立工作。需要整段会话隔离时，宿主应在调用前执行排除策略。

## 数据放在哪里

[config.mjs](src/config.mjs) 分别解析插件数据目录和记忆目录。前者可由 `PLUGIN_DATA` 指定。后者优先使用 `dshMemoryDir`，否则探测 DSH 的 `memory/`，最后回退到插件数据目录的 `memory/`。排查问题时先确认实际路径。

| 数据 | 默认位置或归属 | 读写约定 |
| --- | --- | --- |
| 会话索引 | 插件数据目录的 `sessions-index.db` | `sessions`、`turns` 和全文索引支持历史回查。外部轮次的 `pm_dispatch` 只存引用和调度信息。 |
| L0 与 L1 | 记忆目录的 `memory.db` | 运行时管理对话切片和原子记忆。L1 支持 FTS5 检索，可选向量增强。宿主通过接口读写。 |
| L2 与 L3 | 记忆目录下的场景文档、工作及聊天画像 | 属于共享上下文。当前插件在自动汇总和手动刷新时都过滤工作区专属记录，已有共享文档保留原归属。 |
| 提取缓冲与进度 | 记忆目录的 `pending.json`、`agy-transcript-cursors.json` | 前者含待处理消息，后者记录增量进度。二者不能互相替代。 |
| 进程与诊断 | 记忆目录的 `agy-prime-memory-daemon.json`、`agy-recall-trace.jsonl` | 服务描述文件含凭据。新召回追踪记录会话摘要标识、查询长度、耗时与命中元数据。不要把运行数据提交进仓库。 |

> **同时使用个人库和项目库时**，请为每个库指定独立的 `dshMemoryDir`、`sessions.dbPath` 和 `soul.dataDir`，同时限制各自可扫描的历史来源。共用 `PLUGIN_DATA` 时只改记忆目录，默认会话索引仍然共用，另一个库可以读到原库的历史，相同轮次也可能被当成重放。不要把共享索引整份复制到每个库。

**会话历史与长期记忆有不同的保留语义。** 识别到“不要记住”时，当前实现会跳过该用户消息和同批对应回复的自动学习。旧适配器不提取缺少同组用户许可的分包回复。新内核可核对带父轮次的分包，要求完全不留存时在采集前跳过整组。开启会话索引时，清洗后的对话仍可按授权回查。配置远程蒸馏或向量服务时，相应输入可能离开本机。后续设计与验证见[学习资格与遗忘](docs/independent-core.md#学习资格与遗忘)和[对抗式验收清单](docs/independent-core-acceptance.md)。

## 一条约定的生命周期

以同一工作区的包管理器为例。下表描述 `work` 或 `auto` 模式、蒸馏已开启时的行为。

| 对话或事件 | 怎样处理 | 下次询问安装依赖时 |
| --- | --- | --- |
| 以后统一用 pnpm。 | 识别包管理器主题，写入项目约定 | pnpm |
| 这次临时用 npm。 | 本轮避开旧约定，不改长期值 | pnpm |
| 以后不用 pnpm 了，改用 Bun。 | 更新同一主题的值和版本 | Bun |
| 取消包管理器的默认设置。 | 保留撤销标记及消息顺序 | 不再注入该约定 |
| 较早的 pnpm 消息在断线后补到 | 旧轮次不能覆盖更新的撤销 | 仍无默认值 |
| 新消息明确要求以后统一用 pnpm | 重新启用并更新版本 | pnpm |

### 写入规则

1. [decisions.mjs](src/decisions.mjs) 的 `distillPlan` 把用户的明确声明与可交给模型的证据分开。先检查整条消息的拒绝记忆指示，再处理临时要求、编辑指令和助手建议。短句规则有意限制匹配范围，复杂表达交给模型判断。
2. [memory-lifecycle.mjs](src/memory-lifecycle.mjs) 让直接声明、手动添加的可识别 `project_rule` 和模型提取的可识别项目默认值共用 `apply → write`。模型给出的默认值需要同一批次中的用户消息支持。普通事实仍走常规 L1 写入。
3. 用真实工作区路径和规范化主题生成稳定记录 ID，按 ID 串行更新。同一会话有可比的轮次号时按轮次排序，其他情况按消息时间比较。即使先收到撤销，也要记下顺序，避免迟到的原声明重新生效。
4. `chat` 和 `work` 表示记忆内容的类别。全局或工作区表示记录的可见范围。两者分开判断。工作区内的提取批次由来源、会话和真实路径共同区分，防止同名会话混入同一模型请求。

### 召回规则

- `SessionStart` 按配置加载 L3 画像和 L2 场景导航。`PreInvocation` 可以补发缺失的画像，并用当前用户输入限时检索 L1。未安装向量模型时仍有全文检索。
- [memory-policy.mjs](src/memory-policy.mjs) 和 `MemoryLifecycle.visible` 在返回前重新核对工作区、有效期、当前内容和主题归属。缺少工作区时只召回全局记录。当前约定或撤销标记会遮住同主题的旧记录。
- 自动召回跳过仅供检索、过期、疑似过期及尚未生效的记录。`memory_search` 可查仅供检索的记录，`includeHistory` 可放宽时间和撤销过滤，工作区限制仍然生效。需要完整变更过程时查会话原话，L1 的原地更新不会保留每一版正文。
- 同一会话内按版本与内容去重，再应用条数和字符预算。HTTP 响应触发 `finish` 后才登记已发送的内容。响应提前中断可重试。宿主收到的历史信息仅作上下文参考，当前用户要求与现场证据优先。

## 宿主接入

### 选择一条写入路径

| 数据来源 | 调用入口 | 谁负责交付 |
| --- | --- | --- |
| Antigravity 原生对话 | `POST /hook/stop`，传 `conversationId`、`transcriptPath` 和工作区 | 服务先回复空结果，再由 [transcript-parser.mjs](src/transcript-parser.mjs) 按游标增量读取对话文件。 |
| Jarvis 或自建客户端的对话 | `POST /api/v1/ingest`，提交已完成的用户与助手消息 | 宿主保存会话与轮次标识，确认写入前可重试。不要同时通过原生 Stop 上报同一轮。 |
| 外部系统已有的结构化事实 | `POST /api/v1/memory/upsert` 和 `POST /api/v1/memory/retire` | [external-memory.mjs](src/external-memory.mjs) 按 `source_id` 和 `external_key` 定位记录。需要仅供查询时传 `recall_policy` 为 `search_only`。 |

**结构化写入的重试限制。** 同一外部标识可以复用记录 ID，但当前 `upsert` 重放可能增加版本或恢复已撤回记录，`retire` 的 `noop` 也可能出现在写入失败时。宿主应保留原始标识和待核实状态。已有可信 ID 时可用 `app_get_record` 核对当前内容及撤回标记。归属或结果不明时停止重发。下文按轮次重试的规则只适用于对话归档。

### 从一个新客户端走通对话

1. **启动**。使用 MCP 时按 [mcp_config.json](mcp_config.json) 启动 `src/boot.mjs`。仅使用 HTTP 时可在宿主后端运行 `node ./src/daemon.mjs`。已有健康实例时，新启动的进程会正常退出。以服务探活结果判断可用性。
2. **探活**。宿主后端读取记忆目录下的 `agy-prime-memory-daemon.json`，使用其中的本机地址和端口。请求携带 `Authorization: Bearer <token>`，JSON 请求使用 `Content-Type: application/json`。对 `GET /health` 确认 `ready` 为真，并核对 `dshMemoryDir` 与预期一致。服务重启后重新读取描述文件。
3. **召回**。会话建立时调用 `POST /hook/session-start`，传 `conversationId` 和 `workspacePath`。每次调用模型前向 `POST /hook/pre-invocation` 再传 `lastUserInput`。按顺序读取 `injectSteps[].systemMessage.systemMessage`，与原始输入分开传递。空结果时继续对话。
4. **回写**。模型正常完成后只回传用户原话和最终回复。排除注入的记忆、宿主规则和取消或失败的输出。先确定稳定的消息编号再发送，重试时保持原值。

以下是一次可重复的验收。使用空的测试库，开启会话索引、召回与蒸馏，模式设为 `auto`。把两个请求里的 `/work/demo` 换成同一个真实项目根目录。

**第一轮结束**，向 `POST /api/v1/ingest` 发送以下请求体。

```json
{
  "source": "desktop",
  "sessionId": "desktop-demo-001",
  "workspacePath": "/work/demo",
  "turns": [
    { "turnIndex": 0, "role": "user", "content": "这个仓库以后统一用 pnpm。" },
    { "turnIndex": 1, "role": "assistant", "content": "收到。" }
  ]
}
```

首次应看到 `ok` 为真、`indexedTurns` 为 2。原样重发应为 0，`totalIndexedTurns` 仍为 2。明确约定可以直接写入，`queuedForDistill` 为 0 也可能是正常结果。

**同一项目开启新会话**，在约定写入完成后向 `POST /hook/pre-invocation` 发送以下请求体。

```json
{
  "conversationId": "desktop-demo-002",
  "workspacePath": "/work/demo",
  "lastUserInput": "这个项目怎么安装依赖？"
}
```

检查 `injectSteps` 中的 `<relevant-memories>` 是否包含 `pnpm`。再换一个空项目和新的会话 ID，该约定应消失。使用新的会话 ID 可以避免把同一会话内的去重误判成工作区隔离。

### 身份与权限边界

- 同一场对话的 Hook `conversationId` 和写入 `sessionId` 建议使用同一个稳定 ID。索引以 `session_id` 为主键，首次写入后绑定来源与工作区。多宿主共享索引时自行给 ID 加来源前缀或使用全局唯一 ID。切换到另一个项目时新建会话。
- 对同一个工作区持续传入根目录。排除规则按真实路径和目录边界匹配，包括 Windows 目录联接。确实没有项目时，外部写入显式传 `"workspaceScope": "none"`。不要用它绕过工作区限制。
- 应用排除列表时，`SessionIndexManager.applyExcludedWorkspaces` 会删除匹配会话的索引消息并将会话标为已排除。它不会清除源对话文件或整个长期记忆库。宿主若只想暂停提取，应使用蒸馏开关。
- 只有受信任的宿主后端持有守护进程令牌。只向界面或模型开放所需工具，保留服务端的本机 Host 校验。内部模型代理 `/v1/chat/completions` 使用独立凭据。[agy-llm-proxy.mjs](src/agy-llm-proxy.mjs) 启动内部模型时设置 `PRIME_MEMORY_BYPASS=1`，防止蒸馏再次触发记忆采集。
- 开发管理工具可调用 `POST /api/v1/tool`，请求体如 `{"name":"memory_status","args":{}}`。检查响应的 `ok` 和 `isError`，从 `result` 取值。对 `memory_add` 和 `memory_search` 传入宿主确认过的 `workspacePath`。宿主和工具参数指向不同项目时，服务会拒绝请求。

## 交付与恢复

持久化交接适用于**启用会话索引的外部对话**。原生对话按文件游标读取。关闭索引后，外部写入也改用按来源、会话和工作区区分的游标，不再具备相同的补洞和持久化交接能力。

1. [session-index.mjs](src/session-index.mjs) 在同一 SQLite 事务中插入对话行和符合条件的 `pm_dispatch` 引用。唯一键是 `(session_id, turn_index, role)`。重复消息不覆盖原文，较小的缺失轮次可以补到。不要只看最大轮次号来判定全部送达。
2. [distill-dispatch.mjs](src/distill-dispatch.mjs) 按目标记忆库和会话分批交接，优先处理明确约定。若模型还在处理，后续更正仍可先行生效。外部调用可以在后台工作结束前收到归档回执。
3. 对需要模型的消息，缓冲文件可读回并核对，或消息已被消费后，才确认相应交接。缓冲文件损坏时保留原文件和未完成的引用。重启后重试，并重新检查目标库及工作区排除规则。
4. 暂停蒸馏会保留已有待办，暂停期间新归档的轮次不会因重放自动补写长期记忆。索引版本不受支持或文件损坏时，先保留原件并排查，不要自动删库重建。

丢失 HTTP 回执后，宿主可用相同的消息标识重发。需要确认内容时，通过 `app_session_read` 回读对应轮次，核对工作区、来源、角色和清洗后的正文。会话索引单条正文上限为 24,000 个字符。相同标识下内容不一致时保留冲突供排查。

| 观察值 | 可以确认什么 |
| --- | --- |
| 写入返回的 `indexedTurns` | 本次新增归档条数。检查 `skipped` 和 `reason` 区分工作区排除等情况。 |
| 写入返回的 `queuedForDistill` | 本次响应前交给提取器的消息数。后台可能仍在继续。 |
| `memory_status` 的 `distill.handoffCount` | 当前记忆库仍待确认的交接引用数。 |
| `memory_status` 的 `distill.pendingCount` | 提取器缓冲区中的消息数。它与待交接数可能重叠。 |

这些计数都不能证明模型生成了多少条记忆。验证最终效果时，结合 `memory_search` 和一次新会话的自动召回。

## 故障定位

| 现象 | 先查什么 |
| --- | --- |
| 服务启动了，宿主仍然连不上 | 比对 `/health` 的 `ready`、`configPath` 和 `dshMemoryDir`。确认宿主没有缓存旧端口与令牌。 |
| 历史里有原话，召回里没有 | 先查蒸馏开关、工作区和两类待办，再查约定是否撤销、过期、仅供检索，或在当前会话已经发送。追踪中的 `timeout`、`empty`、`suppressed` 对应超时、无可用命中和去重。 |
| 修改代码后仍是旧行为 | 重启对应守护进程。`codeVersion` 根据包版本和部分入口文件的元数据计算，单独修改其他模块可能不会触发自动重启。 |
| 工作台没有反映 UI 修改 | 编辑 [ui/](ui/) 后运行 `npm run build:ui`，一起提交生成的 [dist/app.html](dist/app.html)。 |

## 改动入口

| 任务 | 优先修改或阅读 | 验证命令 |
| --- | --- | --- |
| 支持新的约定表达、撤销或主题别名 | [decisions.mjs](src/decisions.mjs) · [memory-lifecycle.mjs](src/memory-lifecycle.mjs) | `npm run test:lifecycle` |
| 接入新宿主或修改守护进程 | [server.mjs](src/server.mjs) · [daemon.mjs](src/daemon.mjs) | `npm run test:singleton` · `npm test` |
| 调整历史索引或重试逻辑 | [session-index.mjs](src/session-index.mjs) · [distill-dispatch.mjs](src/distill-dispatch.mjs) | `npm run test:sessions` · `npm run test:lifecycle` |
| 接入结构化数据源 | [external-memory.mjs](src/external-memory.mjs) | `npm run test:external` |
| 修改工作台或角色卡 | [ui/](ui/) · [src/soul/](src/soul/) | `npm run test:app` · `npm run test:soul` |

例如，要让“依赖管理工具”和“包管理器”指向同一约定，先在生命周期测试中用一个名称声明、另一个名称更正并撤销，再扩展 `topicKey` 的映射。补测临时例外、迟到消息和另一个项目。这样可以验证不同表达确实更新了同一条约定。

安装、配置和完整验证命令见 [README](README.md)。复用或分发代码时请保留 [MIT 许可证](LICENSE) 要求的声明。
