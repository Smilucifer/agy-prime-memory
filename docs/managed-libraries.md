# 双库部署与故障恢复

适用于已完成迁移并激活的原生格式 1 独立主库和个人库。两库仅运行独立内核（`kernel: "independent"`），不允许 DSH 回退、自动安装或探测；宿主使用各自授权，保活程序不替宿主授权。首次试跑请先看[独立内核运行手册](native.md)。

## 第一阶段兼容性与 J1 边界

2027-01-02 的正式换版在格式 1 上完成。两库从 `263f57b` 升级到 `3c5567d`，沿用原有身份、代次、授权与登录入口。旧包可离线保留，运行时只启动当前包。以下步骤适用于这种同格式切换。

PM-J1 仅允许 `init-lab` 新建的[独立实验库](project-wire.md)登记，没有旧项目需要迁移。保活程序和存储层要求受管双库为格式 1，拒绝实验标记和 J1 登记状态。不得用实验库替换主库、个人库或它们的身份清单。

在源码根目录运行 `npm run test:operations` 可在隔离临时环境验证双库受管、就绪校验与保活。如需核验跨版本格式保护，可将可信旧版源码解压到独立目录，设置 `PM_TEST_PREVIOUS` 指向该根目录后运行：

- 当 `PM_TEST_PREVIOUS` 指向 J1 之前的基线 `c4c0e67`（无法识别格式 2）时，运行两条用例：

```powershell
node --test --test-name-pattern="format 1 pair|only fresh explicit labs" test/verify-supervisor.mjs test/verify-project-isolation.mjs
```

- 当 `PM_TEST_PREVIOUS` 指向已支持 J1 的前一版 `263f57b` 时，只运行 `format 1 pair`：

```powershell
node --test --test-name-pattern="format 1 pair" test/verify-supervisor.mjs
```

不要将 `PM_TEST_PREVIOUS` 指向数据库或用户配置。

## 数据归属

正式目录由用户账户管理。Windows 默认使用 `%LOCALAPPDATA%\PrimeMemory`。将该目录与插件安装目录、插件缓存、源码、同步盘和备份目录分开，并限制访问权限；备份同样包含授权与对话等私密数据，需妥善保护。

| 文件 | 用途 |
| --- | --- |
| `primary/prime.sqlite`、`personal/prime.sqlite` | 两个独立的 SQLite 数据库，目录内保留各自的迁移清单 `migration.json` 与授权文件 |
| `primary.json`、`personal.json` | 各自的 `kernel: "independent"`、绝对路径 `memoryDir`、`libraryBinding` 和运行配置 |
| `identities.json` | 从已核验的迁移记录分别固定 `primary`、`personal` 的 `library_id` 与 `generation`。禁止用启动时发现的陌生库覆盖这些值 |
| `runtime/`、`Start-PrimeMemory.ps1` | 用 `npm run pack:core` 输出的独立包和复制到根目录的登录脚本 |
| `status.json`、`logs/` | 保活程序最近一次观察和运行日志，请使用下方命令检查实时状态 |
| `paused` | 运维暂停标记。阻止保活重启和受管启动，已有进程仍须单独停写和关闭 |

两个角色的 `memoryDir` 必须分别指向根目录的 `primary` 和 `personal`。每个角色的 `libraryBinding` 形如 `{"library_id":"<id>","generation":"<generation>"}`。激活清单、库内身份、状态和实际路径都必须匹配；缺失、损坏、冻结或错代时拒绝就绪，保留故障现场。

## 三宿主接入

三个宿主使用[同一套校验规则](../src/host-contract.mjs)。请按通道核对目标库，主库与个人库的身份和授权各自独立。

- **Antigravity (AGY)**：插件配置保留主库的独立内核配置、绝对目录与身份，并将 `managedConfig` 指向受管根目录的 `primary.json`。插件和登录任务无论谁先启动都复用同一个通过校验的进程，安装后需保证插件入口和独立包来自同一版代码。
- **Jarvis 2.0**：项目通道描述文件指向主库的 `agy-prime-memory-daemon.json`，保留现有 Hook、`/api/v1/ingest` 与工作区允许列表；个人通道描述文件指向个人库的 `prime-host.json` 并使用个人专属授权，保留 Jarvis 个人 V2 接口与本机设置。
- **SecondBrain**：`prime_memory_dir` 和 `prime_memory_grant` 分别指向主库及其专属授权，保留 SecondBrain V2 接口。保持原身份搬迁时用当前发布版的 `PrimeMemoryBridge.rebind_v2` 核验原来源和代次；重载 Hub 后检查健康状态、同步队列和回执。更换身份必须走重新授权流程。

