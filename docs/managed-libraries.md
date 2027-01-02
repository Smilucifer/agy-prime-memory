# 双库部署与故障恢复

适用于已完成迁移并激活的独立主库和个人库。两库分别服务项目记忆和个人记忆。宿主使用自己的授权，保活程序不替宿主授权。首次试跑请先看[独立内核运行手册](native.md)。

## 第一阶段兼容性

PM-J1 只允许[独立实验库](project-wire.md)登记。保活程序和托管启动入口继续要求格式 1，同时拒绝实验标记和 J1 登记状态。不得用实验库替换主库、个人库或它们的身份清单。

在源码根目录运行 `npm run test:operations` 可使用临时资料验证隔离和双库保活。要验证真实跨版本回退，请把可信的旧版源码解压到独立目录，设置 `PM_TEST_PREVIOUS` 指向包含 `src` 和 `scripts` 的旧版根目录，再运行以下命令。另一个用例验证旧版普通和维护入口均拒绝格式 2 且不修改数据。当前基线是 `c4c0e67`。不设置变量时，三次启动均使用当前版本，仅验证格式兼容。不要将变量指向数据库或用户配置。

```powershell
node --test --test-name-pattern="format 1 pair|only fresh explicit labs" test/verify-supervisor.mjs test/verify-project-isolation.mjs
```

## 数据归属

正式目录由用户账户管理。Windows 默认使用 `%LOCALAPPDATA%\PrimeMemory`。将这个目录与插件安装目录、插件缓存、源码、同步盘和备份目录分开。AGY 可以独立清理或卸载插件。限制目录访问权限，备份也要保护，因为授权和对话含有私密数据。

| 文件 | 用途 |
| --- | --- |
| `primary/prime.sqlite`、`personal/prime.sqlite` | 两个独立的 SQLite 数据库，目录内同时保存迁移清单和各自的授权文件 |
| `primary.json`、`personal.json` | 各自的 `kernel: "independent"`、绝对路径 `memoryDir`、`libraryBinding` 和运行配置 |
| `identities.json` | 从已核验的迁移记录分别固定 `primary`、`personal` 的 `library_id` 与 `generation`。禁止用启动时发现的陌生库覆盖这些值 |
| `runtime/`、`Start-PrimeMemory.ps1` | 用 `scripts/pack-core.mjs` 输出的独立包和复制到根目录的登录脚本 |
| `status.json`、`logs/` | 保活程序最近一次观察和运行日志。请使用下方命令检查实时状态 |
| `paused` | 运维暂停标记。阻止保活重启和受管启动，已有进程仍须单独停写和关闭 |

两个角色的 `memoryDir` 必须分别指向根目录的 `primary` 和 `personal`。每个角色的 `libraryBinding` 形如 `{"library_id":"<id>","generation":"<generation>"}`。激活清单、库内身份、状态和实际路径都要匹配。缺失、损坏、冻结或错代时拒绝就绪，保留故障现场。允许显式初始化新的非托管试验库。

## 宿主接入

- AGY 的插件配置保留主库的独立内核配置、绝对目录与身份，并将 `managedConfig` 指向受管根目录的 `primary.json`。插件和登录任务无论谁先启动都复用同一个通过校验的进程。安装后应保证插件入口和独立包来自同一版代码。
- Jarvis 2.0 的项目描述文件指向主库的 `agy-prime-memory-daemon.json`。个人描述文件指向个人库的 `prime-host.json` 并使用个人授权。保留原有的项目允许列表和个人写入设置。
- SecondBrain 的 `prime_memory_dir` 和 `prime_memory_grant` 分别指向主库及其中的专属授权。保持原身份搬迁时用当前发布版的 `PrimeMemoryBridge.rebind_v2` 核验原来源和代次。重载 Hub 后检查健康状态、同步队列和回执。更换身份必须走迁移及重新授权流程。

## 启动与观察

登录启动项以当前用户运行根目录内的 PowerShell 脚本。脚本依赖标准位置安装的 Node.js，使用互斥锁防止重复拉起保活程序。保活程序按库独立探测及退避重启。看不到预期库、发现身份冲突或另一个写进程时，不得用新库覆盖。登录脚本对保活程序的连续失败有次数上限，排障后可再次运行同一个快捷方式。

```powershell
$root = Join-Path $env:LOCALAPPDATA 'PrimeMemory'
$check = Join-Path $root 'runtime/scripts/supervise.mjs'
node --no-warnings $check $root --status
node --no-warnings $check $root --once
```

`--status` 同时检查保活进程、心跳新鲜度、角色 PID 和当前认证健康响应。`--once` 直接探测两库，不启动服务。两种检查在暂停或失败时返回非零退出码。单看描述文件的 `ready` 会遗漏强制结束的进程。不要把描述文件、授权文件或请求头贴到日志和工单中。

## 停写与回退

1. 暂停两宿主的写入，保存配置、登录项、当前发布包、身份清单及宿主一致性备份。创建根目录下的 `paused`，等待保活进程退出。核验两库的 PID、目录、授权健康响应及身份，再使用各自本机管理接口有序关闭。确认端口已释放。
2. 完整备份两库目录。异常停止时连同 WAL、SHM、日志和描述文件原样封存，只在副本上恢复。执行 SQLite 完整性、外键、事件链和授权检查。严禁用空库替代丢失的库，禁止把未核实的会话或其他项目历史导入个人库。
3. 仅需撤回代码时保留当前数据库和授权，将已验收的同协议运行包及配套宿主入口一起恢复。恢复数据时先核对备份头与当前事件链、宿主撤回和待处理操作，保留停写快照。处理完差异才可恢复同一逻辑库到原位置。不要同时运行两份相同身份的可写库。
4. 降级或重进独立内核时参照[联合回退流程](native.md#两个宿主怎样跟随回退包)。在全新目录验证回退包、检查点和两个宿主的对账结果。不要直接复制旧配置覆盖新授权。
5. 移走暂停标记，启动登录快捷方式。核验两种状态检查、两个库的身份、允许和拒绝的项目、个人检索与 Hub 同步队列，再恢复写入。用 `npm run test:operations` 在隔离环境执行故障回归。
