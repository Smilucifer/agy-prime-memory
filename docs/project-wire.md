# PM-J1 独立库接入

**范围**　Prime Memory 的本地实现，供 Jarvis 2.0 使用合成目录联调。没有部署到正式库。PM 不创建、编辑或发布 Markdown。Jarvis 负责文档、工作空间身份、对话留存判断、队列、授权界面和最终注入。个人库与 SecondBrain 继续使用各自的来源授权。

## 第一阶段的隔离规则

只有 `init-lab` 在新目录创建的独立实验库可以登记。配置文件和 `memoryDir` 都要使用绝对路径，显式设置 `kernel` 为 `independent`。父目录须已存在。目标必须位于插件数据目录和双库托管目录之外。已有目录、普通库、迁移库、主库和个人库都不能原地转成实验库。

实验资格与库标识、代次、真实目录绑定。改配置、去掉 `libraryBinding`、换路径别名或复制库文件都不能授予资格。离线命令和内核在登记前都会校验，拒绝时不签发项目授权。格式 1 的普通库继续用原有备份和回退流程。格式 2 的实验库必须通过联合恢复切换，不能交给双库保活程序。

## 准备一个独立库

在 PM 源码根目录用 Node 22.16+。测试使用内置 SQLite 和临时回环 HTTP 服务，不依赖模型或旧服务。

```powershell
npm run test:project
```

手工联调请使用新 PowerShell 窗口。以下命令只为本窗口设置全新数据目录，并创建一个空合成项目。

```powershell
$lab = Join-Path ([IO.Path]::GetTempPath()) ("pm-j1-" + [guid]::NewGuid())
$root = Join-Path $lab "sample"
$null = New-Item -ItemType Directory -Path $root -Force
$env:PLUGIN_ROOT = $PWD.Path
$env:PLUGIN_DATA = Join-Path $lab "data"
$env:AGY_PRIME_MEMORY_CONFIG = Join-Path $lab "config.json"
$db = Join-Path $lab "library"
$utf8 = [Text.UTF8Encoding]::new($false)
$config = @{ kernel="independent"; memoryDir=$db; daemon=@{port=0}; distill=@{modelEnabled=$false} }
[IO.File]::WriteAllText($env:AGY_PRIME_MEMORY_CONFIG, ($config | ConvertTo-Json), $utf8)
node scripts/project.mjs init-lab $db
if ($LASTEXITCODE -ne 0) { throw "实验库初始化失败" }
$plan = @{
  root=$root
  profile_id="sample-profile"
  workspace_id="sample-workspace"
  controller_id="sample-desktop"
  writers_stopped=$true
  legacy_reconciled=$true
  rights=@("read","archive","learn","restrict","transfer")
  permissions=@{archive=$true;learn=$true;search=$true;recall=$true;history_read=$true}
}
$infile = Join-Path $lab "bind.json"
$outfile = Join-Path $lab "private.grant.json"
[IO.File]::WriteAllText($infile, ($plan | ConvertTo-Json), $utf8)
node scripts/project.mjs bind $db $infile $outfile
if ($LASTEXITCODE -ne 0) { throw "项目登记失败" }
node src/boot.mjs --http-only
```

只在空测试目录或已完成停写与对账时声明 `writers_stopped`、`legacy_reconciled`。私有授权文件必须放在受限目录，禁止写进工作树、日志、聊天消息或渲染进程。联调时把 `$db/prime-host.json` 的环回地址、`$outfile` 中的 `binding`、`grant_id` 和 `token` 交给宿主主进程。首次策略请求省略 `epoch`，以服务返回值为准。

### 离线管理

管理命令要求配置解析到指定库，独占打开。登记前停写并核对所有旧客户端。一个绑定仅设置一个控制端和一份有效授权。以下参数接在 `node scripts/project.mjs` 后。

| 参数 | 行为 |
| --- | --- |
| `init-lab <新目录>` | 创建尚未登记的格式 1 实验库，已有目录会被拒绝 |
| `bind <库目录> <登记 JSON> <新私有文件>` | 按上面的完整字段登记。核验根目录、真实目录身份、资料与工作空间、排除路径、旧子范围、旧规则证据和待办。拒绝嵌套、重叠和未核实的检出 |
| `status <库目录> <binding_id>` | 查看当前版本、权限、待处理限制和授权号，不输出凭据 |
| `rotate <库目录> <轮换 JSON> <新私有文件>` | 输入 `binding_id`、原 `controller_id`、完整 `rights`，可带完整 `permissions`。旧授权失效，变更 `epoch`。移交期间另登记待核实限制 |
| `revoke <库目录> <binding_id>` | 作废凭据并暂停，保留控制记录。原控制端重新取得授权后先 `reconcile`，再明确 `resume` |

