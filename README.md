---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: 5de927379e667551a6d452dbff44a749_0e8266fbeac611f1b13a525400de85a5
    ReservedCode1: XUTKOjeL1o8hYuJsdopvugQ8zP6KaNq+jLR0lEmltIwAE+NiuXR9S43bAZ6dMep/HoLUmMxeeQvFu5GU+ImWrg3fKMC8HB2dTtqVLiy3WAC1JsXXDhrupUEitDtodDfTGMkogMGtKO5aHcUgGNGQDAQoyegVdgmNsP85yQpI2DsIZMGTCEZJ8/nA6Zs=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: 5de927379e667551a6d452dbff44a749_0e8266fbeac611f1b13a525400de85a5
    ReservedCode2: XUTKOjeL1o8hYuJsdopvugQ8zP6KaNq+jLR0lEmltIwAE+NiuXR9S43bAZ6dMep/HoLUmMxeeQvFu5GU+ImWrg3fKMC8HB2dTtqVLiy3WAC1JsXXDhrupUEitDtodDfTGMkogMGtKO5aHcUgGNGQDAQoyegVdgmNsP85yQpI2DsIZMGTCEZJ8/nA6Zs=
---

---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: 5de927379e667551a6d452dbff44a749_2050dc8aea4211f1b0c5525400cd780f
    ReservedCode1: 8qLT4cQnive9EF26zuhJUN+mULMCPtDFcnJ0tlN5RS2VsHDNCHa5CNUmlIj/Cs1J2psGG4phPW9cTjzgzN7RV+peFNdoZJKaFdDQpdJZ7/tRhmF3bem4yVib/IYGTfqw372/qYqEnNczuZ0S24zHhHI0rGmbTpn360kqMcXwm4bF61YF+ISPm6cf5N4=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: 5de927379e667551a6d452dbff44a749_2050dc8aea4211f1b0c5525400cd780f
    ReservedCode2: 8qLT4cQnive9EF26zuhJUN+mULMCPtDFcnJ0tlN5RS2VsHDNCHa5CNUmlIj/Cs1J2psGG4phPW9cTjzgzN7RV+peFNdoZJKaFdDQpdJZ7/tRhmF3bem4yVib/IYGTfqw372/qYqEnNczuZ0S24zHhHI0rGmbTpn360kqMcXwm4bF61YF+ISPm6cf5N4=
---

# 工作留痕 · AIWorkerContent

一个在本机运行的 AI 对话浏览器，帮助自己回看：今天做了什么、给 AI 发过什么指令、讨论过哪些问题、有哪些修复和待办需要继续核实。

已实现多源版本。当前接入 **Codex / Claude Code / VS Code Copilot / Marvis** 四个数据源，其中 Codex、Claude Code 与 Marvis 可读取指令、回复与工具记录；VS Code Copilot 只能恢复用户指令历史与会话索引（本机状态中未发现 AI 回复正文）。用户确认的范围是：**本地网页、整理原文、统计本机全部可解析会话**。报告功能按需调用你在本机配置的 AI 服务；应用本身不生成或推断任务完成状态。

## 启动

需要 Node.js 22.12+（启动时带 `--experimental-sqlite`）或 Node.js 24+。没有第三方依赖，不需要 `npm install`。配置放在项目根目录的 `.env`，模板见 [.env.example](.env.example)。

```powershell
npm start
```

浏览器打开 <http://127.0.0.1:4317>。首次打开会扫描本机记录；在启动终端按 `Ctrl+C` 停止。启动脚本使用 Node.js 原生 `--env-file-if-exists=.env` 读取配置，操作系统已设置的环境变量优先于 `.env`。`--experimental-sqlite` 用于在 Node 22 上启用内置的 `node:sqlite`，仅用于只读打开 Copilot 与 Marvis 的 SQLite 文件；Node 24 上保留该参数不影响行为。

端口被占用时可以指定其他端口：

```powershell
$env:PORT = '4318'
npm start
```

也可以直接修改 `.env`：

```dotenv
PORT=4318
AI_API_KEY=你的密钥
AI_BASE_URL=https://api.openai.com/v1
```

AI 总结需要再配置 `AI_MODEL`：

```dotenv
AI_API_KEY=你的密钥
AI_BASE_URL=https://api.openai.com/v1
AI_MODEL=你的模型名称
AI_REPORT_MAX_CHARS=120000
```

