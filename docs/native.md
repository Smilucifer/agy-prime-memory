# 独立内核运行手册

本版本仅支持 Prime Memory 独立内核（`kernel: "independent"`），基于 Node.js 22.16 或更新版本的内置 SQLite、WAL 与 FTS5 运行。不允许 DSH 回退、自动安装或目录探测；保留历史来源标记、响应兼容别名及旧 Antigravity `--import src/esm-shim-register.mjs` 的无副作用兼容入口。后台提取模型默认关闭，离线即可归档、检索历史、更新项目约定、召回、撤回与恢复。

正式主库和个人库应位于插件管理范围之外。双库部署、登录保活、停写和恢复见[双库部署与故障恢复](managed-libraries.md)。

**已有格式 1 双库**　升级独立运行包时保留两库、身份清单、激活清单与授权。不要重新初始化、克隆换代或重新签发凭据。程序回退及版本匹配检查见[受管双库运维手册](managed-libraries.md#停写与恢复)。

**PM-J1 实验边界**　项目登记、移交与联合恢复只在 `scripts/project.mjs init-lab` 新建的[独立实验库](project-wire.md)中开放。J1 没有旧项目需要迁移。格式 1 主库和个人库拒绝实验登记，禁止将实验目录填入双库配置。

## 在独立目录试跑

在插件根目录打开 PowerShell，用以下命令创建隔离临时库。正式使用时由宿主持久化环境变量，或在受管 `config.json` 中显式指定 `kernel: "independent"` 和独立 `memoryDir`。不要把新库放入项目仓库或同步盘中。

```powershell
$env:PLUGIN_ROOT = (Get-Location).Path
$env:PLUGIN_DATA = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $env:PLUGIN_DATA | Out-Null
$env:AGY_PRIME_MEMORY_CONFIG = Join-Path $env:PLUGIN_DATA 'config.json'
Copy-Item ./config.example.json $env:AGY_PRIME_MEMORY_CONFIG
$lib = Join-Path $env:PLUGIN_DATA 'memory'
npm run setup
node src/boot.mjs --http-only
```

普通插件使用 `mcp_config.json` 和 `hooks.json` 自动拉起本机服务。上述命令在前台运行，可用 `Ctrl+C` 停止。守护进程描述文件保存在库目录内，仅允许可信本机后端读取；不得将描述文件或凭据发送给模型、工作台页面或日志。连接前按 [src/host-contract.mjs](../src/host-contract.mjs) 核对回环端口、目录、库身份与代次。

## 日常对话与归档

本机 Hook 与 MCP 使用主库服务令牌。外部对话先由受信宿主处理归档许可，再调用 `POST /api/v1/ingest`。示例中的 `<workspace>` 须替换为项目根目录；确实没有工作区时去掉 `workspacePath` 并显式传入 `"workspaceScope": "none"`。

```json
{
  "source": "host",
  "sessionId": "example-session",
  "workspacePath": "<workspace>",
  "turns": [
    {"role":"user","turnIndex":2,"interaction_id":"i2","content":"以后用 pnpm"},
    {"role":"assistant","turnIndex":3,"interaction_id":"i2","parent_turn_index":2,"content":"好的"}
  ]
}
```

同一来源和会话首次绑定真实路径，重试时保持相同的轮次、角色和内容。拆包回复须显式携带 `parent_turn_index` 与一致的 `interaction_id`；未知回复只归档，冲突证据进入隔离。禁止留存时宿主跳过整组采集；可归档但禁止学习时传入 `"learning_allowed": false`。已外发给远端模型的内容无法本地追回。

- `indexedTurns` 为本次新增归档数，`queuedForDistill` 为本次登记的用户提取任务数，`changes` 给出明确约定的修订或顺序冲突。跨会话更新须携带当时观察到的 `observed_revision`，禁止取最新值重发旧决定。
- 项目内“以后用 pnpm”“这次用 npm”“取消默认包管理器”“以后用 Bun”分别表示长期约定、临时覆盖、取消与新声明；可对当前范围说“暂停使用我的偏好”或“恢复使用我的偏好”；具体偏好支持“记住我喜欢美式咖啡”与“忘记我喜欢美式咖啡”。
- `distill.enabled` 控制学习开关；显式设置 `distill.modelEnabled: true` 才会将获准归档发给配置的 `agy-cli` 或 `direct` 后端。模型只能从同组用户原文选取事实并落为 `search_only`，关闭模型时不积压待发数据。
- 工作台和 MCP 的撤回、恢复均需提供读取时的 `expected_revision`（批量操作提供 `revisions` 映射）。撤回保留历史与防重放标记；彻底擦除与备份销毁需另行处理。

## 宿主授权与条件写入

先停服再管理授权。新建凭据文件仅允许对应宿主后端读取，同来源重新授权会使旧凭据失效。凭据管理与离线维护命令均要求目标库无其他写入进程。

```powershell
$grant = Join-Path $env:PLUGIN_DATA 'demo.grant.json'
npm run core -- grant $lib demo $grant
node src/boot.mjs --http-only
```

宿主使用凭据中的 `token` 作为 Bearer，连接前核对 `GET /api/v1/self-check` 的 `library_id`、`generation`、`grant_id`、`source_id` 与 `capabilities`，并在写入前持久化请求与 `operation_id`。以下示例在服务运行期间于另一终端执行（`$env:DATA` 设为前述 `PLUGIN_DATA`，切勿打印原始凭据）：

```powershell
$lib = Join-Path $env:DATA 'memory'
$g = Get-Content (Join-Path $env:DATA 'demo.grant.json') -Raw | ConvertFrom-Json
$d = Get-Content (Join-Path $lib 'agy-prime-memory-daemon.json') -Raw | ConvertFrom-Json
$uri = "http://127.0.0.1:$($d.port)/api"
$headers = @{Authorization = "Bearer $($g.token)"}
$sc = Invoke-RestMethod "$uri/v1/self-check" -Headers $headers
foreach ($field in @('library_id','generation','source_id','grant_id')) {
  if ($sc.$field -ne $g.$field) { throw 'Wrong library or grant' }
}
$base = @{library_id=$g.library_id;generation=$g.generation;source_id=$g.source_id;grant_id=$g.grant_id}
$save = $base + @{operation_id='save-demo';external_key='pref-demo';if_absent=$true;content='Example preference';recall_policy='search_only'}
Invoke-RestMethod "$uri/v2/memory/upsert" -Method Post -Headers $headers -ContentType 'application/json' -Body ($save | ConvertTo-Json)
```

- 精确查询：`POST /api/v1/memory/resolve` 携带 `external_key`。
- 按修订读正文：`POST /api/v1/tool` 调用 `app_get_record`，在 `args` 中提供绑定、`id` 与 `expected_revision`。
- 操作核实：`POST /api/v2/operations/resolve` 携带 `operation_id`（可选附 `external_key`）；无论原操作终态为 `committed`、`rejected`、`cancelled` 或 `unknown`，正常查询均返回 HTTP 200 与 `ok: true`。
- 授权轮换：同一 `(library_id, generation, source_id)` 轮换 `grant_id` 后，旧令牌立即返回 `401`，新有效授权可凭精确的原操作 ID、原记录 ID 与原修订核实回执、撤回或更新，禁止拿最新修订覆盖未知写。
- 未确认创建与变更：创建结果未知时使用独立操作编号提交 `POST /api/v2/operations/cancel-create`（携带原键和 `target_operation_id`）；已有记录使用 `/api/v2/memory/retire`、`restore` 或 `redeclare`（恢复及新声明须 `user_confirmed: true`，创建前取消的键重新声明须提供 `expected_guard_revision`）。冲突后先停写核实，不可用普通更新绕过。

## 离线维护

本节为**现行独立库离线运维与单库恢复流程**（`scripts/core.mjs` + `src/core-recovery.mjs`）。请使用全新目标路径，操作前先执行 `status` 确认目标库状态。

- `snapshot`：取得一致快照（角色卡等用户原作需单独备份）。
- `clone`：创建新身份库并清空授权、回执与在途任务。
- `move`：冻结原库并保留身份、修订、待办与历史回执，迁移后需重新授权并更新宿主绑定。
- `revoke`：吊销指定来源授权。

```powershell
npm run core -- status $lib
npm run core -- snapshot $lib <new-backup-dir>
npm run core -- clone $lib <new-clone-dir>
npm run core -- revoke $lib demo
npm run core -- move $lib <new-library-dir>
```

恢复演练务必使用测试副本。**`freeze` 会永久停止原库后续写入**，从原库出具最终位置证明与不含记忆正文的事件清单；请将证明保存在独立可信介质上，不得由待恢复快照自行出具证明。缺少可信最终位置时将最后两个参数写为 `-`，恢复结果为 `restricted`，仅开放管理状态诊断：

```text
npm run core -- freeze <original-dir> <proof-file> <events-file>
npm run core -- restore <backup-dir> <new-dir> <proof-file> <events-file>
npm run core -- status <new-dir>
```

恢复会生成全新 `generation`，吊销旧授权并禁止旧归档补跑；受更新或撤回影响的记录进入隔离，键级取消继续生效，无法定位权限或排除变化时整库隔离。角色卡、宿主本机停用状态与未确认意图须单独核对后再重绑。不可用旧快照直接覆盖已产生新写入的库。

> 如需对 PM-J1 独立实验库执行双向移交后的联合恢复，请使用 `npm run project:recovery`（`scripts/project-recovery.mjs`），详见[离线联合恢复协议](joint-recovery.md)。它仅适用于实验库，与上述单库恢复和已冻结的 DSH 归档工具完全独立。

## 联调与三宿主接入

联调使用全新测试目录、测试资料与临时凭据。主包提供的隔离验证命令不含旧 DSH 迁移：

```powershell
npm run test:core
$env:PM_TEST_JARVIS = (Resolve-Path '../Jarvis 2.0').Path
$env:PM_TEST_HUB = (Resolve-Path '../SecondBrain/hub').Path
npm run test:hosts
# 合并运行独立内核 + 双宿主联调（不含迁移）：
npm run test:phase2
```

Jarvis 2.0 联调需已安装的 `tsx` 与项目依赖，SecondBrain 使用 Hub 目录的 `.venv`。测试在独立进程运行，不启动正式客户端、不读写正式库。

### 宿主接入

Antigravity、Jarvis 2.0 与 SecondBrain 遵循[统一的宿主契约](../src/host-contract.mjs)。每条通道单独核对目标库的 `library_id` 和 `generation`。回环地址和端口可能在重启后变化，重连时重新读取描述文件，并按原有权限核验身份。

- **Antigravity (AGY)** 通过 `mcp_config.json`（`src/boot.mjs`）和 `hooks.json`（`src/hook-client.mjs`）接入主库，使用主库 `agy-prime-memory-daemon.json` 服务令牌。旧安装可能直接运行 `src/server.mjs` 并预加载 `src/esm-shim-register.mjs`。该兼容入口不加载 DSH。换版时核对这两个配置中的实际代码目录，并检查常驻 MCP 客户端是否已经重载。
- **Jarvis 2.0（项目通道）**：保留现有 Hook、`/api/v1/ingest` 与 `/api/v1/tool`，连接主库 `agy-prime-memory-daemon.json`，由工作区允许列表严格限制范围。
- **Jarvis 2.0（个人通道）**：保留 Jarvis 个人 V2 接口，连接独立个人库的 `prime-host.json` 并使用 `jarvis2-personal` 专属授权，与项目主库严格分离。
- **SecondBrain**：保留 SecondBrain V2 接口（`GET /api/v1/self-check`、`POST /api/v2/context`、`/api/v2/memory/*`、`/api/v2/operations/*`），通过 `prime_memory_dir` 与 `prime_memory_grant`（`secondbrain` 专属授权）连接主库 `prime-host.json`。仅带 `--context` 的授权可读受限全局上下文，项目记录、外部回写、仅供搜索、已过期与已暂停记忆不提供给该查询。

在两个独立终端各按文首步骤创建隔离库（分别作为测试项目主库与测试个人库），先停服，再分别签发专属授权并启动：

```powershell
# 仅在测试项目主库终端运行
npm run core -- status $lib
npm run core -- grant $lib secondbrain (Join-Path $lib 'secondbrain.grant.json') --context
node src/boot.mjs --http-only
```

```powershell
# 仅在测试个人库终端运行（保持隔离，不复制主库配置或授权）
npm run core -- status $lib
npm run core -- grant $lib jarvis2-personal (Join-Path $lib 'jarvis2-personal.grant.json')
node src/boot.mjs --http-only
```

以下为全新无历史测试资料的 `jarvis-desktop.json` 示例（将示例路径与库 ID 替换为实测值，仅用于隔离测试，切勿覆盖已有正式资料）：

```json
{
  "assistant": true,
  "primeMemory": {
    "descriptorFile": "C:/pm-test/main/memory/agy-prime-memory-daemon.json",
    "libraryId": "pm2:<project-library-id>",
    "excluded": []
  },
  "personal": {
    "secondBrain": "off",
    "memory": {
      "descriptorFile": "C:/pm-test/private/memory/prime-host.json",
      "libraryId": "pm2:<personal-library-id>"
    }
  },
  "workspaces": [
    {"path": "C:/projects/example", "allowed": true, "memory": true, "readOnly": true, "secondBrain": false}
  ]
}
```

SecondBrain 独立测试配置保留自身数据目录，另设以下三项，随后在测试 Hub 环境用 `PrimeMemoryBridge(cfg).rebind_v2(db)` 核实首次绑定并检查 `PrimeMemoryReader(cfg, db=db).health()` 与同步队列（已进入 V2 的宿主不可通过删除授权降级）：

```yaml
prime_memory_enabled: true
prime_memory_dir: "C:/pm-test/main/memory"
prime_memory_grant: "C:/pm-test/main/memory/secondbrain.grant.json"
```

> 每个独立库服务都会在库目录内各自写出私有描述文件 `agy-prime-memory-daemon.json`（含本机服务令牌，限可信后端读取）与公开描述文件 `prime-host.json`（仅发布回环端点、PID、库身份与代次，不含令牌），主库与个人库身份不同。角色卡现行保存在 `<memoryDir>/souls`。严禁将描述文件或授权文件复制到项目目录或暴露给模型。

## 可选向量

默认仅使用 FTS5。将 `embedding.localFeatures` 设为 `true` 时启用本地字符二元组相似度，不下载外部模型。需要语义向量时显式配置 `embedding.remote.enabled`、`baseURL`（HTTPS 或本机回环 HTTP，兼容 `/embeddings` 接口）、`model` 及必要凭据，修改配置后重启服务。

启用远程向量提供方时会发送本次查询与符合自动召回条件的原文；每次最多补算 16 条，在最近 2048 条合格记录中合并检索。禁用、超时或返回无效数据时自动降级为全文检索。服务回包后重新核对可见性、修订与工作区，撤回会使缓存失效；切换向量提供方不会清空学习队列。

## 历史 DSH 迁移与跨格式回退（已冻结至 `archive/dsh/`）

旧版 DSH 迁移与跨格式回退链路已整体冻结至仓库的 `archive/dsh/` 目录，不再随主包运行、发布或参与日常恢复：

- **冻结内容**：`scripts/migrate.mjs`、`rebind-jarvis.mjs`、`src/core-migrate.mjs`、`legacy-roundtrip.mjs`、旧迁移专测及 `archive/dsh/README.md`。
- **归档测试**：`npm run test:migration` 仅在 `archive/dsh/` 目录内执行，不包含在主包 `npm test` 或 `npm run test:phase2` 中。
- **保留的历史事实与边界**：
  - 已完成迁移并激活的原生格式 1 既有库，继续保留库内 `migration.json` 迁移清单、历史来源标记、隔离历史边界与授权/保活约束；
  - 既有库日常备份与恢复走本手册[离线维护](#离线维护)的 `scripts/core.mjs`，不退回旧 DSH 引擎或旧格式；
  - 任何历史迁移或回退核验细节（含归属证明、隔离升级、Jarvis/SecondBrain 历史对账规则）均以 `archive/dsh/README.md` 为准。
