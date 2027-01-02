# 独立内核运行手册

本版使用 Node.js 22.16 或更新版本的内置 SQLite、WAL 与 FTS5。模型默认关闭。没有远端账号时仍可归档、检索历史、更新项目约定、召回、撤回和恢复。

正式主库和个人库应位于插件管理范围之外。部署、登录保活、停写和还原见[双库部署与故障恢复](managed-libraries.md)。

已登记的 PM-J1 项目只走[独立库专用接入方式](project-wire.md)。以下主库接入、迁移与单库回退操作适用于原来的未登记格式。第一阶段只有 `init-lab` 新建的独立实验库可登记项目。主库和个人库保持格式 1，禁止将实验目录填入双库配置。

## 在独立目录试跑

在插件根目录打开 PowerShell。用下面的命令创建临时库。正式使用时让客户端持久化这两个环境变量，或在插件数据目录中的 config.json 指定 kernel 为 independent 和独立的 memoryDir。不要把新库放入旧库、项目仓库或同步盘里。

```powershell
$env:PLUGIN_ROOT = (Get-Location).Path
$env:PLUGIN_DATA = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $env:PLUGIN_DATA | Out-Null
$env:AGY_PRIME_MEMORY_CONFIG = Join-Path $env:PLUGIN_DATA 'config.json'
Copy-Item ./config.example.json $env:AGY_PRIME_MEMORY_CONFIG
$lib = Join-Path $env:PLUGIN_DATA 'memory'
node scripts/setup.mjs
node src/boot.mjs --http-only
```

普通插件使用 mcp_config.json 和 hooks.json 自动拉起本机服务。上面的测试命令在前台运行，可用 Ctrl+C 停止。守护进程描述文件在库内，只允许可信本机后端读取。不要把描述文件或凭据发送给模型、工作台页面或日志。核对描述文件中的目录、库和代次后，仅连接它所描述的回环端口。

## 日常对话与归档

本机 Hook 和 MCP 使用本机服务令牌。外部对话先由受信宿主处理归档许可，再调用 POST /api/v1/ingest。示例中的 workspacePath 需替换成项目根目录。如果确实没有工作区，去掉它并显式给出 workspaceScope 为 none。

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

同一个来源和会话首次绑定真实路径。重试保留相同的轮次、角色和内容。拆包回复需显式携带父轮次与一致的互动标识。未知回复只归档，冲突证据被隔离。旧版单次完整问答可使用同一或连续编号。禁止留存时宿主跳过整组采集。可归档但禁止学习时给出 learning_allowed 为 false。已外发内容无法本地追回。

- indexedTurns 是本次新增的归档数。queuedForDistill 是本次登记的用户提取任务数。changes 给出明确约定的修订或顺序冲突。跨会话更新需携带当时已观察到的 observed_revision，禁止取最新值重发旧决定。
- 项目内“以后用 pnpm”“这次用 npm”“取消默认包管理器”“以后用 Bun”分别表达长期约定、临时覆盖、取消和新声明。可对当前范围说“暂停使用我的偏好”或“恢复使用我的偏好”。具体偏好支持“记住我喜欢美式咖啡”和“忘记我喜欢美式咖啡”。规则只覆盖明确句式。
- distill.enabled 控制学习。显式设置 distill.modelEnabled 为 true 才会把允许的归档发给配置的 agy-cli 或 direct 后端。模型只能选择同组用户原文形成仅供检索的事实。模型关闭时不会为以后积压待发数据。没有向量服务时使用全文搜索。L2 汇总同项目有效记录，L3 只收录全局偏好。
- 工作台和 MCP 的撤回、恢复需要读取时的 expected_revision，批量操作使用 revisions 映射。撤回保留历史与阻止旧证据重放所需的信息。彻底擦除及备份销毁需要另行处理。

## 宿主授权与条件写入

先停服。新建凭据文件只能由对应宿主后端读取。相同来源重新授权会使旧凭据失效。凭据管理和离线维护命令都要求该库没有其他写入者。

```powershell
$grant = Join-Path $env:PLUGIN_DATA 'demo.grant.json'
node scripts/core.mjs grant $lib demo $grant
node src/boot.mjs --http-only
```

