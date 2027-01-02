# Frozen Offline DSH Migration & Rollback Archive (`archive/dsh/`)

本目录为从基线 `263f57bc9e4b6b1d0b6b748472a29dfa9c92967a`（分支 `local/independent-only`）冻结封存的**离线旧 DSH 迁移与跨格式回退归档**。

- **运行要求**：标准 Node.js `>=22.16.0`（内置 `node:sqlite`）。
- **严格隔离**：归档内全部依赖闭合，无跨出 `archive/dsh/` 的相对导入，无 `postinstall` 钩子，无自动安装，无守护进程自动拉起，也不包含任何 SQLite 库、`node_modules`、用户配置、个人路径、插件清单（`.claude-plugin/`）、J1 迁移或 `dist/app.html`。
- **与现行独立内核的边界**：新版主包仅支持独立内核，**不能**回退到 DSH 引擎，也不依赖 `dsh-prime-memory` 或本目录内任何模块。旧适配器（`dsh-prime-memory`）仅在跨格式回退及历史专测时由用户显式提供；**严禁将本归档目录内任何入口用作常驻服务**，亦禁止执行留存作历史参考的 `scripts/setup-legacy.mjs`（含联网 `npm install` 逻辑）。

---

## 一、归档完整性与核心 CLI

以下命令均在 `archive/dsh/` 目录内执行（仅在停写后的离线副本与全新空目录上操作，禁止指向正式运行库）：

```powershell
cd archive/dsh

# 1. 离线 SHA-256、固定清单、符号链接与导入边界校验
npm run verify:manifest

# 2. 离线导入、状态检查、激活与历史证明核验
node ./scripts/migrate.mjs import <offline-legacy-dir> <new-independent-dir> [plan.json]
node ./scripts/core.mjs status <new-independent-dir>
node ./scripts/migrate.mjs activate <new-independent-dir> <manifest-id>
node ./scripts/migrate.mjs verify-history <new-independent-dir> <proof-plan.json> [--promote]

# 3. 跨格式回退预检、导出、重试、中止与独立复核
node ./scripts/migrate.mjs rollback-check <independent-dir> <legacy-dsh-pkg-dir>
node ./scripts/migrate.mjs rollback <independent-dir> <new-legacy-dir> <legacy-dsh-pkg-dir>
node ./scripts/migrate.mjs rollback-retry <independent-dir> <new-legacy-dir> <legacy-dsh-pkg-dir>
node ./scripts/migrate.mjs rollback-abort <independent-dir>
node ./scripts/migrate.mjs verify <legacy-export-dir>
```

### Jarvis 2.0 回执重绑（在可信 Jarvis 2.0 仓库根执行）

`scripts/rebind-jarvis.mjs` 会相对 `process.cwd()` 解析 `src/jarvis/personal/*.ts`，必须从 Jarvis 2.0 工作树根目录使用归档脚本的**绝对路径**调用（不要在 `archive/dsh/` 中用相对路径执行）：

```powershell
cd <jarvis-2.0-checkout>
node --import tsx <abs-path-to-archive>/scripts/rebind-jarvis.mjs <profile-dir> <jarvis-rebind.json> <migration.json>
```

### 归档离线专测（隔离环境）

运行归档测试时必须设置隔离的 `HOME` / `USERPROFILE` / `PLUGIN_DATA`，不接触真实用户资料；通过 `PLUGIN_ROOT` 指向包含离线 `node_modules/dsh-prime-memory` 的上级目录，并为 Jarvis 重绑用例设置 `PM_TEST_JARVIS` 指向可信 Jarvis 2.0 仓库（已装 `tsx`）：

```powershell
cd archive/dsh
npm run test:migration
```

---

## 二、从旧库副本离线导入

只使用停写后生成的一致副本，包含 `memory.db`、`records` 与 `retire-journal.jsonl`，并保留 `pending.json`、游标及对应宿主回执。工具拒绝存在未合并 WAL 或回滚日志的输入；源目录与新目标目录必须分开，且目标目录尚不存在。

