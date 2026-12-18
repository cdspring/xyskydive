# xyskydive

测试xy

## 这个插件做什么

xyskydive 是一个带客户端界面的 DeepSeek Harness 插件。对话输入框下方的 dock 区域会显示一个「xyskydive 能力探测」面板，包含 **启动探测** 与 **停止探测** 两个按钮以及结果日志区。

点击「启动探测」后，宿主插件向当前 profile 配置的模型路由发送一组低成本探测请求，并将每一步结果实时显示在面板日志里；点击「停止探测」会中止正在进行的探测并反馈状态；按钮可反复点击，重新启动会中止上一轮。

## Phase 1 探测项（共 8 步）

1. 基础连通性（非流式 chat/completions）
2. 流式输出 + `stream_options.include_usage`
3. `thinking: { type: "disabled" }` 是否被接受
4. `thinking: { type: "enabled" }` + `reasoning_effort: "low"`
5. 单独传顶层 `reasoning_effort: "low"`
6. 图像输入（1×1 PNG data URL）
7. 上下文缓存（同一长前缀连发两次，看 `cached_tokens` / `prompt_cache_hit_tokens`）
8. `logprobs` + `top_logprobs`

## Phase 2 运行观测

面板第二行是「运行观测」，含 **打开观测** / **关闭观测** 两个按钮、观测日志区与「分阶段耗时与成本表」。能力探测与运行观测两个日志区都支持上下滚动查看历史输出，右下角可拖动调整高度；只有日志停在底部时才自动滚动到最新一行，向上翻看时保持当前位置。

- 打开观测后，宿主通过 `llm/stream`（环绕每次流式模型调用）、`tools/execute`（环绕每次工具派发）、`cua/operation-submit`（CUA 原生操作）三个钩子记录事件；关闭时汇总成表。
- 阶段口径：**LLM 推理**（次数、墙钟耗时、首 token 耗时、输入/输出 tokens、估算成本；输入 tokens = 未命中缓存的 `inputTokens` + `cacheReadTokens` + `cacheWriteTokens`，表下脚注给出明细）、**工具执行**（按顶层工具名拆分次数/耗时/失败数；耗时取各顶层工具区间并集，嵌套在工具内部的调用如 `cua_run_code` 里的 `cua` 单列为「嵌套调用」子行且不计入次数与合计）、**CUA 原生操作**（次数/耗时，发生在工具执行内部，不重复计入合计）、**等待/其他**（观测窗口减去 LLM 主调用与顶层工具耗时的区间并集，下限 0）。辅助模型调用（如标题生成、压缩）单独一行列出，不计入合计。各阶段占比按窗口时长计算并封顶 100%。
- 成本估算：默认按 DeepSeek 官方标价（每 1M tokens：`deepseek-flash` cache hit $0.003 / cache miss $0.15 / output $0.60，`deepseek-v4-pro` $0.022 / $0.66 / $1.98；工作日 UTC 01–04、06–10 峰时 ×2）。可在 profile 的 `cordis.patch.yml` 给 `xyskydive` 行加 `config.price`（`inputPerM` / `cacheReadPerM` / `outputPerM`，美元/1M）覆盖为自定义单价。实际计费以路由账单为准。

## 验证

- 打开 DeepSeek Harness 的对话界面，输入框下方出现面板与 `测试xy`。
- 插件管理 → 已安装 列表中出现 **xyskydive**。
- 宿主侧加载标记：`%TEMP%\xyskydive-host.log`。
- 探测接口：`POST /xyskydive/probe/start`、`POST /xyskydive/probe/stop`、`GET /xyskydive/probe/state`（仅同源页面携带 `x-xyskydive-client: 1` 请求头可访问）。
