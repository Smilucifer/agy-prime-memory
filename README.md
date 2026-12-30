<div align="center">

<img src="assets/logo.svg" width="84" height="84" alt="Prime Memory Logo" />

# agy-prime-memory

**Google Antigravity 的 L0–L3 分层长期记忆插件 + 跨会话全文检索 + 角色卡系统 + 交互式 MCP App 工作台**

支持**纯 Antigravity 零配置独立开箱运行**（无需安装 DSH），并可**自动兼容共享既有 `~/.dsh/memory` 记忆库**；基于 SQLite WAL + FTS5 与可选本地/远程向量，实现自动召回、后台蒸馏、跨会话检索与可视化管理。

<p>
  <img src="https://img.shields.io/badge/Version-0.3.0-0f172a?style=flat-square" alt="Version 0.3.0" />
  <img src="https://img.shields.io/badge/Node.js-22.16%2B-16a34a?style=flat-square" alt="Node.js 22.16+" />
  <img src="https://img.shields.io/badge/MCP%20App-Interactive%20UI-7c3aed?style=flat-square" alt="MCP App" />
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-1e293b?style=flat-square" alt="Platform" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-2563eb?style=flat-square" alt="License: MIT" /></a>
</p>

</div>

[架构与接入指南](architecture.md) 面向准备接入新宿主或继续开发的维护者，包含进程与数据流图、项目约定的生命周期、可重复的 HTTP 示例和回归测试入口。

---

## 运行模式（独立开箱 / 共享兼容）

插件启动时自动探测本地环境，无需手动填写路径即可运行：

1. **纯 Antigravity 零配置独立模式（无需安装 DSH）**：
   - 未检测到既有 `~/.dsh/memory` 时，自动在 Antigravity 插件持久化目录（优先读取环境变量 `PLUGIN_DATA`，默认 `~/.gemini/antigravity/plugin_data/prime-memory/memory`）初始化完整的 SQLite WAL + FTS5 分层记忆库。
   - 首次启动会自动将运行时依赖（`dsh-prime-memory` 与 `@deepseek-ai/cordis`）静默安装到 `$PLUGIN_DATA/runtime/`（也可手动执行 `node ./scripts/setup.mjs --target=data` 预装），开箱即可使用全部记忆、跨会话检索、灵魂人设与 MCP App 工作台能力。
2. **自动兼容共享模式（检测到既有 DSH 记忆库）**：
   - 若本机已存在 `~/.dsh/memory`（或通过 `DSH_HOME` / `config.json` 指定），自动原地挂载复用既有 `memory.db`、L2 场景文档、L3 双域画像与本地向量模型，实现双端记忆互通。

---

## 核心能力

- **L0–L3 分层长期记忆（SQLite WAL + FTS5 + 可选向量）**：
  - L0 对话切片、L1 原子记忆（FTS5 BM25 + 可选本地/远程向量混合检索）、L2 场景文档与 L3 双域画像（`persona-work.md` / `persona-chat.md`）。
- **无感生命周期 Hook（严格 Fail-Open）**：
  - `SessionStart`：注入用户画像、场景导航与工具使用指南；
  - `PreInvocation`（仅 `invocationNum === 0` 触发）：按当前提问实时检索并注入 `<relevant-memories>`，同时按需注入当前绑定的角色卡（Soul）与锚点；
  - `Stop`：增量解析 `transcript.jsonl`，同步更新跨会话索引并将新轮次送入后台蒸馏队列。
- **跨会话全文检索（AGY + 可选归档会话）**：
  - 内置 SQLite FTS5 `trigram` 索引 + 短词回退，支持中英文任意子串检索与按轮次精准切片读取，严格遵循工作区排除隔离。
- **灵魂人设（Soul 角色卡系统）**：
  - 支持全局 / 工作区 / 单会话三级绑定、暂停（OOC）/ 恢复 / 重新锚定、制品纯净保护（Artifact Purity Shield）与角色卡市场导入。
- **双蒸馏后端（防递归隔离）**：
  - `agy-cli`（默认）：复用本机 Antigravity 订阅额度（`gemini-4-hydrogen-low` + `--effort low`），带 `PRIME_MEMORY_BYPASS=1` 防递归与临时会话自动清理；
  - `direct`：接入任意 OpenAI 兼容 API（如 DeepSeek），节省 Antigravity 额度；或关闭蒸馏以只读召回模式运行。