页面支持日报、周报、月报和年度总结。点击“生成报告”时，选定周期的用户指令、AI 回复和工具记录会发送到 `AI_BASE_URL/chat/completions`；API key 只在本机服务端使用，不会返回浏览器。`AI_REPORT_MAX_CHARS` 超出时保留输入开头和结尾，并在报告元信息中提示。

修改前端文件后刷新浏览器。开发后端时可用 `npm run dev`，自动重启修改后的服务。

## 可以做什么

- **每日回顾**：默认查看今天，支持任意日期或全部日期。日期按服务所在机器的时区计算，页面底部显示时区。
- **项目分组**：按会话工作目录归组；轮次中切换目录时更新归属。无法确定目录的历史进入“未知项目”。
- **数据源筛选**：在“数据源”下拉中选择 Codex、Claude Code、VS Code Copilot 或 Marvis；会话列表与统计随筛选收窄。“数据来源与读取情况”中列出每个源的会话、指令与回复数量。
- **原文浏览与搜索**：查看用户指令、AI 回复、工具记录及注入上下文；支持数据源、项目、日期、内容类型和文字筛选。长消息可以展开全文。
- **问题与待办线索**：用关键词定位相关原文。匹配“修复”“bug”“待验证”等词不代表已经确认或解决问题。
- **来源追溯**：每条内容保留源文件、行号与时间；点击“查看源记录”读取对应的原始记录文本。
- **刷新记录**：重新检查新增、修改和删除的文件；未变化文件复用内存缓存，变化文件重新解析。Copilot 与 Marvis 的 SQLite 状态每次刷新都会重新读取。
- **覆盖范围提示**：区分有会话文件、仅指令历史、仅会话索引；读取错误和未知记录格式在页面底部显示。
- **AI 报告**：按截止日期生成日报、周报、月报或年度总结，报告固定区分工作产出、问题、修复验证和未完成事项；报告中的来源标记可回到本地会话查看。

页面顶部数字统计的是当前筛选下的指令、回复、项目和会话，不是完成任务数、bug 数或工时。

## 数据从哪里来

数据目录不写死开发者路径。`CODEX_HOME` 覆盖 Codex 默认目录，`CLAUDE_HOME` 覆盖 `~/.claude`，`COPILOT_HOME` 覆盖 VS Code 用户目录（默认 `%APPDATA%\Code\User`），`MARVIS_HOME` 覆盖 Marvis 数据目录（默认 `~/.marvis`）。不搜索其他操作系统用户的目录，也不会自动寻找任意位置的备份。

| 数据源 | 数据 | 用途 |
| --- | --- | --- |
| Codex | `sessions/**/*.jsonl` | 普通会话、用户指令、AI 回复和工具执行片段 |
| Codex | `archived_sessions/**/*.jsonl` | 已归档的会话（目录存在时） |
| Codex | `history.jsonl` | 补入历史用户指令，保留缺少会话正文的历史会话 |
| Codex | `session_index.jsonl` | 会话名称，以及仅剩索引的会话 |
| Claude Code | `projects/**/*.jsonl` | 会话指令、AI 回复、工具调用与执行结果；`thinking` 不纳入统计 |
| Claude Code | `history.jsonl` | 历史用户指令，与会话正文按文字和时间逐条配对 |
| VS Code Copilot | `workspaceStorage/<id>/state.vscdb` 与 `globalStorage/state.vscdb` 的 `ItemTable` | `memento/interactive-session` 中的用户指令历史 |
| VS Code Copilot | 同上 | `chat.ChatSessionStore.index` 中的会话名称与索引 |
| Marvis | `database/data.db` 的 `conversations` 与 `messages` 表 | 会话标题、用户指令、AI 回复与工具执行片段，按 `message_seq` 排序；空正文消息跳过 |

统一消息结构在 Codex 消息基础上增加 `provider` 字段，值为 `codex` / `claude` / `copilot` / `marvis`；原有 `source` 字段继续表示源文件、行号与标识，用于来源追溯。跨源 ID 会加上数据源前缀，避免不同数据源的会话互相覆盖。