宿主使用凭据文件里的 token 作为 Bearer，核对 GET /api/v1/self-check 的 library_id、generation、grant_id、source_id 和 capabilities。写入前持久化请求和操作编号。下面的例子在服务运行期间从另一个终端执行，将 DATA 设置为上述测试的 PLUGIN_DATA，且不要打印原始凭据。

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

精确查询使用 POST /api/v1/memory/resolve 加 external_key。按修订读正文使用 POST /api/v1/tool 和 app_get_record，在 args 中提供绑定、id 和 expected_revision。操作核实使用 POST /api/v2/operations/resolve 加 operation_id（可选附 external_key 核对原键；无论原操作终态为 `committed`、`rejected`、`cancelled` 或 `unknown`，正常查询均返回 HTTP 200 与 `ok: true`）。同一 `(library_id, generation, source_id)` 轮换 `grant_id` 后，旧令牌立即返回 `401`，新有效授权可继续凭精确的原操作 ID、原记录 ID 与原修订核实回执、撤回或更新，不得拿最新修订覆盖未知写。创建结果未知时使用独立操作编号提交 POST /api/v2/operations/cancel-create，并带原键和 target_operation_id。已有记录使用 /api/v2/memory/retire、restore 或 redeclare，提供原键、id 和 expected_revision。恢复及新声明需 user_confirmed 为 true。创建前取消的键重新声明时提供 expected_guard_revision。冲突后先停止应用并核实。不要用普通更新或旧接口绕过。

## 离线维护

使用全新目标路径。snapshot 取得一致快照，单独备份角色卡文件。clone 创建新库并清空授权、回执和在途任务。move 会冻结原库并保留身份、修订、待办和历史回执，需重新授权、更新宿主绑定。以下命令分别演示不同操作，先执行 status 确认目标。

```powershell
node scripts/core.mjs status $lib
node scripts/core.mjs snapshot $lib <new-backup-dir>
node scripts/core.mjs clone $lib <new-clone-dir>
node scripts/core.mjs revoke $lib demo
node scripts/core.mjs move $lib <new-library-dir>
```

恢复演练务必使用测试副本。**freeze 会停止原库后续写入。** 它从原库出具最终位置证明和不含记忆正文的事件清单。将证明放到独立可信介质，保管等级与库相同。不得用待恢复快照自行出具证明。没有可信最终位置时将最后两个参数都写为短横线，结果为 restricted，只允许查看管理状态。

```text
node scripts/core.mjs freeze <original-dir> <proof-file> <events-file>
node scripts/core.mjs restore <backup-dir> <new-dir> <proof-file> <events-file>
node scripts/core.mjs status <new-dir>
```

恢复生成新代次，吊销旧授权并禁止旧归档补跑。更新和撤回影响的记录进入隔离，键级取消继续生效。权限、排除或来源变化无法定位时整库隔离。完整性检查依赖管理员提供的可信证明。角色卡、宿主本机停用状态、未确认意图需单独核对，确认后再重绑。对已经产生新写入的库，不可用旧快照或旧适配器直接覆盖。

## 第二阶段联调

联调使用全新测试目录、测试资料和临时凭据。完整源码仓库提供以下验证命令。

```powershell
npm run test:core
$env:PM_TEST_JARVIS = (Resolve-Path '../Jarvis 2.0').Path
$env:PM_TEST_HUB = (Resolve-Path '../SecondBrain/hub').Path
npm run test:hosts
npm run test:migration
```

合并运行用 `npm run test:phase2`。Jarvis 2.0 需要已安装的 tsx 和项目依赖，SecondBrain 使用 Hub 目录的 .venv。迁移演练使用已安装的旧适配包生成合成数据，独立包和 test:core 不需要它。测试在独立进程运行，覆盖宿主后端与服务交互，不启动正式客户端。

### 宿主接入

以下为**现行接入方式**。在两个独立终端各执行一次文首试跑步骤，每次使用新生成的 `PLUGIN_DATA` 和配置，记下各自的 `$lib`。一端作为项目主库，另一端仅作 Jarvis 个人库。先关闭两个测试服务，在相应终端各选一条授权命令。使用旧库副本时须先完成导入和激活。不要对正式目录执行。