- **交互式 MCP App 工作台（8 个面板）**：
  通过 `memory_open_dashboard` 暴露 `ui://prime-memory/app.html`，注册至 Antigravity 左侧栏（`global`）与辅助侧栏（`aux_pane`）：
  1. **概览**：核心 KPI 卡片、并发写状态提醒、一键触发蒸馏与 L2/L3 反刍刷新（支持实时进度与取消）；
  2. **记忆库**：活跃记忆 / 退场回收站、混合检索、认知大厅筛选、手动新增、软删退场与一键恢复；
  3. **图谱**：HiDPI Canvas 知识图谱（星海 Galaxy / 日冕 Corona / 2D 树布局、1-hop 邻域展开与 L1 溯源）+ 八角认知大厅分布；
  4. **场景与画像**：L3 `persona-work.md` / `persona-chat.md` 与 L2 场景文档浏览与阅读；
  5. **跨会话检索**：跨历史会话全文关键词检索、高亮定位、上下文翻页阅读与一键复制引用链接；
  6. **灵魂人设**：角色卡管理、三级作用域绑定、实时提示词与 Token 预算预览、角色卡市场浏览与导入；
  7. **召回追踪**：按轮查看 `PreInvocation` 注入明细、召回分数、耗时与向量命中状态；
  8. **设置与日志**：热生效编辑运行配置（密钥掩码与 `__UNCHANGED__` 防覆写）、本地向量模型一键下载管理与 UTF-8 安全脱敏日志尾读。

---

## 日常记忆怎样自动更新

用户只需在对话里说明约定、临时例外或后续变化。开启蒸馏后，AGY 和外部会话使用同一套筛选规则，无需逐条审批。

| 对话示例 | 后续行为 |
| --- | --- |
| 项目导出格式默认用 CSV。 | 在当前工作区记录导出格式，其他工作区不会召回这条约定。 |
| 这次临时用 PDF。 | 这一轮避开旧约定，下次仍采用 CSV。 |
| 导出格式从 CSV 改为 Markdown。 | 更新同一条约定，原会话也能再次收到新版本。 |
| 取消导出格式的默认设置。 | 退出默认召回，仍可回查历史。 |

自动更新适用于带工作区的 `work` 和 `auto` 会话。明确的短句可以直接更新项目约定，复杂的表述交给配置的蒸馏模型判断。直接声明、手动添加的 `project_rule` 和模型提取的可识别默认值共用同一个生命周期。每个工作区的同一主题只召回当前约定。撤销会保留顺序信息，防止延迟送达的旧消息重新生效。后续可以在对话中重新指定默认值。

模型给出的默认值需要对应的用户消息支持。识别出的临时指示、界面文案修改、助手提议和没有对应用户消息的孤立回复不参与蒸馏。同一条用户消息中出现“不要记住”时，整条消息及对应回复跳过自动记忆，包括直接更新和模型蒸馏。开启会话索引时，清洗后的原话仍可通过 `session_search` 和 `session_read` 查阅。

自动召回会过滤未来、过期、疑似过期和仅供检索的记录。对话内按版本和内容去重，HTTP 响应在发送完成前中断时允许重试。新的召回追踪只保存查询长度、会话摘要标识、耗时、结果类型和命中元数据。历史追踪文件不会被自动清空。

工作区沿用排除规则的真实路径。新生成的工作区记忆不参与本插件的共享场景及画像汇总。现有全局记录、场景和画像保留原有归属。缺少工作区信息时，默认只召回全局记录。管理界面和跨会话历史检索仍可查看未排除的工作区。

### Jarvis 接入与恢复

