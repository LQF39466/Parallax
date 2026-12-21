[项目首页](../README.md) · [English](guide.en.md) · [Agent Skill](../skills/parallax/SKILL.md) · [示例](../examples/)

# Parallax 使用指南

[安装](#安装) · [单模型标注](#从单条标注到完整结果) · [多模型评测](#多模型评测) · [预算](#价格与预算) · [参数](#输入与模型) · [原生 Batch](#google-ai-studio-和原生-batch) · [排障](#监控与恢复) · [存储](#通知与存储) · [HTTP](#http-与开发)

在研究项目中准备样本、提示词和评分规则。通过 Python 或 HTTP 提交任务，在[本地控制台](http://127.0.0.1:3210)核对结果、管理费用、处理异常。最后按样本 ID 合并导出文件。

一个 Job 对应一个平台和模型，最多 10 万条请求、1,000 个配置批次，可混用实时请求和原生 Batch。进度保存在本地 SQLite。服务重启后继续未完成的任务，暂停状态保留。

## 安装

在仓库根目录使用 **Node.js 24+** 启动服务。

```sh
npm ci
npm start
```

服务只监听 `127.0.0.1`，默认端口 `3210`。云端模型会收到请求内容。密钥仅放在服务端，勿将控制台暴露到公网。

### Agent 与密钥

1. 在[快速设置](http://127.0.0.1:3210/#setup)或[设置 → Agent 接入](http://127.0.0.1:3210/#settings/agents)点「预览」。「阅读」显示排版后的文档，「源码」显示完整的 `SKILL.md`。
2. 为 Codex、Claude Code 或 Antigravity 安装 `parallax`，再打开新会话。若预览后文件有变动，需重新核对。安装时保留个人修改和旧版 `llm-jobs` 目录。仅用 Python 可跳过前两步。
3. 在[平台与密钥](http://127.0.0.1:3210/#settings/providers)选择平台或添加自定义地址，填写 API Key。保存后只显示掩码。密钥优先存入系统密钥库，不可用时仅保留到服务退出。也可沿用 `.env`，详见[平台说明](../PROVIDERS.md)。

控制台安装的 Skill 会绑定当前实例。更改 `PORT` 后，同一数据库路径对应的 `~/.parallax/<实例 ID>.port` 会在启动时更新，文件只含端口号。Agent 可用安装时的地址作为备选，并核对实例 ID。切换实例时，从目标控制台更新 Skill。

### Python 客户端

在研究项目的 **Python 3.9+** 环境中安装，路径换成仓库实际位置。

```sh
python -m pip install -e /path/to/LLM-Req
```

也可直接复制 [llm_jobs.py](../llm_jobs.py)，仅依赖标准库。包名 `llm-jobs`、导入名 `llm_jobs` 和旧脚本入口 [examples/python_client.py](../examples/python_client.py) 保持兼容。

## 从单条标注到完整结果

### 1. 提交数据

以下两种方式任选一种。先核对 DeepSeek 模型和密钥。**每个示例会发送一条可能计费的实时请求**，其余请求等待确认。

在仓库根目录另开终端运行[示例脚本](../examples/submit_job.py)，将任务 ID 保存到 `JOB_ID`，详情链接显示在终端。

```sh
JOB_ID=$(python3 examples/submit_job.py)
```

在自己的项目里可直接传入生成器。

```python
from llm_jobs import LLMJobs

client = LLMJobs()
reviews = [("r-01", "包装完整，次日送达。"), ("r-02", "第二天就无法开机。")]
job_id = client.prepare(
    run_policy={"online": "review", "batch": "manual"},
    name="商品评价 · 情感标注",
    submission_key="review-sentiment-v1",
    config={"provider": "deepseek", "model": "deepseek-flash",
            "thinking": "off", "maxOutputTokens": 32},
    queries=(
        {"id": key, "prompt": f"判断评价的情感。仅输出正面、负面或中性。\n{text}",
         "metadata": {"split": "dev"}}
        for key, text in reviews
    ),
)
print(job_id, client.url(job_id))
```

| 运行范围 | Python | 提交后的行为 |
| --- | --- | --- |
| 仅导入 | `client.submit(..., start_paused=True)` | 保存任务，不调用模型 |
| 按偏好运行 | `client.prepare(..., submission_key=key)` | 默认运行第一条实时请求，纯原生 Batch 等待确认。已开启自动运行时可执行全量 |
| 全量运行 | `client.submit(...)` | 立即开始预检和执行 |
| 继续已有任务 | `client.continue_job(job_id)` | 执行剩余请求，复用成功结果 |

[运行与通知](http://127.0.0.1:3210/#settings/run)只影响新提交的 `prepare` 和 `prepare_task`。**自动运行可能触发全量计费。** 示例显式传入 `run_policy`，覆盖本次偏好。

| 字段 | 默认值 | 其他选项 |
| --- | --- | --- |
| `online` | `review` 单条后确认 | `auto` 单条成功且未被过滤后自动继续，`paused` 全部手动 |
| `batch` | `manual` 提交前确认 | `auto` 自动提交原生分片 |

混合 Job 需两项均为 `auto` 才会自动继续。HTTP 使用 `"prepare": true` 读取偏好，传 `runPolicy` 时须同时指定两项。`submit`、`startPaused`、`runOne` 保留原行为。

`prepare` 和 `prepare_task` 需要稳定的 `submission_key`（HTTP 为 `submissionKey`）。建议组合数据集、提示词和配置版本。提交超时先在控制台搜索原键。重复键会返回 HTTP 400 和原 Job 或 Task ID，Python 抛出 `RuntimeError`。核对原任务再继续，避免重复计费。

### 2. 核对并全量运行

打开任务链接，检查「单条结果」中的输入、输出和标签格式。在「配置与批次」核对模型、参数和请求数，在「价格与预算」确认费用。需要更多样本时选「单条运行」，确认后选「全量运行」。

Agent 可用 `status = client.wait(job_id)` 等待单条结果。若 `status["single"]` 有值，用 `client.item(status["single"]["item"])` 读取输入、输出和错误。

全量运行会为每组尚未通过预检的不同实时配置各发送一条真实请求，成功结果直接复用。原生 Batch 只做本地预检，随后整片提交。

「运行趋势」按尝试结束时间汇总请求次数、Token 和平均耗时。时段均值包含成功和失败的尝试，重试单独计数。「请求分布」按样本当前状态计数，可点击图例筛选明细。暂停后若所有样本已成功或跳过，选「完成任务」收尾。

### 3. 导出并校验

待任务状态为 `completed`，在控制台选择「导出」，或在运行示例的终端执行以下命令。

```sh
python3 examples/submit_job.py "${JOB_ID:?}" > labels.jsonl
```

| JSONL 导出 | Python | 内容 |
| --- | --- | --- |
| 分析结果 | `client.results(job_id, compact=True)` | 每条输入一行，含 `query_id`、`batch`、`metadata`、状态、`text`、`decision` 和用量 |
| 完整记录 | `client.results(job_id)` | 原始输入、配置、结果、错误和尝试历史。生成文本在 `result.partial` |

`client.wait(job_id)` 会等单条运行结束，也会在暂停、需要处理或完成时返回。运行中的导出按页读取，可能包含不同时间点的状态。

```python
status = client.wait(job_id)
if status["state"] != "completed":
    raise SystemExit(client.url(job_id))

for row in client.results(job_id, compact=True):
    if row["state"] != "succeeded" or row["contentFiltered"] or (row["text"] is None and row["decision"] is None):
        continue
    label = (row["text"] or "").strip()
    if label in {"正面", "负面", "中性"}:
        print(row["query_id"], label)
```

进度包含已跳过的请求。内容过滤记为 `succeeded`，分析结果中的 `text` 和 `decision` 会置空。计算指标前请核对 ID 覆盖率，单独统计跳过、过滤、缺失和格式错误。

## 多模型评测

一次实验用一个有名称的 **Task**。每个「平台 + 模型」组合对应一个 **Job**，可包含多组配置。各 Job 独立核算费用、控制预算和导出结果。单模型仍可直接用 `prepare`。

以下示例将相同样本分发给两个模型。**每个模型运行 1 条，共 2 条可能计费的请求。**

```python
from llm_jobs import LLMJobs

client = LLMJobs()
task = client.prepare_task(
    name="Sentiment · dev",
    submission_key="sentiment-dev-v1",
    budget={"currency": "USD", "limit": 5},
    run_policy={"online": "review", "batch": "manual"},
    batches=[
        {"id": "a", "config": {"provider": "deepseek", "model": "deepseek-flash"}},
        {"id": "b", "config": {"provider": "openai", "model": "gpt-5-mini"}},
    ],
    queries=[
        {"id": "01", "prompt": "Positive or negative? Fast delivery."},
        {"id": "02", "prompt": "Positive or negative? Arrived damaged."},
    ],
    shared=True,
)
print(client.task_url(task["id"]))
for job in task["jobs"]:
    print(job["provider"], job["model"], client.url(job["id"]))
```

所有 Job 导入并校验通过后才开始派发。在 Task 页并排核对首条输出和费用，勾选要继续的模型，确认剩余条数。「全部暂停」只影响当前 Task。

- `shared=True` 适合每个模型一个批次、输入相同的评测。一个模型有多组配置时，省略 `shared`，每条请求指定 `batch`。HTTP 用 `POST /api/tasks`，JSON 在各批次内嵌 `queries`，JSONL 每条请求指定 `batch`。
- `budget` 设置整组共享上限，示例为 5 美元。`budgets={"a": budget_a, "b": budget_b}` 可另设同币种的模型上限和单价，键为各模型首个批次 ID。缺少单价时，在「共享预算」选择模型补充，或由 Agent 提交。
- 模型上限只约束对应 Job。共享额度不足或已发生的费用无法核算时，整个 Task 暂停新增派发。**在途请求和已提交分片仍可能产生费用。** 删除子任务不会返还已消费的额度。
- 用 `client.task(task["id"])["budget"]` 查共享账单。调用 `client.set_task_budget(task["id"], {"currency": "USD", "limit": 10})` 或 `POST /api/tasks/:id/budget` 调整上限。Python 传 `{"limit": None}` 移除共享上限。已暂停的模型仍需确认运行。

各模型独立执行，结果条数和顺序可能不同。读取 `client.task(task["id"])` 确认状态，再按 Job 保存完整记录。由 Agent 在研究项目内按 `query_id` 合并，检查重复、漏答和各模型的覆盖率。

## 模型与价格

服务启动时获取模型列表和可用价格。在[设置 → 模型与价格](http://127.0.0.1:3210/#settings/models)可手动刷新、搜索和复制模型 ID。独立 Job 只有在全部请求可编辑且全部选中时才能换模型。Task 内模型固定。目录接口见[平台说明](../PROVIDERS.md)。

```python
providers = client.providers()  # 本地配置与查询能力
models = client.models("openai")  # 平台目录
reference = client.models("openai", source="reference")  # 可选，公开参考价
```

新任务自动保存与平台、模型 ID、协议、执行方式和币种匹配的接口单价。刷新目录不会修改旧任务。点击「Token 用量」或费用查看单价来源和缓存明细。`models.dev` 属于第三方参考，只有用户核对并保存后才可用作手填价。

## 价格与预算

可在控制台设置，也可把 `budget` 传给 `prepare()` 或 `submit()`。以下单价仅用于说明格式，实际使用前请按平台、模型和执行方式核对每百万 Token 的价格。

```python
budget = {
    "currency": "USD", "limit": 10,
    "prices": [{"provider": "deepseek", "model": "deepseek-flash",
                "execution": "online", "input": 1, "output": 2, "cacheRead": 0.2}],
}
client.set_budget(job_id, budget)
```

- `inputTokens` 包含缓存命中和写入。`cacheReadTokens`、`cacheWriteTokens` 未返回时为 `null`，明确为零时保留 `0`。普通输入先扣除已知的缓存读写，再按四项用量分别计价。可选的 `cacheRead`、`cacheWrite` 单价留空时沿用输入价。不同有效期的写入合并统计。
- 同币种的费用回执优先。缺少回执时，按平台接口单价和用量估算。只允许补填缺失的单价，不自动换汇。更新预算时，省略 `prices` 保留原价，指定 `prices` 替换手填价并重算估价。省略 `limit` 保留原上限，显式传 `null` 移除。
- `budget.spent` 为平台费用与本地估价之和。`projected` 按同平台、模型和执行方式的历史均价估算总额。样本不足或费用未知时不显示预测。

### 何时暂停

设置预算后，每次派发都核对已核算费用、在途预估和下一条或整片的预计费用。余额不足时先等在途结算，复核仍会超支则暂停。可提高上限，或只放行预警中的这一条或一片。单次授权不改上限。达到上限或已发生费用无法核算时，须先调整预算或补齐计费信息。未设上限时，费用未知仅提示。

没有历史均价时，按文本字节数粗估输入，计入已指定的输出上限。实时请求最多先派一条获取回执。原生 Batch 首片无法估价时需确认，建议设置 `maxOutputTokens`。**实际账单可能超过上限**，输出长度、缓存命中和在途结算都会影响费用。

## 输入与模型

- 单配置传 `config`。每条请求使用 `prompt` 或 `messages`，可附带 `metadata`。多轮对话和图片输入使用 `messages`，图片支持 HTTPS 或 Base64 数据地址。
- 同模型多配置传 `batches=[{"id": "a", "config": ...}, ...]`，每条请求标明 `batch`。同一 Job 内的 `id` 必须唯一，建议用配置名和样本 ID 组合，在 `metadata` 保留原始 ID。可混合实时和原生 Batch 配置。
- 大文件用生成器或 `client.submit_file("job.jsonl")`。文件按原样提交，运行模式由首行决定。[JSON](../examples/job.json)、[JSONL](../examples/job.jsonl) 和 [OpenAI](../examples/openai-job.json) 示例默认全量运行。
- 多轮评分可预留 `"deferred": true` 的空批次，其他批次至少有一条请求。取得有效回答后按 ID 配对，填入 `assistant` 消息，再通过 `POST /api/jobs/:id/append` 追加。请求体包含 `batch` 和 `queries`，每行须含同名 `batch` 和稳定 `id`。已完成的任务默认转为暂停，传 `"activate": true` 可继续运行。运行中的任务会直接调度新增请求。

内置平台及密钥见 [.env.example](../.env.example)。本地兼容服务可设 `LLM_LOCAL_BASE_URL=http://127.0.0.1:8000/v1`，按需配置 `LLM_LOCAL_API_KEY`，使用 `"provider": "local"`。

| 参数 | 用法 |
| --- | --- |
| `thinking` | 省略使用平台默认值。按模型支持情况选择 `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max` |
| `maxOutputTokens`、`temperature`、`topP` | 控制输出长度与采样。非流式接口可设 `"stream": false` |
| `protocol`、`logprobs` | OpenAI 默认 Responses，可指定 `chat`。两种协议都可按模型能力开启 `logprobs`，`topLogprobs` 为 0–20，百炼最多 5 |
| `questions` | 仅用于 OpenCode System One，支持 `jev-1.13` 和 `gemini-decision-1`。使用文本 `prompt` 和 [choice 配置](../examples/ticket_urgency.py) |
| `timeout` | 实时请求的 `connectMs`、`idleMs`、`totalMs` 默认分别为 60 秒、5 分钟、30 分钟 |
| `extraBody`、`providerOptions` | 透传平台参数，避免与统一参数重复。完整校验规则见 [policy.js](../src/policy.js) |

## Google AI Studio 和原生 Batch

在 `config` 设置 `"execution": "batch"`。省略时默认实时请求。原生 Batch 不支持 `stream: true`，不会自动切回实时请求。可先导入[暂停的多轮评分示例](../examples/studio-batch.json)，确认模型、项目和价格后全量运行。

| 平台 | 接入方式 |
| --- | --- |
| `google_ai_studio`、`google` | [Gemini Batch](https://ai.google.dev/gemini-api/docs/batch-api) 使用内联请求，模型 ID 省略 `models/` |
| `openai` | [Files + Batches](https://developers.openai.com/api/docs/guides/batch)，支持 Responses 和 Chat |
| `anthropic` | [Message Batches](https://platform.claude.com/docs/en/build-with-claude/batch-processing)，建议设置输出上限 |
| `opencode` | [Console Batch](https://opencode.ai/docs/console/api/batches/)，支持 Messages、Responses、Chat。Gemini 默认 Chat，System One 仅支持实时请求 |
| `bailian` | [百炼批量推理](https://help.aliyun.com/zh/model-studio/batch-inference)，使用兼容 Chat 接口 |
| `mimo` | [小米批量推理](https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/text-generation/batch-api)，配置包含区域和 `/v1` 的 `MIMO_BATCH_BASE_URL` |
| `deepseek`、自定义平台 | 默认关闭。只有目标服务兼容 Files + Batches 且可信时，才设置 `DEEPSEEK_BATCH_BASE_URL` 或 `LLM_<NAME>_BATCH_BASE_URL`，并使用对应服务的密钥 |

AI Studio 依次读取 `GOOGLE_AI_STUDIO_API_KEY`、`GEMINI_API_KEY`、`GOOGLE_API_KEY`。平台 `google` 优先使用 `GOOGLE_API_KEY`，其次为 `GEMINI_API_KEY`。请核对实际扣费项目。

- `batchSize` 在 Google 平台默认为 250，其他平台为 1,000。通常每片最多 5,000 条、约 12 MB。显式设置超过 5,000 时，OpenCode 最多 50,000 条、约 64 MiB，MiMo 最多 100,000 条、128 MB。每个平台同时最多 8 个未结束分片。长输出建议减小分片。
- 每次 HTTP 调用默认超时 5 分钟。每分钟查询一次远端状态，查询失败后 5 分钟再试。暂停后继续回收已提交分片，缺失或失败的结果留待处理。
- 在「配置与批次」查看远端分片，或读取 `status["nativeBatches"]`。用本地分片 ID 调用 `client.native_batch(job_id, batch_id, action)`。`poll` 立即查询，`cancel` 请求取消该片并暂停任务。
- `uncertain` 表示提交结果未知。先核对平台记录，再以 `action="attach", remote_id="..."` 关联。确认无需回收时才使用 `abandon`，后续重试可能重复计费。

## 监控与恢复

从看板「待办」直接核对结果、调整预算或处理异常。`⌘ K` 或 `Ctrl K` 打开「查找任务」，支持名称、模型、平台和 ID 组合查询，每页 20 项，可直接暂停或导出。侧栏显示近期进度，设置入口在主题切换旁。

| 看哪里 | 统计口径 |
| --- | --- |
| 实时并发 | 近 60 秒的实时请求，不含原生 Batch |
| 模型排行和费用 | 所选任务的全部历史。近期范围含近 3 天活跃、运行中及异常任务，同一 Task 的所有模型一起计入。点击模型查看缓存和费用明细 |
| 全量预测 / 当前授权 | 前者包含暂停和待确认请求，后者只预测已授权队列与在途请求。两者都保留已核算费用，按币种分开，不含待处理样本未来的重试 |
| 运行趋势 | 时间范围只影响此图。即使重试成功，历史失败仍会保留 |

### 处理异常

| 情况 | 处理方式 |
| --- | --- |
| 限流或连接未建立 | 全量运行时自动重试。429 遵循 `Retry-After`，默认 60 秒。连接失败等待 5 分钟。两类均不计入 3 次尝试上限，累计 20 次后转为待处理 |
| 临时服务错误 | 指数退避，含预检最多尝试 3 次。连续 3 次临时故障时通道冷却至少 60 秒 |
| 请求发出后中断 | 等待至少 5 分钟，最多自动补发 1 次，可能重复计费 |
| 鉴权、余额或参数错误 | 通过「配置密钥」更新凭据、充值或修改参数。预检失败时可只重试原样本。更改环境中的地址和并发需重启 |
| 截断或无效输出 | 核对样本。输出截断时在异常窗口调整上限，确认后重试。也可跳过并保留记录 |
| 原生 Batch 部分失败 | 在「处理异常」、请求列表或单条详情选择「实时 API 重试」。核对条数和两种单价后确认。原 Batch 费用保留，重试单独计费，仍受模型和共享预算约束 |

实时重试只处理所选范围内待处理的 Batch 请求。若任务已暂停，确认后只运行这些请求。远端提交状态未知时，先核对分片，避免重复计费。

结束任务时，右键点击任务或模型，选择「标记为完成」。详情页的「更多操作」也可进入。运行中的任务需先暂停，等待在途请求和远端 Batch 结束。确认后，剩余请求标为跳过，已有结果、错误和账单保留。对 Task 操作会覆盖其中所有未完成的 Job。

### 并发与恢复

实时请求按平台共享并发，OpenCode 按模型独立调节。默认从 4 并发开始，持续满载时倍增，限流后回退并逐步恢复。通常无需手动设置。

| 环境变量 | 默认值 | 作用 |
| --- | --- | --- |
| `GLOBAL_CONCURRENCY` | `128` | 全局上限 |
| `PROBE_MAX_CONCURRENCY` | `64` | 单个通道上限 |
| `PROBE_INTERVAL_MS` | `10` | 探测期间最小派发间隔，单位毫秒 |
| `PROVIDER_CONCURRENCY_OVERRIDES` | `{}` | 按通道覆盖初始值，仍自动调节 |

`client.continue_job(job_id)` 保留自动并发和重试等待。旧入口 `client.resume(job_id)` 对应「解除等待」，会清除相关共享通道的冷却，仅在确认平台恢复后使用。

「暂停」只阻止新请求。删除任务前先暂停并等待在途请求结束。备份前按 `Ctrl+C` 停服，再复制包含完整输入输出的 `data/` 目录。数据库默认为 `data/jobs.sqlite`，每个实例须使用独立的 `DB_PATH` 和 `PORT`。存储故障会停止调度，修复后重启。

## 通知与存储

页面打开时，预检待确认、异常和预算暂停会触发站内提醒。在「设置 → 运行与通知」可开启后台通知和任务完成提醒。手动标记完成时，只有操作页面显示一次提示。系统通知只显示状态。浏览器需支持[通知接口](https://developer.mozilla.org/en-US/docs/Web/API/Notifications_API/Using_the_Notifications_API)。关闭页面后服务继续执行，页面通知停止。

[存储管理](http://127.0.0.1:3210/#settings/storage)显示数据库、日志和可复用空间，可按任务估算大小排序。默认保留完整记录。「导出后清理」只影响新建的 Job。完成后，首次通过网页或 API 读取分析结果或完整记录即开始计时，默认 7 天，可设 1–365 天。传输开始后中断也会计时，重复导出不会延期。状态轮询、预览不计。请核对保存的文件，必要时选择「取消清理」。到期后服务会在空闲时清除明细，仅留摘要。

手动清除已完成任务的明细会立即移除输入、输出、错误、尝试和操作记录，保留任务名、提交键、模型、统计、费用和趋势，之后无法重新导出。删除任务也会移除摘要。清理释放的页可供 SQLite 复用，服务空闲时可压缩数据库归还磁盘空间。清理不会擦除备份或已导出的文件。

## HTTP 与开发

以下命令仅导入，不调用模型。

```sh
curl --fail-with-body http://127.0.0.1:3210/api/jobs \
  -H 'Content-Type: application/json' \
  -d '{"submissionKey":"backoff-v1","startPaused":true,"config":{"provider":"deepseek","model":"deepseek-flash"},"queries":["解释指数退避。"]}'
```

JSON 上限为 16 MiB。大文件用 `application/x-ndjson`，首行为任务头，后续每行一条请求。默认 512 MiB，可用 `LLM_MAX_JSONL_BYTES` 调至最多 8 GiB，每行最多 200 万字符。单个 Job 的任务头可加 `"runOne": true` 运行单条。

| 操作 | HTTP |
| --- | --- |
| 健康状态、事件订阅 | `GET /api/status`。SSE 使用 `/api/stream` 和 `/api/jobs/:id/events` |
| 详情与账单 | `GET /api/jobs/:id`、`GET /api/tasks/:id`、`GET /api/tasks/:id/budget` |
| 指定单条 | `POST /api/jobs/:id/run-one` 传 `{"itemId": 123}`，使用 `GET /api/jobs/:id/items?state=queued` 返回的数字 `id` |
| 运行与预算 | 在 `/api/jobs/:id` 后加 `/pause`、`/continue`、`/resume` 或 `/budget`，使用 `POST` |
| 趋势 | `GET /api/jobs/:id/trend` 返回毫秒间隔 `step` 和最多 36 组 `bins`。看板用 `GET /api/overview/trend?range=24h`，可选 `auto`、`1h`、`24h`、`7d` |
| 完成任务 | `POST /api/jobs/:id/complete` 仅适用于已暂停且每条均成功或跳过的 Job |
| 实时重试 | `POST /api/jobs/:id/retry-online`，传 `{"ids":[123]}` 或 `{"state":"held"}`（可加 `batch`）。核对范围及价格后，在原请求中加入返回的 `confirmation` 再提交 |
| 标记为完成 | `POST /api/jobs/:id/mark-complete` 或 `POST /api/tasks/:id/mark-complete`，传 `{}` 预览。核对将跳过的条数后，传 `{"confirmation":"…"}` 确认 |
| 导出 | `GET /api/jobs/:id/export` 下载完整记录，加 `?format=compact` 下载分析结果 |

更多接口见 [Agent Skill](../skills/parallax/SKILL.md)、[任务路由](../src/http/routes.js)和[监控接口](../src/http/monitor.js)。