```powershell
# 仅在项目主库终端运行
node scripts/core.mjs status $lib
node scripts/core.mjs grant $lib secondbrain (Join-Path $lib 'secondbrain.grant.json') --context
node src/boot.mjs --http-only
```

```powershell
# 仅在个人库终端运行
node scripts/core.mjs status $lib
node scripts/core.mjs grant $lib jarvis2-personal (Join-Path $lib 'jarvis2-personal.grant.json')
# 保持当前终端的隔离环境，不复制主库配置或授权
node src/boot.mjs --http-only
```

- Jarvis 2.0 的独立测试资料在 jarvis-desktop.json 的 personal.memory 中指定 descriptorFile 和 libraryId。descriptorFile 填测试库内 prime-host.json 的绝对路径，libraryId 填 `pm2:<library_id>`。个人库与项目库必须分开。个人记忆只允许显式保存，仅供搜索。优先级进入个人库，提醒时间按资料留在 Jarvis 本机。主进程在描述文件旁读取对应授权。操作与本机停用记录存在该资料的 jarvis-personal-memory.sqlite。
- SecondBrain 测试配置的 prime_memory_dir 指向测试库，prime_memory_grant 指向第二份授权的绝对路径。Hub 使用 GET /api/v1/self-check、POST /api/v2/context 和带条件的 v2 同步接口。只有 --context 授予全局上下文读取权限。项目记录、外部回写、仅供搜索、已过期和已暂停的记忆不提供给该查询。关闭自动召回也会停止分享。队列进入 v2 后停用旧接口回退。新授权遇到旧的未决操作时保留冲突，不能改用最新修订重发。
- `prime-host.json` 只发布回环连接信息和库身份。个人库与 SecondBrain 后端各读取相应库的此文件和自己的授权。现有 Jarvis 项目通道另用主库的 `agy-prime-memory-daemon.json`，其中有服务凭据，限可信后端读取。不要把这些文件复制到项目目录或交给模型。主进程核对路径、回环端点、PID、库、代次与来源权限。

以下是全新、无历史的 Windows 测试资料 `jarvis-desktop.json` 示例。将示例路径和两个不同的库 ID 替换为上一步实测值，先核对真实路径与排除项。已有资料需要保留原设置和回执，按本节后续迁移步骤处理，不能整份替换。带迁移回执的接管工具还会核验激活清单。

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

新增可信项目时，按实际授权追加精确的工作区规则。仓库数量不限，不要放开共同父目录。工作区、个人库和 Jarvis 读取 SecondBrain 的许可互相独立。上例允许对话记忆，保持工程只读。现有项目会话使用主库 Hook、`/api/v1/ingest` 和 `/api/v1/tool`，仍由 PM 更新原生项目约定。下一版 Markdown 方案尚未开放。

SecondBrain 的独立测试配置保留自身数据目录，另设下列三项。已有配置不得覆盖其他字段。以测试 Hub 的 `PrimeMemoryBridge(cfg).rebind_v2(db)` 核实首次绑定，随后检查 `PrimeMemoryReader(cfg, db=db).health()`、同步队列与运行版本。已进入 v2 的宿主不能通过删除授权字段降级。

```yaml
prime_memory_enabled: true
prime_memory_dir: "C:/pm-test/main/memory"
prime_memory_grant: "C:/pm-test/main/memory/secondbrain.grant.json"
```

### 从旧库副本导入

只使用停写后生成的一致副本，包含 memory.db、records 和 retire-journal.jsonl，并保留 pending.json、游标及对应宿主回执。拒绝有未合并 WAL 或回滚日志的输入。源目录和新目标分开，目标目录必须尚不存在。先用合成演练确认所需旧格式匹配。

```powershell
node scripts/migrate.mjs import $copy $new $planFile
node scripts/core.mjs status $new
# 核对 migration.json 中各来源数量、隔离项和任务，再使用返回的 id
node scripts/migrate.mjs activate $new $manifestId
```

