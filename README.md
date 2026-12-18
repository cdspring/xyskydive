# xyskydive

带客户端界面的 DeepSeek Harness 插件：对话输入框下方显示一个「xyskydive 能力探测」面板（`测试xy` + **启动探测** / **停止探测** 按钮 + 结果日志区），用于 Phase 1 模型路由能力探测。

## 结构

| 文件 | 作用 |
|---|---|
| `package.json` | 包清单：`dsh.bundle.patch` 声明 bundle 层；`dsh.client` 声明 Web 客户端模块；`exports` 导出 `.`、`./client`、`./locale/*.json`、`./icon` |
| `cordis.patch.yml` | bundle 层补丁：插入一行 `id: xyskydive`、`name: xyskydive` |
| `index.js` | 宿主侧入口：向 `webserver/request` 注册 `/xyskydive/probe/start|stop|state` 与 `/xyskydive/observe/start|stop|state` 同源接口；Phase 1 探测（解析 profile 的 provider、`ctx.credentials.resolve()` 取密钥、8 步探测）；Phase 2 观测（`llm/stream` / `tools/execute` / `cua/operation-submit` 三个钩子做分阶段计时与 token/成本统计） |
| `client.js` | 浏览器模块：向 `conversation.composer.dock` 注册面板，含「能力探测」与「运行观测」两段按钮、对应日志区以及分阶段耗时与成本表；两个日志区都可上下滚动、右下角可拖动调整高度，且只有滚动条位于底部时才自动跟随最新一行（向上翻看历史输出时不会被轮询拉回底部） |
| `locale/en.json`、`locale/zh.json` | 插件管理器读取的 `meta.title` / `meta.description` / `meta.detail` |
| `docs/DETAIL.md` | 插件详情页文档 |
| `icon.svg` | 插件图标（36×36，SVG） |

## 接口（同源，需请求头 `x-xyskydive-client: 1`）

- `POST /xyskydive/probe/start` → `{ ok, runId, status }`，若上一轮仍在运行会先中止它
- `POST /xyskydive/probe/stop` → `{ stopped, message, status }`，无运行中的探测时返回 `stopped:false`
- `GET /xyskydive/probe/state` → `{ runId, status, lines, startedAt, endedAt }`

`status` 取值：`idle` / `running` / `stopping` / `done` / `failed` / `stopped`。

## 观测接口（同源，需请求头 `x-xyskydive-client: 1`）

- `POST /xyskydive/observe/start` → `{ ok, windowId, open, startedAt }`，重置窗口并开始记录
- `POST /xyskydive/observe/stop` → `{ open, stopped, message, endedAt, pending, report }`，关闭窗口并返回报表；未打开时 `stopped:false`。`pending` 是此刻仍在进行中的 LLM/工具调用数；这些调用在关闭时已开始，结束后会补记进本窗口（日志行带 `[关闭后补记]`），面板在关闭后会继续轮询最多 3 分钟等待补记完成。
- `GET /xyskydive/observe/state` → `{ open, startedAt, endedAt, pending, pendingLlm, pendingTools, lines, overflow, report }`，`report` 在窗口打开期间会实时重算，关闭后如有在途调用结束也会更新

报表 `report` 结构：`rows`（`llm` / `tools` / `cua` / `idle`）、`totals`、`aux`、`models`、`windowMs`、`pricing`。

### 观测口径

- LLM：`llm/stream` 瀑布钩子里包裹流式迭代器，统计首 token 耗时、总耗时、`chunk.type === 'usage'` 的 `inputTokens/outputTokens/cacheReadTokens/cacheWriteTokens/reasoningTokens`。DSH 适配器已把 `prompt_tokens` 拆成未命中缓存的 `inputTokens` 与 `cacheReadTokens`/`cacheWriteTokens`（三者相加才是总输入），报表「输入 tokens」显示三者之和，日志行里 `in=` 是未命中部分、`cache=` 是命中部分。
- 工具：`tools/execute` 瀑布钩子，按 `exec.name` 记录耗时与 `result.isError`。耗时取各顶层工具区间的并集（墙钟时间）；嵌套在另一个工具内部执行的工具调用（如 `cua_run_code` 内部调用的 `cua`）单列为「嵌套调用」子行，不计入次数与合计，避免重复计时。
- CUA 原生操作：`cua/operation-submit` 事件的 `finished` Promise 计时，按 `method` 记录；发生在工具执行内部，不重复计入合计。
- 等待/其他与占比：`等待/其他 = 观测窗口 − (LLM 主调用 ∪ 顶层工具)` 的区间并集，下限 0；各阶段占比按窗口时长计算并封顶 100%。
- 辅助模型调用（`options.purpose` 非空，如标题生成、压缩）单列 `aux`，不计入合计。
- 关闭窗口时仍在途的调用（已开始未结束）不丢弃：结束后补记进刚关闭的窗口并标注 `[关闭后补记]`；若在补记完成前又点了「打开观测」，旧窗口的迟到记录按窗口号丢弃。
- 成本：默认 DeepSeek 官方标价（flash：hit $0.003 / miss $0.15 / output $0.60 每 1M；v4-pro：$0.022 / $0.66 / $1.98；工作日 UTC 01–04、06–10 峰时 ×2）；成本 = (未命中 inputTokens + cacheWriteTokens) × miss + cacheReadTokens × hit + outputTokens × output。可用 profile 中 `xyskydive` 行的 `config.price`（`inputPerM`、`cacheReadPerM`、`outputPerM`）覆盖（自定义单价不套峰时 ×2）。

## 安装（本地目录）

```powershell
$dsh = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd"
& $dsh plugin --profile desktop add "<本目录的绝对路径，例如 D:\code\xyskydive>"
```

安装后重启桌面端。

## 卸载

```powershell
& $dsh plugin --profile desktop remove xyskydive
```

## 备注

- 未声明 `engines.dsh` 与 peer 依赖，避免版本区间校验。
- `client.js` 是手写模块加载格式，不需要构建步骤。
- 日志里不会出现密钥值；`baseURL` 只显示 `协议://主机/路径`。