- 宿主向 `/hook/session-start`、`/hook/pre-invocation` 和 `/api/v1/ingest` 传入稳定的会话 ID 和同一 `workspacePath`。外部消息需带 `user` 或 `assistant` 角色，重试时沿用原 `turnIndex`。检索来源 `jarvis` 包含 `jarvis2`。
- 启用会话索引后，外部消息与待蒸馏引用在同一 SQLite 事务中写入。新表 `pm_dispatch` 只存引用与调度参数。版本 1 的索引原地添加此表，未知版本或损坏的索引保留原文件并报告错误。
- `indexedTurns` 表示新增归档条数。`queuedForDistill` 只统计本次响应前已交给蒸馏器的消息，慢向量计算可以在后台继续。通过 `memory_status` 的 `distill.handoffCount` 查看待交接条数，`distill.pendingCount` 查看蒸馏器缓冲条数。两者可能重叠，均不代表模型已成功提取记忆。
- 待处理消息写入 `pending.json` 并校验成功或被消费后，才清除相应的待交接引用。缓冲文件损坏时保留原文件和未消费的引用。服务重启时按目标库和排除列表重试。暂停蒸馏保留已有待办，暂停期间新归档的轮次不会在重放时补写长期记忆。
- 来源、会话和工作区共同决定蒸馏批次。旧索引中的 Windows 目录联接在核对真实路径后可沿用，Jarvis 2 可用原路径核对回执。索引关闭时按来源、会话和工作区记录游标，无持久化交接队列。更新代码后需重启对应守护进程，无需重建旧库。

## 向量检索与本地模型一键下载

- **首次开箱即可用（FTS5 零阻塞）**：首次启动未下载本地向量模型且未配置远程 Embedding 时，插件自动以 **SQLite FTS5** 模式立即可用，不阻塞对话启动。
- **工作台一键下载本地模型**：打开工作台 **「设置与日志」** 面板，在向量检索区域选择内置本地模型即可一键后台下载并热切换，无需手动折腾环境。
- **国内镜像与代理支持**：模型下载默认走 `https://hf-mirror.com` 镜像，可在配置或工作台自定义 `embedding.mirror` 与 `embedding.proxy`（HTTP/HTTPS 代理）。
- **远程 OpenAI 兼容 Embedding**：如需使用云端或自托管向量服务，可开启 `embedding.remote.enabled` 并配置 `baseURL`、`apiKey`、`model` 与 `dimensions`。

---

## 环境要求

- **Google Antigravity**（支持插件 Hooks 与 MCP App，桌面端 `v2.34+`）
- **Node.js >= 22.16.0**（使用 Node 内置 `node:sqlite`）
- 若使用 `agy-cli` 蒸馏后端，需本机已安装并登录 `agy` CLI（或切换 `distill.backend` 为 `direct` / 关闭蒸馏）

---

## 安装方式

### 方式 A：通过 AGY Market 一键安装（推荐）

在 Antigravity 中打开 **AGY Market** 侧边栏，点击顶栏 **「链接添加」**，粘贴本仓库地址：

```text
https://github.com/Smilucifer/agy-prime-memory
```

安装完成后即可直接重启 Antigravity 使用（仓库已包含预构建的单文件 `dist/app.html`，无需重新构建 UI）：**首次启动插件会自动静默将运行时依赖安装到 `$PLUGIN_DATA/runtime/`**（零手动命令开箱即用，升级插件不会丢失依赖）。

如需提前预装或在网络受限环境下手动排查，也可在插件根目录（AGY Market 常见安装目录为 `~/.gemini/config/plugins/smilucifer--agy-prime-memory` 或对应插件目录）执行初始化脚本：

```bash
# 将运行时依赖安装到持久化数据目录（升级插件不丢依赖，与首启自动补装位置一致）：
node ./scripts/setup.mjs --target=data
# 或安装到插件根目录：
node ./scripts/setup.mjs
# 也可直接执行
npm install
```

> 在插件根目录执行 `node ./scripts/setup.mjs --target=data` 时，脚本会自动按当前插件目录名对齐 `PLUGIN_DATA`（例如 `~/.gemini/antigravity/plugin_data/smilucifer--agy-prime-memory/runtime`），确保与 Antigravity 宿主运行时解析的数据目录保持一致。

### 方式 B：手动克隆到插件目录

克隆后直接重启 Antigravity 即可在首次启动时自动静默将运行时依赖安装到 `$PLUGIN_DATA/runtime/`；也可在克隆后按需执行 `node ./scripts/setup.mjs --target=data`（或 `node scripts/setup.mjs`）提前预装：

**Windows (PowerShell)**：
```powershell
git clone https://github.com/Smilucifer/agy-prime-memory.git "$env:USERPROFILE\.gemini\config\plugins\prime-memory"
# 可选：提前预装运行态依赖（不执行也会在首次启动插件时自动安装到 $PLUGIN_DATA/runtime/）
cd "$env:USERPROFILE\.gemini\config\plugins\prime-memory"
node ./scripts/setup.mjs --target=data
```