计划文件为本机可信 JSON。下面的路径和标识均为占位值。没有对应宿主回执时去掉 `jarvis`。默认要求附带会话索引。确实只迁移主记录时，省略 `sessions` 并显式提供 `"recordsOnly": true`。这种演练的报告标为 `records_only`，不能用于证明历史已迁移。

```json
{
  "origin": "<original-canonical-library-path>",
  "sessions": "<offline-session-index-copy>",
  "excludedWorkspaces": ["<excluded-root>"],
  "sources": ["secondbrain","jarvis2-personal"],
  "jarvis": {
    "receipts": "<offline-jarvis-personal-memory-copy>",
    "owner": "<test-profile-owner>",
    "scope": "<legacy-receipt-scope>",
    "space": "<legacy-preference-space>"
  }
}
```

用 `origin` 填写原库的规范路径。共享索引逐轮核对原 `pm_dispatch` 库指纹。已从队列移除的历史不能再仅凭正文 SHA-256 或成对文件摘要认证为本库正式历史；必须提供 `historyAttestation`（绑定 `origin`、`libraryShortId`、`memoryDirSha256`、`memoryDbSha256`、`allowedSources`、`allowEmptyWorkspace`、`evidenceSource` 与可选 `notBefore` 时间下界）以及带独立库绑定与来源回执的 `history` 或 `historyEvidenceFiles`（支持 `jarvis-pm-commit-evidence.v1` JSONL）。禁止根据待迁入消息补写归属证明。

`indexBinding` 仅验证离线 `memory.db` 与 `sessions-index.db` 文件对未被调包，**不再认证未证明归属的历史轮次**。若仅需做格式与正文兼容性演练，可在计划中显式指定 `"rehearsal": true`，产物标为 `phase: "rehearsal"` 且 `activate` 严格拒绝激活。

对缺乏源端归属证据的历史消息（例如空 `pm_dispatch`、早期历史、混合未证轮次或空工作区历史），可在迁移计划中显式开启 `"quarantineUnboundHistory": true`（与 `recordsOnly`、`rehearsal` 互斥），将未知归属轮次可逆写入私有隔离表 `legacy_history_quarantine`，不进入可检索历史、全文索引、模型、学习队列、任务或授权，并在报告中以 `quarantined_only` / `quarantined_partial` 清楚标注。补齐可信回执后，停服执行批量核验与升级。核验计划中的 `memoryDbSha256` 必须对应首次导入的离线主库，提供 `sessionsDbSha256` 时也要与原索引相符。回迁后仍使用原摘要。遇到工作区或现有消息冲突会中止事务并保留隔离记录。

```powershell
node scripts/migrate.mjs verify-history $new $proofPlanFile
node scripts/migrate.mjs verify-history $new $proofPlanFile --promote
```

在 `migration.json` 检查 `history`。总消息数应等于已导入、已隔离、明确排除、其他库和待核实五项之和。缺索引、缺轮次、归属未定、空派发表未隔离或只有外库消息时报告 `incomplete`，无法激活。混合会话中的未知消息仍需逐轮证明，标题留空。保留其余会话的标题和工作区原文。所有迁入及升级消息均标为禁止学习（`permission='deny'`），待办和游标只供核对。不会复用旧摘要、向量和进程凭据。

Jarvis 2.0 v1 已遗忘记录支持三种经核验的持久证据：新版 `receipts`（`retired=1` 且 `retiredAt>0`）、`retired_preferences`（按 `space` 匹配，不覆盖活跃偏好）以及旧版 `save_bindings` 空指纹墓碑（`fingerprint=''`，且 PM 侧记录已退役且日志一致）。任一状态冲突（例如 PM 仍活跃或 `save_bindings` 指纹非空）均保守隔离，禁止凭相似正文恢复。

逐日文件仅在主表关键字段一致时允许跳过行首多余的零字节。`repairs` 记录文件名、行号、长度和原行摘要。保留每个已撤回的旧 ID，`duplicateRetired` 统计额外的重复撤回。`counts.quarantined` 只统计主表冲突。无主表和撤回日志佐证的孤立正文留在私有归档，数量见 `orphans`。旧证据保留为禁止学习的引用，不按会话名猜测关联。