只在首次登记时升级库格式至 2。未登记的库保持格式 1。格式 2 需要 `project-checkpoint.json` 与库内检查点一致。支持 `scripts/core.mjs snapshot` 隔离取证，请为快照指定受保护目录之外的全新绝对路径。旧格式 v1 回退与单库 v2 恢复、移动、克隆仍全部阻断，不能用回放数据库文件或删除检查点来切换管理方。

PM 现已通过 `scripts/project-recovery.mjs` 实现格式 2 的离线 J1 联合恢复，完整流程与数据结构见[离线联合恢复协议](joint-recovery.md)。恢复要求先冻结权威原库，由独立于源库、快照和目标目录之外的当前受信任宿主提供签名证明、实时水位和发布确认，并精确核验全部已登记范围、身份、检查点与单次消耗的同目标围栏。决定前可显式中止并重新打开原库，进入不可逆提交决定后禁止中止，原库永久退役，中断后只允许对同一目标目录向前完成提交与确认。恢复后清空全部旧授权并轮换代次与范围版本，必须重新发放授权。宿主侧须独立核验私有文档版本与摘要、撤回历史、控制端身份、本机停写和队列清空状态。该机制不覆盖任意丢失原库的恢复。

## 传输约定

使用项目专用 Bearer。`GET /api/v1/self-check` 校验 `library_id`、`generation`、`source_id=jarvis2-project`、`grant_id`、`binding_id`、`controller_id`、`rights` 和四个 `project.*.v1` 能力。项目令牌只能访问此自检与六条项目路由。旧全权令牌、个人库和 SecondBrain 令牌不可代用。

其余路由均为 `POST /api/v2/project/<名称>`，UTF-8 JSON 对象，最大 65536 字节。拒绝重复键、未知字段、不安全整数和非良构字符串。摘要采用 RFC 8785 的安全整数子集与 SHA-256 小写十六进制。合成对照值见源码仓库 `docs/project-memory.md` 示例 A、B。报文不含令牌。`binding` 含 `library_id`、`generation`、`source_id`、`profile_id`、`workspace_id`、`binding_id`、`epoch`。

| 路由 | 额外字段及返回值 |
| --- | --- |
| `policy` | 无。首次或换代时只省略 `binding.epoch`。以 `owner`、`phase`、`scope_revision` 和当前许可判定。顶层 `archive/learn/search/recall/history_read` 是 PM 能执行的动作。`host_permissions.learn/search/recall` 是宿主上限，Jarvis 再与本机权限取交集。`host` 下 PM 只可能归档和明确读取获准历史 |
| `commit` | `operation_id,mode,archive:true,session_id,interaction_id,turns`。按顺序一问一答，各含 `turn_index,role,content`，助手另带 `parent_turn_index` 指向前一条用户消息。索引递增，每段非空、至多 24000 字符。`native_learn` 仅在原生端执行确定性提取。更新必须给原 `observed_revision`。`archive_only` 不运行提取或模型。`archive:false` 的无原文决定暂不支持，返回 `400 unsupported` |
| `resolve` | `target_operation_id,target_epoch,request_digest`。重查原提交和当前状态，未知返回 `unknown`。仅同一绑定可以用新授权核实旧操作 |
| `cancel` | 比 `resolve` 多自己的 `operation_id`，需要 `restrict`。返回 `operation_id,target`。取消先到封住目标号，提交先到则返回实际提交，不删除已学内容 |
| `read` | `purpose,query,limit`，限 1–30 项。`project_search` 按内容检索，`project_recall` 只召回相关且可注入的约定。`history` 另需 `session_id`，限绑定来源和该会话。每项仅 `ref,revision,snippet` |
| `transfer` | 见下表。旧回包不授予任何当前操作权。每次发布、交付上下文前重查版本 |

保存后使用 `status,archive,learning,current` 区分历史提交与当前有效性，必要时核对 `record_id,revision`。`409` 不改变已确认的内容。同号同报文按原结果核实，同一轮换号拒绝。旧请求遇到授权变化时只用新许可核实或封止。超时或响应损坏先核实。客户端必须在首次持久化之前拒绝禁止留存的整组对话。PM 发现拒绝时不写历史和回执，旧 `/api/v1/ingest` 返回 `terminal:true,discard_payload:true,indexedTurns:0`，新 `commit` 返回 `403 not_retained`。拒绝不证明另一轮或此前请求未曾提交。