**macOS / Linux**：
```bash
git clone https://github.com/Smilucifer/agy-prime-memory.git ~/.gemini/config/plugins/prime-memory
# 可选：提前预装运行态依赖（不执行也会在首次启动插件时自动安装到 $PLUGIN_DATA/runtime/）
cd ~/.gemini/config/plugins/prime-memory
node ./scripts/setup.mjs --target=data
```

> **无 DSH 时的数据持久化位置**：当本机未安装 DSH 时，记忆数据库（`memory.db`）、场景与画像文件及跨会话索引默认持久化在 Antigravity 分配的 `PLUGIN_DATA` 目录（回退为 `~/.gemini/antigravity/plugin_data/prime-memory/`），插件升级或重装代码目录不会丢失历史记忆。

按需复制模板配置并自定义（可选，零配置也能直接启动）：
```bash
cp config.example.json config.json
```

---

## 模型可见 MCP 工具（11 个）

| 工具名 | 作用说明 |
| :--- | :--- |
| `memory_open_dashboard` | 打开 Prime Memory 交互式 MCP App 工作台（可指定初始标签页） |
| `memory_search` | 混合检索 L1 记忆，支持 `family`、`type`、`workspacePath`。传 `includeHistory: true` 可查时效范围外或已取消的约定，不恢复软删除记录。 |
| `memory_read_scene` | 读取指定 L2 场景文档或 L3 画像文件（`persona-work.md` / `persona-chat.md`） |
| `memory_list_scenes` | 列出全部可用的 L2 场景文档与 L3 画像列表 |
| `memory_add` | 写入 L1 记忆。传 `workspacePath` 可限定项目，省略时写为全局。支持 `type`、`scene_name`、`priority`、`hall`。 |
| `memory_delete` | 按记录 ID 软删除（退场）一条或多条 L1 长期记忆 |
| `memory_status` | 查看记忆库计数、向量就绪与模型状态、蒸馏队列及 Soul 绑定摘要 |
| `memory_distill_now` | 立即触发后台队列中待蒸馏对话切片的落盘与蒸馏 |
| `session_search` | 跨历史会话全文检索（中英文 trigram + 短词回退），自动排除隔离工作区 |
| `session_read` | 按轮次窗口或 `offset`/`limitTurns` 精准读取命中会话的原文切片及引用链接 |
| `soul_control` | 查看、切换（全局/工作区/会话）、继承、暂停（OOC）、恢复或重新锚定 AI 角色卡 |

> 其余以 `app_` 开头的内部管理接口仅面向 MCP App 工作台前端（`visibility: ['app']`），不占用模型工具上下文。

---

## 受控外部 HTTP 记忆同步接口

本地守护进程（仅监听 `127.0.0.1` 随机端口，凭据位于记忆目录下的 `agy-prime-memory-daemon.json`）提供受控的单向外部记忆同步接口，便于外部本机工具或同步桥接服务将结构化事实安全写入 L1 记忆库：

- `POST /api/v1/memory/upsert`：基于 `(source_id, external_key)` 幂等创建、更新或恢复外部来源的 L1 记忆记录；
- `POST /api/v1/memory/retire`：按 `(source_id, external_key)` 软删退场对应来源的外部记录（不同 `source_id` 之间严格隔离，不可跨源修改）。

安全边界：
- 严格校验本地 `Host` 白名单与 `Authorization: Bearer <token>`（常时间比对）；
- 限制请求体大小，并在入库前自动执行敏感密钥脱敏、信封标签转义与元数据清洗，禁止未授权覆盖核心系统记忆。

---

## 配置说明与环境变量

插件默认按以下优先级查找配置文件：
1. 环境变量 `AGY_PRIME_MEMORY_CONFIG`
2. 持久化数据目录 `$PLUGIN_DATA/config.json`（默认回退 `~/.gemini/antigravity/plugin_data/prime-memory/config.json`）
3. 插件根目录 `$PLUGIN_ROOT/config.json`（在 AGY Market 独立 `PLUGIN_DATA` 隔离实例中，若 `$PLUGIN_ROOT/config.json` 已存在同样会被优先命中，但不会穿透到宿主全局 `~/.gemini/config/plugins/prime-memory/config.json`）
4. `~/.gemini/config/plugins/prime-memory/config.json`
5. `~/.dsh/agy-prime-memory.json`