分类与工作区独立。对无法确定工作区的仓库专属记忆，保留原分类和仓库标记，在记忆库中仍可查看。`restricted` 统计这类记录，含已撤回项。自动召回、向量生成、画像和宿主上下文都跳过这些记录。

Jarvis 旧资料的 owner 取自相同脑连接配置的 personalSettings。scope 和 space 分别取自旧 receipts 和 assistant_preferences 中已核实的资料绑定。不要按相似内容或表中第一行选择。激活前核验内容摘要、清单和 jarvis-rebind.json。未完成的导入保持关闭，可保留失败目录并从同一只读副本导入另一个新目录。已核验的目录可以用原清单号再次执行 activate。该操作只打开新库，不修改任何宿主配置。

### 宿主接管与撤回

联调范围是 Jarvis 2.0 与 SecondBrain。使用两套独立授权、隔离配置和宿主数据库副本。整套流程无需用户逐条筛选。每次只让一个代次接受写入，候选包只在测试目录构建。停用同步时保留待撤回状态，只有核实远端已退场才清除关联键。同库同代换权保留原操作号和修订，遇到修订冲突停止覆盖。跨代次接管必须经过已核验的回退包。

先在 SecondBrain 的 Hub 源码环境执行备份。下列变量都应指向离线副本或新建的私有目录。保留 `precutover-manifest.json` 与备份的相邻关系。候选发布执行预检，配置 `prime_memory_dir` 与独立的 `prime_memory_grant` 文件。旧发布不准连接已升级的同步队列。

```powershell
python -B -m secondbrain.tools.pm_cutover prepare-cutover --db $sbV1Copy --out-dir $sbBackup
```

启动新内核，确认两份授权的库、代次和来源正确。在 Jarvis 2.0 源码目录运行以下命令。`$profile` 为测试资料目录。存在旧个人回执时，导入计划须包含该资料的回执副本，缺少已核验的接管文件会阻断切换。

```powershell
node --import tsx config/scripts/jarvis/pm-v2-lifecycle.mjs cutover --profile $profile --v2 $new
```

接管核对清单、资料、库代次、来源、外部键、记录 ID、修订和当前可见内容。只登记已核实的绑定，不虚构旧操作已提交。重复接管不会覆盖本机停用或已修改的提醒。回执副本和接管文件含个人数据，按私有备份保管。SecondBrain 使用原始外部键核对旧派生键，只有仍处于导入修订的记录可接管。请分别记录每个宿主的联调结果。未确认的宿主保持停用。

### 在新目录演练跨格式回退

服务停写后，先执行只读预检，再在独占事务内完成全部可表达性与一致性检查后才冻结源独立库。只在可丢弃的测试库执行。`$legacyPkg` 是明确指定的旧适配包目录。

```powershell
node scripts/core.mjs status $new
node scripts/migrate.mjs rollback-check $new $legacyPkg
node scripts/migrate.mjs rollback $new $newLegacyCopy $legacyPkg
node scripts/migrate.mjs verify $newLegacyCopy
# 若冻结后在发布前因写盘/校验异常中断，可在核查失败现场后二选一：
# 1) 向新目标重试：node scripts/migrate.mjs rollback-retry $new $retryLegacyCopy $legacyPkg
# 2) 安全中止并重开源库（仅限发布点之前失败的回退，已发布或手工 freeze 一律拒绝）：
#    node scripts/migrate.mjs rollback-abort $new
# $returned 必须是尚不存在的独立目录。核对回迁清单后再激活
node scripts/migrate.mjs import $newLegacyCopy $returned
node scripts/migrate.mjs activate $returned $returnedManifestId
```

回退前若存在键级取消（`guards`）、暂停范围（`scopes.paused`）、待处理任务（`jobs`）、非 `active/retired` 记录、主表隔离项（`quarantine.kind='legacy'`）、不可表示的证据变化、目标目录已存在、旧包无效或运行中守护进程，命令在**冻结之前**直接拒绝，不创建目标目录，原库保持 `open` 可继续使用。