```powershell
# 在 archive/dsh/ 目录执行导入与状态检查（归档内自带 scripts/core.mjs，可独立拿走运行）
node ./scripts/migrate.mjs import $copy $new $planFile
node ./scripts/core.mjs status $new
# 核对 $new/migration.json 中的来源计数、隔离项和任务，再用返回的 id 激活：
node ./scripts/migrate.mjs activate $new $manifestId
```

计划文件 `plan.json` 为本机可信 JSON（以下均为占位值；无对应宿主回执时去掉 `jarvis`）。默认要求附带会话索引；确实只迁移主记录时，省略 `sessions` 并显式设置 `"recordsOnly": true`（报告标为 `records_only`，不能证明历史已迁移）：

```json
{
  "origin": "<original-canonical-library-path>",
  "sessions": "<offline-session-index-copy>",
  "excludedWorkspaces": ["<excluded-root>"],
  "sources": ["secondbrain", "jarvis2-personal"],
  "jarvis": {
    "receipts": "<offline-jarvis-personal-memory-copy>",
    "owner": "<test-profile-owner>",
    "scope": "<legacy-receipt-scope>",
    "space": "<legacy-preference-space>"
  }
}
```

### 关键限制与核验规则

1. **历史归属证明**：`origin` 填写原库规范路径，共享索引逐轮核对原 `pm_dispatch` 库指纹。已从队列移除的历史不得仅凭正文 SHA-256 或文件对摘要认证为本库历史，必须提供 `historyAttestation`（绑定 `origin`、`libraryShortId`、`memoryDirSha256`、`memoryDbSha256`、`allowedSources`、`allowEmptyWorkspace`、`evidenceSource` 及可选 `notBefore`）以及带独立库绑定与来源回执的 `history` / `historyEvidenceFiles`（支持 `jarvis-pm-commit-evidence.v1` JSONL）。禁止根据待迁入消息补写证明。
2. **文件对绑定与演练模式**：`indexBinding` 仅验证离线 `memory.db` 与 `sessions-index.db` 文件对未被调包，不再认证未证明归属的历史轮次。若仅做格式与正文兼容性演练，可显式设置 `"rehearsal": true`，产物标为 `phase: "rehearsal"` 且 `activate` 严格拒绝激活。
3. **可逆隔离与后续核验升级**：对缺乏源端归属证据的历史消息（空 `pm_dispatch`、早期历史、混合未证轮次或空工作区历史），可显式开启 `"quarantineUnboundHistory": true`（与 `recordsOnly`、`rehearsal` 互斥），将其可逆写入私有隔离表 `legacy_history_quarantine`（不进入检索、全文索引、模型、学习队列、任务或授权），报告标注 `quarantined_only` / `quarantined_partial`。补齐可信回执后停服执行核验与升级（`memoryDbSha256` 必须对应首次导入的离线主库，遇到工作区或现有消息冲突时中止事务并保留隔离）：
   ```powershell
   node ./scripts/migrate.mjs verify-history $new $proofPlanFile
   node ./scripts/migrate.mjs verify-history $new $proofPlanFile --promote
   ```
4. **计数闭合与禁止补学**：在 `migration.json` 中检查 `history`——总消息数应等于已导入、已隔离、明确排除、其他库和待核实五项之和。缺索引、缺轮次、归属未定、空派发表未隔离或只有外库消息时报告 `incomplete` 且禁止激活。所有迁入及升级消息均标为禁止学习（`permission='deny'`），待办与游标只供核对，不复用旧摘要、向量或进程凭据。
5. **Jarvis v1 遗忘证据与损坏修复**：支持新版 `receipts`（`retired=1` 且 `retiredAt>0`）、`retired_preferences`（按 `space` 匹配，不覆盖活跃偏好）及旧版 `save_bindings` 空指纹墓碑（`fingerprint=''`，且 PM 侧记录已退役且日志一致）；任一状态冲突均保守隔离。逐日文件仅在主表关键字段一致时允许跳过行首零字节并记录到 `repairs`；无主表与撤回日志佐证的孤立正文留在私有归档（`orphans`）；无法定位工作区的仓库专属记忆标为 `restricted`，不进入自动召回、向量、画像与宿主上下文。
6. **失败留存与激活边界**：未完成的导入保持关闭，可保留失败目录并从同一只读副本导入到另一个全新目录。激活前须核验摘要、清单与 `jarvis-rebind.json`；`activate` 只打开新库，不修改任何宿主配置。