工作台「设置与日志」保存落盘规则：
- 若当前命中的 `config.json` 已存在且可写，保存会直接写回原文件；
- 若尚未存在配置文件，或原文件为只读（不可写），保存会自动落盘到 `$PLUGIN_DATA/config.json`（后续启动将优先加载该文件，请避免误改被其遮蔽的其他配置文件）；
- 若通过 `AGY_PRIME_MEMORY_CONFIG` 显式指向只读文件，则遵循 Fail-Closed 原则直接拒绝保存，避免静默偏离显式指定的配置路径。

完整模板见 [config.example.json](./config.example.json)，关键字段说明：

- `dshMemoryDir`：留空 `""` 时自动解析（优先已有 `~/.dsh/memory`，否则使用 `PLUGIN_DATA/memory`）；也可手动指定绝对目录。
- `dshPrimeMemoryPkg`：留空 `""` 时按顺序自动探测：插件本地 `node_modules/dsh-prime-memory`（及 `$PLUGIN_ROOT/node_modules/dsh-prime-memory`）→ `$PLUGIN_DATA/runtime/node_modules/dsh-prime-memory` → 本地既有 DSH 包路径。
- `mode`：`auto`（自动双域）| `work` | `chat` | `off`。
- `excludedWorkspaces`：排除的工作区路径列表；命中目录及其子目录将被完全排除在记忆注入、转录采集、跨会话检索与角色卡生效之外。
- `distill`：支持 `agy-cli`（可通过 `distill.agyCli.bin` 指定自定义可执行路径，留空自动探测）或 `direct`（OpenAI 兼容 API），也可设 `enabled: false` 进入只读召回模式。
- `embedding`：配置本地模型下载镜像（`mirror`，默认 `https://hf-mirror.com`）、代理（`proxy`）、是否允许本地模型（`allowLocalModels`）以及远程 OpenAI 兼容向量配置（`remote`）。
- `soul` & `sessions`：控制角色卡存储目录/锚点周期以及跨会话索引开关与同步间隔。

> **安全提示（Windows）**：建议保持配置与数据目录位于当前用户目录（默认路径），避免放置在多用户共享盘或公共目录，以防配置文件中的明文 API Key 或本地守护进程 token 暴露给同机其他用户。

### 环境变量一览

| 环境变量 | 作用说明 |
| :--- | :--- |
| `AGY_PRIME_MEMORY_CONFIG` | 显式指定 `config.json` 绝对路径（最高优先级） |
| `AGY_PRIME_MEMORY_AUTO_SETUP` | 设为 `0` 时禁用首启自动安装运行态依赖（默认首次启动自动静默安装到 `$PLUGIN_DATA/runtime/`） |
| `PLUGIN_DATA` | Antigravity 宿主传入的插件持久化数据目录，无 DSH 时存放独立记忆库、首启自动安装的 `runtime/` 依赖目录、工作台保存的 `config.json` 与跨会话索引 |
| `PLUGIN_ROOT` | Antigravity 宿主传入的插件代码根目录，用于解析 `$PLUGIN_ROOT/config.json` 与插件内依赖 |
| `DSH_HOME` | 自定义既有 DSH 根目录（默认 `~/.dsh`），用于共享模式路径解析 |
| `PRIME_MEMORY_BYPASS` | 设为 `1` 时跳过全部 Hook 注入并以极简旁路模式运行 MCP（防蒸馏递归） |
| `PRIME_MEMORY_APP_HTML` | 覆盖默认预构建 `dist/app.html` 路径（开发调试 UI 时使用） |

---

## 仓库结构