回退包包括旧格式主表、逐日文件、撤回日志、`sessions-index.db`、清单（含 `provenance`）和 `native-checkpoint`。整包按私有备份保管。命令先复读核对冻结库身份、位置、回执数、主记录、有效期、仓库限定、来源锚点、消息及标题，再在源库原子提交 `publishing` 不可逆点后写出 `rollback_verified` 清单并标记 `published`。发布点之后永不允许 `rollback-abort`（防双写）；若在 `publishing` 与写清单之间中断，可对原目标执行 `rollback-retry` 幂等完成发布或向新目录重试。独立的 `verify` 可在后续重新检查。

回迁未改写的整包时，工具再次校验，按 `native-checkpoint` 逐轮核验并恢复隔离历史（`legacy_history_quarantine`）与孤立正文，完整保留 `records_only`、`quarantined_only` 与切后新增原生历史（`nativeImported` / `legacyImported`）的来源区分，不会出现 0 轮漂移为 `paired`。可用新计划收紧排除范围。旧操作回执只留在冻结库和检查点，回迁库使用新身份，不复用授权。旧格式无法独立保证 v2 防重放。原始副本、冻结库和原宿主的停用与撤权状态均须保留。上述命令不会切换服务或开启旧写入。

### 可选向量

默认仅使用 FTS5。embedding.localFeatures 设为 true 时启用本地字符二元组相似度，不下载模型。需要语义向量时显式设置 embedding.remote.enabled、baseURL、model 及必要的凭据。baseURL 使用 HTTPS 或本机回环 HTTP，服务需提供兼容的 /embeddings 接口。修改配置后重启测试服务。

启用远程提供方会发送本次查询和符合自动召回范围的原文。每次最多补算 16 条，在最近 2048 条合格记录中合并检索。禁用、超时或返回无效数据时使用全文结果。服务回包后重新检查可见性、版本与工作区，撤回使缓存失效。切换向量提供方不会清空学习队列。提取模型仅能从获准的用户原文选取完整陈述，不能自行改写或合并成新事实。


### 两个宿主怎样跟随回退包

先停写宿主和内核，核验整包。只用 `rollback_verified` 的输出，保留 `native-checkpoint`。在 Jarvis 2.0 源码目录切到只读模式，未确认的操作或偏好更新会阻止回退。

```powershell
node --import tsx config/scripts/jarvis/pm-v2-lifecycle.mjs rollback --profile $profile --rollback $newLegacyCopy
```

在 SecondBrain 的 Hub 源码环境生成新的宿主数据库。工具在停写副本上保留切换后的本地内容，以切换前的备份和冻结检查点核对增量撤回。保留 `rollback-reconcile.json`，若其中 `preserve_prime_memory_disabled` 为真，旧配置必须继续停用同步。命令不会修改配置，也不会启动服务。外部附件须与停写副本一起保管。

```powershell
python -B -m secondbrain.tools.pm_cutover reconcile-rollback --precutover-db (Join-Path $sbBackup 'secondbrain-precutover.db') --v2-db $sbStoppedCopy --frozen-pm $newLegacyCopy --output-db $sbRecoveredCopy --v2-config $sbConfigCopy
```

遇到冻结库仍有效的撤回、无法映射的写入、未发布的检查点或身份不一致时，保持宿主停写，保留失败现场。禁止用切换前备份覆盖停写数据库。回退验收只读，旧格式上新增写入会使原回退包失去可验证性。

再接管时，将未改动的整包重新导入新目录并激活。核对新清单的 `rollbackCheckpointSha256` 与回退包的 `checkpointSha256` 相同，给两个宿主重新授权。Jarvis 2.0 用以下命令恢复回执。SecondBrain 用已对账的新宿主库、候选版和新授权运行 `PrimeMemoryBridge(cfg).rebind_v2(db)`，首次绑定须匹配保存在宿主库中的检查点。确认授权轮换成功、旧授权失效、待撤回数归零且内容没有复活，再开放写入。

```powershell
node --import tsx config/scripts/jarvis/pm-v2-lifecycle.mjs reenter --profile $profile --rollback $newLegacyCopy --v2 $next
```