## 启动与观察

登录启动项以当前用户运行根目录内的 PowerShell 脚本，依赖标准位置安装的 Node.js，并使用互斥锁防止重复拉起保活程序。保活程序按库独立探测及退避重启；看不到预期库、发现身份冲突或另一个写进程时，不得用新库覆盖。

```powershell
$root = Join-Path $env:LOCALAPPDATA 'PrimeMemory'
$check = Join-Path $root 'runtime/scripts/supervise.mjs'
node --no-warnings $check $root --status
node --no-warnings $check $root --once
```

两条命令只做检查，不负责启动服务。使用当前运行目录里的脚本，并分别检查退出码。两条都返回 0 才能判定受管双库就绪。输出按本机运维资料处理，不要公开描述文件、授权文件或请求头。

| 观察结果 | 如何处理 |
| --- | --- |
| `--status` 与 `--once` 都通过 | 前者已核验保活实例、心跳与两库实时健康，后者独立探测两库。部署任务退出后，再跨过一次 `ttlMs` 复查，确认 `heartbeatSeq` 增长，进程仍在运行 |
| `--once` 通过，`--status` 失败 | 两库当前可用，自动重启能力尚未确认。核对 `reason`、`stale`、`supervisorCheckReason` 和运行包路径。新版要求实例应答，用新版脚本检查旧版保活会失败 |
| 任一角色离线 | 查看 `roles.primary`、`roles.personal` 的 `reason`、`pidAlive` 与 `healthOk`。核对身份、代次、库目录和端口，保留健康角色，避免同时重启两库 |
| 存在 `paused` | 确认维护方和停写进度。保活程序会停止拉起角色，已有守护进程可能仍在运行。只有创建标记的维护流程才能在确认安全后移走它 |

`status.json` 是最近一次快照。正常暂停或有序停止会清除顶层与两库的就绪状态。强制结束进程组可能留下旧的 `ready=true`。即使 PID 已被其他进程复用，实时检查仍要求当前根目录对应的保活实例应答，核对启动时间和 `supervisorInstanceId`。重启会生成新实例标识，库的 `generation` 不随之改变。

Windows 登录脚本将心跳有效期设为 20 秒。若部署命令结束后进程一同退出，先确认维护已结束、当前未暂停且没有活跃保活实例，再从用户桌面启动既有登录快捷方式。保留独立于部署任务的启动进程，并重复上表检查。

## 停写与恢复

1. 暂停包括 Antigravity (AGY)、Jarvis 2.0 与 SecondBrain 在内的三宿主写入，保存配置、登录项、当前发布包、身份清单及宿主一致性备份。在根目录创建 `paused`，等待保活进程退出。核验两库的 PID、目录、授权健康响应及身份，再通过各自本机管理接口有序关闭并确认端口释放。
2. 完整备份两库目录。异常停止时连同 WAL、SHM、日志和描述文件原样封存，只在副本上恢复。执行 SQLite 完整性、外键、事件链和授权检查。严禁用空库替代丢失的库，禁止把未核实的会话或其他项目历史导入个人库。
3. 仅需撤回代码时保留当前数据库和授权，将已验收的同协议运行包及配套宿主入口一起恢复。需要从独立快照恢复数据时，遵循[现行离线维护与恢复](native.md#离线维护)的 `freeze` / `restore` 证明流程，先核对备份头与当前事件链、宿主撤回和待处理操作，处理完差异后再恢复同一逻辑库到原位置。不要同时运行两份相同身份的可写库。
4. 历史旧 DSH 跨格式回退工具已整体冻结至 `archive/dsh/`，不再作为主包运行或日常恢复路径；不要用旧配置或旧格式覆盖现行独立库。
5. 核对独立包的文件清单和 AGY 的 MCP、Hook 实际加载路径。AGY 可能直接引用源码目录。两处代码要来自同一版本，确认旧客户端已退出或重载。不要仅凭 PID 结束进程。
6. 移走本次维护创建的暂停标记，启动登录快捷方式。按[启动与观察](#启动与观察)复查实时状态及心跳，确认只有一个保活实例和每库一个守护进程。核实两库身份、允许和拒绝的项目、个人检索与 Hub 同步队列，再恢复写入。日常回归可使用 `npm run test:operations` 在隔离环境验证。