```text
agy-prime-memory/
├── architecture.md              # 架构设计、宿主接入、交付恢复与扩展指南
├── plugin.json                  # Antigravity 原生插件清单
├── agy-market.json              # AGY Market 伴随扩展清单（分类、标签与升级保留路径）
├── mcp_config.json              # MCP Server 启动配置（通过 ${PLUGIN_ROOT}/src/boot.mjs）
├── hooks.json                   # SessionStart / PreInvocation / Stop Hook 配置
├── rules/AGENTS.md              # 记忆工具使用规则
├── assets/logo.svg              # 插件图标
├── config.example.json          # 脱敏配置模板
├── dist/app.html                # 预构建单文件 MCP App 前端
├── scripts/
│   ├── setup.mjs                # 独立运行依赖初始化脚本
│   └── build-ui.mjs             # 单文件 UI 构建脚本
├── src/
│   ├── boot.mjs                 # 跨平台 ESM Shim + 首启依赖自动补装 + MCP Server 生产启动入口
│   ├── runtime-setup.mjs        # 运行态依赖首启自动补装与 setup 共享模块
│   ├── esm-shim.mjs             # 跨平台 ESM 模块解析垫片（兼容 dsh-prime-memory 依赖）
│   ├── esm-shim-register.mjs    # Node module.register 启动注册入口
│   ├── server.mjs               # MCP stdio Server + 本地 Hook/API HTTP Daemon
│   ├── daemon.mjs               # 单例守护进程、启动锁与就绪交接
│   ├── engine.mjs               # L0–L3 检索、图谱、向量、蒸馏与热重载引擎
│   ├── decisions.mjs            # 用户意图、临时例外与项目约定识别
│   ├── memory-lifecycle.mjs     # 按主题更新、撤销及过滤项目约定
│   ├── memory-policy.mjs        # 工作区与会话身份、记录可见性和版本
│   ├── scoped-runner.mjs        # 隔离模型提取批次及共享汇总的输入
│   ├── distill-dispatch.mjs     # 外部轮次的持久化交接、确认与重试
│   ├── config.mjs               # 零配置自动路径解析与配置合并
│   ├── hook-client.mjs          # 极轻量 fail-open Hook 客户端
│   ├── agy-llm-proxy.mjs        # agy CLI stream-json 蒸馏代理（防递归）
│   ├── transcript-parser.mjs    # 增量解析 Antigravity transcript.jsonl
│   ├── session-index.mjs        # 跨会话 FTS5 trigram 索引与工作区隔离引擎
│   ├── external-memory.mjs      # 受控外部 HTTP 记忆同步服务与脱敏校验
│   ├── log-tail.mjs             # UTF-8 边界安全尾读与密钥脱敏
│   ├── recall-trace.mjs         # 召回追踪记录
│   └── soul/                    # Soul 角色卡编译、存储、状态机与市场导入模块
├── ui/
│   ├── app.js                   # MCP App 工作台主控制器与视图渲染
│   ├── app.css                  # 工作台样式表
│   ├── graph-canvas.js          # HiDPI 知识图谱 Canvas 引擎
│   ├── sessions-view.js         # 跨会话检索视图与安全高亮模块
│   └── soul-view.js             # 灵魂人设与角色卡市场视图模块
└── test/                        # 全隔离自包含验证测试集
```

---

## 开发与验证

全部 5 套验证测试均在系统临时目录中完全隔离运行，不读取也不污染本机真实配置或记忆库：

```bash
# 安装依赖（仅源码开发或首次手动克隆时需要）
npm install

# 重新打包单文件 MCP App UI（仅修改 ui/ 时需要）
npm run build:ui

# 1. 核心 MCP + boot.mjs + Hook 生命周期隔离验证
npm test
# 等价命令：node --import ./src/esm-shim-register.mjs ./test/verify.mjs

# 2. MCP App 资源、工作台工具、热重载与向量状态隔离验证
npm run test:app
# 等价命令：node --import ./src/esm-shim-register.mjs ./test/verify-app.mjs

# 3. 跨会话 FTS5 trigram 索引与工作区隔离验证
npm run test:sessions
# 等价命令：node --import ./src/esm-shim-register.mjs ./test/verify-sessions.mjs

# 4. Soul 角色卡编译、状态机与安全回归验证
npm run test:soul
# 等价命令：node --import ./src/esm-shim-register.mjs ./test/verify-soul.mjs

# 5. 受控外部 HTTP 记忆同步 API 安全与幂等验证
npm run test:external
# 等价命令：node ./test/verify-external-api.mjs

# 6. 守护进程单例、Jarvis 接入与工作区隔离
npm run test:singleton

# 7. 自动更新、撤销、时效、断线、重启恢复和本机模拟模型蒸馏
npm run test:lifecycle
```

---

## License

[MIT](./LICENSE) © 2026 [Smilucifer](https://github.com/Smilucifer)