---

## 三、宿主接管与撤回

每次仅允许一个代次接受写入，使用两套独立授权、隔离配置与宿主数据库副本。停用同步时保留待撤回状态，仅在核实远端已退场后才清除关联键；同库同代轮换授权保留原操作号与修订，遇修订冲突停止覆盖；跨代次接管必须经过已核验的回退包。

1. **SecondBrain 切换前备份**（在 SecondBrain Hub 源码环境执行，保留 `precutover-manifest.json` 与备份相邻关系；旧发布不得连接已升级队列）：
   ```powershell
   python -B -m secondbrain.tools.pm_cutover prepare-cutover --db $sbV1Copy --out-dir $sbBackup
   ```
2. **Jarvis 2.0 接管**（启动独立内核并核对授权库、代次、来源后，在 Jarvis 2.0 源码根执行；存在旧个人回执时导入计划须包含该回执副本，缺少已核验接管文件将阻断切换）：
   ```powershell
   node --import tsx config/scripts/jarvis/pm-v2-lifecycle.mjs cutover --profile $profile --v2 $new
   ```
   接管核对清单、资料、库代次、来源、外部键、记录 ID、修订与当前可见内容，只登记已核实绑定，不覆盖本机停用或已修改提醒。回执副本与接管文件含个人数据，须按私有备份保管；未确认的宿主保持停用。

---

## 四、在新目录演练跨格式回退与失败恢复

**前提**：仅在停写后、可丢弃的测试副本上执行；`$legacyPkg` 必须指向显式提供的离线 `dsh-prime-memory` 包目录。新版独立守护进程不会运行旧格式，此流程仅用于离线导出与验证。

```powershell
# 在 archive/dsh/ 目录执行
node ./scripts/core.mjs status $new
node ./scripts/migrate.mjs rollback-check $new $legacyPkg
node ./scripts/migrate.mjs rollback $new $newLegacyCopy $legacyPkg
node ./scripts/migrate.mjs verify $newLegacyCopy

# 若冻结后在发布点（publishing）之前因写盘或复读校验异常中断，核查失败现场后二选一：
# 1) 向新目标重试（或对原目标幂等完成 publishing→published）：
node ./scripts/migrate.mjs rollback-retry $new $retryLegacyCopy $legacyPkg
# 2) 安全中止并重开源库（仅限发布点前失败的回退；已进入 publishing/published 或手工 freeze 一律拒绝）：
node ./scripts/migrate.mjs rollback-abort $new

# 回迁未改写的整包到全新目录并激活：
node ./scripts/migrate.mjs import $newLegacyCopy $returned
node ./scripts/migrate.mjs activate $returned $returnedManifestId
```

### 冻结前拦截与防双写约束

- **冻结前原子拦截**：若存在键级取消（`guards`）、暂停范围（`scopes.paused`）、待处理任务（`jobs`）、非 `active/retired` 记录、主表隔离项（`quarantine.kind='legacy'`）、不可表示的证据变化、目标目录已存在、旧包无效或运行中守护进程（`stop_daemon_first`），命令在**冻结之前**直接拒绝，不创建目标目录，原库保持 `open`。
- **发布点不可逆**：回退包包含旧格式主表、逐日文件、撤回日志、`sessions-index.db`、含 `provenance` 的清单与 `native-checkpoint`。命令复读核对全部字段后在源库原子提交 `publishing` 不可逆点，再写出 `rollback_verified` 清单并标记 `published`。发布点之后永不允许 `rollback-abort`（防双写）。
- **回迁来源区分**：回迁未改写整包时，工具按 `native-checkpoint` 逐轮复核并恢复 `legacy_history_quarantine` 与孤立正文，完整保留 `records_only`、`quarantined_only` 与切后新增原生历史（`nativeImported` / `legacyImported`）区分。旧操作回执留在冻结库与检查点，回迁库分配新身份且不复用旧授权。上述命令不会切换服务或开启旧写入。

---

## 五、两个宿主怎样跟随回退包

先停写宿主与内核并复核整包，仅接受 `rollback_verified` 输出并保留 `native-checkpoint`。严禁用切换前备份直接覆盖停写数据库；回退验收只读，在旧格式上新增写入会使回退包失去可验证性。