## 移交与限制

每个动作带当前 `binding,action`。除 `status/export` 外带独立 `operation_id`，除 `restrict` 外的写操作还带最新 `expected_revision=scope_revision`。通常带 `transfer_id`。`proof` 在表中指四个平铺字段 `manifest_digest,source_revision,target_revision,restriction_digest`，没有限制时最后一项为 `null`。

| 动作 | 其余字段与核对 |
| --- | --- |
| `begin` | 新移交号，`target_owner,source_revision,writers_stopped:true,backup_verified:true,operations_settled:true`。原生源修订等于当前范围修订，宿主源修订为已冻结文档修订。两端停用 |
| `status` | 可用旧 epoch 查同一移交的决定。范围外不返回信息。对没有移交号的收紧使用 `target_operation_id`，可附 `request_digest` |
| `export` | `cursor` 从 0 开始。按 `next_cursor` 取至 `null`。只在原生源冻结时交付。宿主在本机验证所有分块及清单 |
| `stage` | 原生到宿主传 `proof` 和 `received:true`。宿主到原生传 `proof,manifest,chunk`，每块使用新操作号和最新范围修订。完整校验后才为 `staged` |
| `commit` | `proof`。写入唯一决定后仍冻结，禁止中止。丢包查 `status` |
| `ack` | `proof,published:true`。确认目标验证完成才可重新查询策略并按许可使用 |
| `abort` | 仅提交前。`source_revision,source_verified:true`，清空暂存，原端换代 |
| `restrict` | `kind,target_ref,observed_revision`。`kind` 为 `pause/revoke/withdraw`，目标为 `scope` 或撤回的条目引用。范围目标使用范围修订。可省略移交号，服务自动关联实际移交。过期的条目修订停用整个绑定。`revoke` 同时使凭据失效 |
| `reconcile` | `restriction_digest,writers_stopped:true,restrictions_applied:true`。有移交带移交号和 `source_revision`，否则带 `target_operation_id`。控制端根据 `policy.pending_restrictions` 与 `restriction_revision` 验证有序集合。撤回宿主独有条目、PM 无对应记录时需另交无正文 `host_tombstone`。旧暂存作废，已有提交决定保留。解除待核实状态不会自动恢复已暂停的项目 |
| `resume` | 无移交号。`writers_stopped:true`。须为原控制端获得有效授权，且无待核实限制或移交 |

对已完成操作原样重试，`original` 表示上次执行结果。响应里的 `step,decision` 属于所查移交，`binding,owner,phase,active_transfer_id,scope_revision` 反映当前范围。已完成旧移交的结果不能代替 `policy`。

### 清单与边界

源码的 `src/project-transfer.mjs` 导出 `buildPackage(binding, beginReply, items, isolated_count)`。反向移交使用冻结后回复的绑定和 `frozen_revision`，后续分块沿用同一份清单。每块最多 12 项，最多 128 块，空包保留一块。块摘要覆盖 `{index,count,items}`，`count` 为总块数。清单摘要覆盖含有序 `chunk_digests` 的完整清单，不含 `manifest_digest` 自身。无效顺序、遗漏、重复引用、主题冲突、放宽可见性、丢失撤回均阻断。

每项为 `ref,revision,topic,state,visibility,expires,evidence_ref,withdrawn_at`。`active` 另带 `value`，`retired` 不带正文。`visibility` 为 `default/search_only`，时间为毫秒或空值。只接收可验证的简短结构化项目约定。旧库个人偏好、普通文本及未验证历史保持封存，`isolated_count` 报告隔离数量。旧项目规则无法核实、模型任务未结束或目录不明确时，先处理阻断再登记。已绑定的项目仅由专用路由读写。

本轮未实现可选 `memory.propose.v1`、任意自然语言文档导入、多控制端、自动重绑目录或任意丢失原库后的恢复，也未修改宿主代码或启用正式环境。停写、宿主队列清空、备份和文档发布证明是受权控制端的明确声明。PM 校验声明、身份、版本和内容一致性，无法自行观察另一个进程是否真正完成文件操作。隔离副本演练见[对抗式复核](project-memory-review.md)以及独立脚本 [rehearse-project-copy.mjs](../test/rehearse-project-copy.mjs) 与 [rehearse-joint-copy.mjs](../test/rehearse-joint-copy.mjs)。启用前仍需在真实 Jarvis 独立资料上验证文件、队列、崩溃恢复、双端交接与联合恢复。