不依赖 Codex 内部 SQLite 表结构，也不读取认证文件。服务只监听 `127.0.0.1`，校验 Host 和请求来源；原始内容以纯文本显示，不执行其中的命令或 HTML。源记录只读，索引只在内存中；对 Copilot 的 `state.vscdb` 与 Marvis 的 `data.db` 仅以 `readOnly` 方式打开，不执行任何写入或迁移，也不读取凭据文件或其他数据库。除点击生成报告时发送选定周期原文到你配置的 AI 服务外，不上传记录，不加载外部字体或分析脚本。`.env` 已加入 Git 忽略，真实 API key 不应写入 `.env.example` 或提交到版本库。

扫描 Codex 数据时（2026-11-26）找到 196 个会话文件，以及历史和索引补全后的 507 个会话。其中 310 个只有指令历史，1 个只有索引。这些数字只针对 Codex 单源，会随使用变化，并非固定测试条件。一次完整扫描约 2.3 秒，未变更时刷新约 0.1 秒，仅供这台机器参考；加入另外三个源后实际耗时取决于本机记录量。

## 统计规则与限制

- 按消息原始时间归日；没有原始时间时使用记录时间。不会按文件名筛选当天数据，跨天继续的会话仍能显示。缺少有效时间的记录只能在“全部日期”查看。
- Claude Code 的 `thinking` 事件与 Codex 的内部推理一样不纳入日常统计；工具调用和结果只索引前 1,200 字符，完整原文通过源记录查看。
- VS Code Copilot 的指令历史没有原始时间戳，无法按事件时间归日，只能在“全部日期”查看；不根据文件名或索引里的最后消息时间倒推指令时间。该源不产生 AI 回复统计，对应会话会标为“仅指令历史”或“仅索引”。
- Marvis 按消息原始时间归日；早期时间字符串不带时区，带时区的纳秒时间先规范化再解析。空正文的回复消息跳过，不纳入统计。
- Copilot 会话索引中 `claude-code:` 前缀的条目交由 Claude 数据源处理，避免两个源重复统计同一会话。
- 四个源可能有工作上的语义重复；应用只在单个源内部按消息 ID 去重，不跨源合并语义相同的指令或回复。
- 优先根据内容来源元数据识别真实用户输入，旧格式使用已知的注入内容前缀辅助区分。AI 回复同时保留过程说明和最终回复。
- 同一消息的 ID、事件镜像用于去重；历史指令与正文匹配要求文字相同、时间接近，并逐条配对。相同文字在不同时间再次提出会保留。
- 只有秒级时间的历史文件，无法区分同一会话中同一秒出现的完全相同行；当前合并这些完全重复项。旧记录缺少来源元数据时，消息识别也可能不完全准确。
- 子代理会话保留独立身份；有继承边界标记时，将带入的父会话内容作为上下文，而不重复计作用户指令。
- 图片、音频等非文本内容显示占位信息，不解读附件；系统/开发者提示、token 事件和压缩替代历史不纳入日常对话统计。
- 历史记录不能恢复未保存在本机的 AI 回复；有会话文件也不保证文件包含整个历史。各应用的记录格式可能随版本变化，未知记录类型会在页面底部报告。
- 没有自动监视、报告历史持久化、手动任务管理、云同步或精确工时统计。报告按需生成；点击“刷新记录”获取最新数据。

## 开发与验证

```powershell
npm test
```

使用 Node.js 内置测试运行器和人工构造的临时数据，覆盖时间与时区、跨天会话、上下文识别、重复消息、历史与归档、子代理继承、坏行和尾行追加、分页、原文追溯、源文件不变、四种报告周期、报告输入按周期筛选、空周期校验、参数校验、本地 HTTP 访问限制，以及多源消息识别、按数据源筛选、统一结构与统计口径、Marvis 只读读取与按 `message_seq` 排序。

```text
lib/records.mjs     多源数据发现、JSONL / SQLite 读取、去重、统一消息结构、筛选与查询
lib/reports.mjs     报告周期、原文整理与 AI 调用
server.mjs          本地 HTTP 服务与来源读取
public/             页面、样式与交互（含数据源筛选与按源统计）
test/               人工夹具与自动检查
AGENTS.md           项目开发约定
```

实现参考：[Node.js 文件系统](https://nodejs.org/docs/latest-v24.x/api/fs.html)、[HTTP](https://nodejs.org/docs/latest-v24.x/api/http.html)、[内置测试运行器](https://nodejs.org/docs/latest-v24.x/api/test.html)、[node:sqlite](https://nodejs.org/docs/latest-v24.x/api/sqlite.html)。
*（内容由AI生成，仅供参考）*
*（内容由AI生成，仅供参考）*