1. **Jarvis 2.0 切至只读回退**（未确认操作或偏好更新会阻断回退）：
   ```powershell
   node --import tsx config/scripts/jarvis/pm-v2-lifecycle.mjs rollback --profile $profile --rollback $newLegacyCopy
   ```
2. **SecondBrain 生成对账副本**（保留切换后本地内容并对照冻结检查点核对增量撤回；若 `rollback-reconcile.json` 中 `preserve_prime_memory_disabled` 为真，必须继续停用同步；命令不改配置、不启服务）：
   ```powershell
   python -B -m secondbrain.tools.pm_cutover reconcile-rollback --precutover-db (Join-Path $sbBackup 'secondbrain-precutover.db') --v2-db $sbStoppedCopy --frozen-pm $newLegacyCopy --output-db $sbRecoveredCopy --v2-config $sbConfigCopy
   ```
3. **冲突处理与再接管**：遇冻结库有效撤回、无法映射写入、未发布检查点或身份不一致时，保持宿主停写并保留现场。再接管时，将未改动整包重新导入全新目录并激活，核对新清单 `rollbackCheckpointSha256` 与回退包 `checkpointSha256` 一致后重新授权：
   - Jarvis 2.0 恢复回执：
     ```powershell
     node --import tsx config/scripts/jarvis/pm-v2-lifecycle.mjs reenter --profile $profile --rollback $newLegacyCopy --v2 $next
     ```
   - SecondBrain 用已对账宿主库与新授权运行 `PrimeMemoryBridge(cfg).rebind_v2(db)` 匹配检查点，确认旧授权失效、待撤回数归零且内容未复活后再开放写入。

---

## 六、外部资源矩阵与防误激活保护

| 命令 / 模块 | 所需外部资源 | 说明 |
| :--- | :--- | :--- |
| `npm run verify:manifest` | 无 | 纯离线校验 `MANIFEST.sha256.json`（55 个文件、SHA-256、字节数、无符号链接、无越界导入） |
| `migrate import`、`activate`、`verify-history`、`rollback-abort` | 无 | 纯 Node 22.16+（`node:sqlite`）直接读取离线旧文件 |
| `migrate rollback-check`、`rollback`、`rollback-retry`、`verify` | 显式 `<legacy-dsh-pkg-dir>` | 仅从命令行显式路径加载 `dsh-prime-memory` |
| `scripts/rebind-jarvis.mjs` | Jarvis 2.0 仓库（`cwd`）+ `tsx` | 从 Jarvis 2.0 根目录用脚本绝对路径执行 |
| `npm run test:migration`（`test/verify-migration.mjs`） | 离线 `dsh-prime-memory`（`PLUGIN_ROOT`）+ `PM_TEST_JARVIS`（`tsx`） | 需隔离 `HOME` / `PLUGIN_DATA` |
| `test/verify.mjs`、`test/verify-lifecycle.mjs`、`test/verify-external-api.mjs`、`test/verify-jarvis-singleton.mjs` | 离线 `dsh-prime-memory`（`PLUGIN_ROOT`） | 需隔离环境，不自动安装依赖 |
| `test/verify-app.mjs` | 离线 `dsh-prime-memory`（`PLUGIN_ROOT`）+ `dist/app.html` | 本归档刻意不含构建产物 `dist/app.html` |
| `npm run test:sessions`（`test/verify-sessions.mjs`） | 无 | 纯 Node 22.16+（`node:sqlite` + `node:zlib`） |
| `scripts/setup-legacy.mjs`、`src/runtime-setup.mjs` | **禁止运行** | 仅作历史完整性封存，含联网 `npm install`，严禁执行 |

### 防误激活与清单元信息

- 无 `.claude-plugin/`、无 MCP 注册、`"private": true` 且无安装钩子；
- `scripts/migrate.mjs` 强制要求显式源/目标路径，检测到运行中守护进程 PID 立即中止（`stop_daemon_first`）；
- 归档内固定基线文件 52 个 + 元数据文件 3 个（`README.md`、`package.json`、`scripts/verify-archive.mjs`），完整性校验清单为 `MANIFEST.sha256.json`。
