[Project home](../README.en.md) · [中文](guide.md) · [Agent Skill](../skills/parallax/SKILL.md) · [Examples](../examples/)

# Parallax user guide

[Install](#install) · [Annotation](#from-one-sample-to-a-full-dataset) · [Compare models](#comparing-models) · [Budgets](#prices-and-budgets) · [Parameters](#data-and-model-settings) · [Native Batch](#google-ai-studio-and-native-batch) · [Recovery](#monitoring-and-recovery) · [Storage](#notifications-and-storage) · [HTTP](#http-and-development)

Prepare samples, prompts and scoring rules in your research project. Submit via Python or HTTP. Use the [local console](http://127.0.0.1:3210) to review results, check costs and handle failures. Join exported data by sample ID.

Each job uses one provider and model, with up to 100,000 requests across 1,000 configurations. A job can mix online requests and native Batch. SQLite stores progress locally. Restarting the service resumes unfinished work and preserves pauses.

## Install

Start the service from the repository root with **Node.js 24+**.

```sh
npm ci
npm start
```

The service listens on `127.0.0.1`, port `3210` by default. When you use a hosted model, Parallax sends your inputs to the selected provider. Keep keys on the server and the console off the public internet.

### Agents and credentials

1. Select **预览** in [Quick setup](http://127.0.0.1:3210/#setup) or [Agent settings](http://127.0.0.1:3210/#settings/agents). Read the formatted document (**阅读**) or inspect the complete `SKILL.md` source (**源码**).
2. Install `parallax` for Codex, Claude Code or Antigravity, then open a new agent session. The installer preserves local edits and the previous `llm-jobs` directory. Skip the first two steps if you use Python directly.
3. In [Provider settings](http://127.0.0.1:3210/#settings/providers), choose a provider or add an endpoint and enter the API key. Saved keys are masked. The service uses the system vault where available and otherwise keeps keys in memory until it exits. Existing `.env` entries still work. See [provider notes](../PROVIDERS.md).

The console binds the skill to the current instance. When `PORT` changes, restarting with the same database path updates `~/.parallax/<instance ID>.port`. It contains only the port number. The agent can fall back to the original address and checks the instance ID. To switch instances, update the skill from the target console.

### Python client

In your research project's **Python 3.9+** environment, use the path to this checkout.

```sh
python -m pip install -e /path/to/LLM-Req
```

Alternatively, copy [llm_jobs.py](../llm_jobs.py) into your project. It uses only the standard library. The package name `llm-jobs`, import name `llm_jobs` and [legacy client](../examples/python_client.py) remain compatible.

## From one sample to a full dataset

### 1. Submit once

Choose the [example script](../examples/submit_job.py) or the snippet below. Check your DeepSeek model and key first. **Each example sends one potentially billable online request** and holds the rest for review.

Run the script in a second terminal at the repository root. It prints the job link and saves the ID in `JOB_ID`.

```sh
JOB_ID=$(python3 examples/submit_job.py)
```

In your own project, pass an iterable of requests directly.

```python
from llm_jobs import LLMJobs

client = LLMJobs()
reviews = [("r-01", "Delivered the next day."), ("r-02", "Stopped working after a day.")]
job_id = client.prepare(
    run_policy={"online": "review", "batch": "manual"},
    name="Product review sentiment",
    submission_key="sentiment-en-dev-v1",
    config={"provider": "deepseek", "model": "deepseek-flash",
            "thinking": "off", "maxOutputTokens": 32},
    queries=(
        {"id": key, "prompt": f"Reply only positive, negative or neutral.\n{text}",
         "metadata": {"split": "dev"}}
        for key, text in reviews
    ),
)
print(job_id, client.url(job_id))
```

| Scope | Python | What happens |
| --- | --- | --- |
| Import only | `client.submit(..., start_paused=True)` | Stores data without model calls |
| Saved preferences | `client.prepare(..., submission_key=key)` | Defaults to one online sample or a paused native Batch. Automatic settings can authorize a full run |
| Full run | `client.submit(...)` | Starts preflight and execution immediately |
| Continue a job | `client.continue_job(job_id)` | Runs remaining requests and reuses successes |

[Run settings](http://127.0.0.1:3210/#settings/run) apply to new `prepare` and `prepare_task` submissions. **Automatic settings can authorize a full run.** The example sets `run_policy` for this submission only.

| Field | Default | Other modes |
| --- | --- | --- |
| `online` | `review` runs one sample, then waits | `auto` continues after an unfiltered success. `paused` imports only |
| `batch` | `manual` waits for confirmation | `auto` submits native shards automatically |

Mixed jobs require both settings on `auto` to continue automatically. HTTP callers use `"prepare": true` and can set both fields in `runPolicy`. Existing `submit`, `startPaused` and `runOne` behavior is unchanged.

`prepare` and `prepare_task` require a stable `submission_key` (HTTP `submissionKey`). Combine the dataset, prompt and configuration versions. If the upload times out, search for the key in the console. A duplicate returns HTTP 400 with the original job or task ID and raises `RuntimeError` in Python. Check the original before resubmitting to avoid duplicate charges.

### 2. Review and run

An agent can wait with `status = client.wait(job_id)`. When `status["single"]` is present, `client.item(status["single"]["item"])` returns the decoded input, result and error.

Open the job link. Check the text and label format in **单条结果**. Verify the model and row count under **配置与批次**, and check costs under **价格与预算**. Select **单条运行** for another sample or **全量运行** to process the rest.

A full run sends one billable preflight request per unchecked online configuration and reuses successful results. Native Batch validates locally before submitting whole shards.

The trend chart groups attempts by end time. Each interval's mean duration includes successes and failures. Retries count as separate attempts. The distribution chart counts rows by current state. Select a legend entry to filter requests. If every row has succeeded or been skipped while paused, select **完成任务** to finish.

### 3. Export and validate

Wait for `completed`. Open **导出** in the console or export from the terminal that ran the example script.

```sh
python3 examples/submit_job.py "${JOB_ID:?}" > labels.jsonl
```

| JSONL export | Python | Fields |
| --- | --- | --- |
| Analysis (分析结果) | `client.results(job_id, compact=True)` | One record per input with `query_id`, `batch`, `metadata`, state, flags, `text`, `decision` and usage |
| Full (完整记录) | `client.results(job_id)` | Input, config, result, error and attempt history. Generated text is in `result.partial` |

`client.wait(job_id)` waits through a single run and returns on pause, review, intervention or completion. An export taken during execution can mix rows from different points in time.

```python
status = client.wait(job_id)
if status["state"] != "completed":
    raise SystemExit(client.url(job_id))

for row in client.results(job_id, compact=True):
    if row["state"] != "succeeded" or row["contentFiltered"] or (row["text"] is None and row["decision"] is None):
        continue
    label = (row["text"] or "").strip()
    if label in {"positive", "negative", "neutral"}:
        print(row["query_id"], label)
```

Progress includes skipped rows. Filtered responses count as `succeeded`, with null `text` and `decision` in the analysis export. Check ID coverage and report skipped, filtered, missing and invalid labels separately.

## Comparing models

A named **Task** groups an experiment. Each provider and model pair has one **Job**, with its own configurations, budget and exports. Keep using `prepare` for a standalone job.

This example fans out the same inputs to two models. **It schedules one potentially billable request per model, two in total.**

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

Dispatch starts once all jobs pass import validation. Review each model’s sample and cost on the task page, select the models to continue and confirm the remaining count. **全部暂停** pauses this task only.

- Use `shared=True` for identical inputs and one batch per model. For multiple configurations omit `shared` and specify each row’s `batch`. `POST /api/tasks` accepts JSON with `queries` nested in each batch or JSONL with a `batch` on each query.
- `budget` sets one ceiling for the task, USD 5 here. Supply same-currency `budgets={"a": budget_a, "b": budget_b}` for per-model caps and rates. Use each model’s first batch ID as its key. Fill missing prices under **共享预算** or ask the agent to supply them.
- A model cap stops that job only. Insufficient shared funds or unknown charges pause new dispatches across the task. **In-flight requests and submitted shards may still incur charges.** Deleting a job retains its charges in the shared ledger.
- Read `client.task(task["id"])["budget"]`. Set the cap with `client.set_task_budget(task["id"], {"currency": "USD", "limit": 10})` or `POST /api/tasks/:id/budget`. In Python, pass `{"limit": None}` to remove it. Paused models still require confirmation.

Jobs run independently, so order and row counts can differ. Check `client.task(task["id"])` and keep a separate full export for each job. Have the agent join them by `query_id` in the research project. Check duplicates, missing answers and coverage per model.

## Models and prices

The service fetches model lists and available prices on startup. [Model settings](http://127.0.0.1:3210/#settings/models) let you refresh the list, search it and copy model IDs. A standalone job can change models when all rows are editable and selected. Models within a task are fixed. See [platform coverage](../PROVIDERS.md).

```python
providers = client.providers()  # Local capabilities
models = client.models("openai")  # Provider catalog
reference = client.models("openai", source="reference")  # Optional public reference
```

New jobs capture matching platform rates by provider, exact model ID, protocol, execution mode and currency. Refreshing a catalog leaves previous jobs unchanged. Select **Token 用量** or the cost figure to see the rate source and cache breakdown. Third-party models.dev prices require manual review and saving.

## Prices and budgets

Use the console or pass `budget` to `prepare()` or `submit()`. These are illustrative prices per million tokens. Verify the provider, model and execution mode before using real rates.

```python
budget = {
    "currency": "USD", "limit": 10,
    "prices": [{"provider": "deepseek", "model": "deepseek-flash",
                "execution": "online", "input": 1, "output": 2, "cacheRead": 0.2}],
}
client.set_budget(job_id, budget)
```

- `inputTokens` includes cache reads and writes. Missing `cacheReadTokens` and `cacheWriteTokens` are null. Explicit zeros stay zero. Known cache counts are subtracted from regular input before pricing. Optional `cacheRead` and `cacheWrite` rates default to the input rate. Write durations share one rate.
- Same-currency receipts take priority. Otherwise Parallax uses token counts and available rates without converting currencies. Manual rates fill gaps in provider pricing.
- Omit `prices` to keep existing rates. Supplying it replaces manual rates and recalculates estimates. Omit `limit` to keep the cap or pass null to remove it.
- `budget.spent` combines reported and estimated amounts. `projected` uses observed average costs for each provider, model and execution mode. It stays empty when samples or charges are missing.

### When dispatch pauses

With a cap, Parallax checks spend so far, in-flight estimates and the next request or entire shard. If funds look insufficient, it waits for settlement and checks again. When the forecast still exceeds the cap, you can raise it or approve one request or shard without changing the cap. Once the cap is reached or incurred costs are unknown, adjust the cap or supply missing rates first. Without a cap, unknown costs trigger a warning and dispatch continues.

Before a measured average is available, the estimate uses text size and the configured output ceiling. Online requests can establish the first receipt one at a time. A native shard without an estimate needs confirmation. Set `maxOutputTokens` to improve the initial estimate. **Actual charges can exceed the cap** due to output length, cache usage or work already in flight.

## Data and model settings

- Pass `config` for one configuration. Each query takes either `prompt` or `messages`, plus optional `metadata`. Use `messages` for multi-turn conversations and images (HTTPS or Base64 data URLs).
- Compare settings for the same provider and model with `batches=[{"id": "a", "config": ...}, ...]`. Tag each query with its `batch`, use a job-wide unique string `id` and preserve the original sample ID in `metadata`.
- Stream large jobs using generators or `client.submit_file("job.jsonl")`. The first line sets the run mode. The [JSON](../examples/job.json), [JSONL](../examples/job.jsonl) and [OpenAI](../examples/openai-job.json) examples default to full execution.
- For follow-up scoring, declare an empty batch with `"deferred": true` and at least one request in another batch. Join valid first-round replies by ID, put each reply in an `assistant` message and append via `POST /api/jobs/:id/append`. Send `batch` and `queries` with the same batch name and a stable ID on each row. Completed jobs return to paused unless you pass `"activate": true`. Running jobs dispatch new rows immediately.

See [.env.example](../.env.example) for provider keys. For a local compatible endpoint set `LLM_LOCAL_BASE_URL=http://127.0.0.1:8000/v1`, add `LLM_LOCAL_API_KEY` if required and select `"provider": "local"`.

| Option | Usage |
| --- | --- |
| `thinking` | Omit for the provider default. Supported levels vary by model and include `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `maxOutputTokens`, `temperature`, `topP` | Set generation limits and sampling. Use `"stream": false` for non-streaming APIs |
| `protocol`, `logprobs` | OpenAI defaults to Responses. Select `chat` to override. Both support `logprobs` on compatible models with `topLogprobs` from 0 to 20, up to 5 for Bailian |
| `questions` | OpenCode System One (`jev-1.13`, `gemini-decision-1`) requires a string prompt and [choice definitions](../examples/ticket_urgency.py) |
| `timeout` | Online defaults are 60 seconds for `connectMs`, 5 minutes for `idleMs` and 30 minutes for `totalMs` |
| `extraBody`, `providerOptions` | Pass provider fields without duplicating unified options. See [validation rules](../src/policy.js) |

## Google AI Studio and native Batch

Set `"execution": "batch"` in a config. The default is online. Native Batch rejects `stream: true` and never falls back to online requests. See the [paused multi-turn scoring example](../examples/studio-batch.json). Confirm the billing project, model and prices before full execution.

| Provider | Integration |
| --- | --- |
| `google_ai_studio`, `google` | [Gemini Batch](https://ai.google.dev/gemini-api/docs/batch-api) with inline requests. Omit the `models/` prefix |
| `openai` | [Files + Batches](https://developers.openai.com/api/docs/guides/batch) with Responses or Chat |
| `anthropic` | [Message Batches](https://platform.claude.com/docs/en/build-with-claude/batch-processing). Set an output limit |
| `opencode` | [Console Batch](https://opencode.ai/docs/console/api/batches/) with Messages, Responses or Chat. Gemini defaults to Chat. System One is online only |
| `bailian` | [Bailian Batch](https://help.aliyun.com/zh/model-studio/batch-inference) with Chat |
| `mimo` | [MiMo Batch](https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/text-generation/batch-api) needs a regional `MIMO_BATCH_BASE_URL` including `/v1` |
| `deepseek`, custom | Disabled by default. Set `DEEPSEEK_BATCH_BASE_URL` or `LLM_<NAME>_BATCH_BASE_URL` only for a trusted compatible Files + Batches endpoint with its own credentials |

AI Studio checks `GOOGLE_AI_STUDIO_API_KEY`, `GEMINI_API_KEY`, then `GOOGLE_API_KEY`. The `google` provider checks `GOOGLE_API_KEY` before `GEMINI_API_KEY`.

- `batchSize` defaults to 250 for Google and 1,000 elsewhere. Shards normally allow 5,000 rows and about 12 MB. Explicit values above 5,000 enable up to 50,000 rows and about 64 MiB on OpenCode, or 100,000 rows and 128 MB on MiMo. Up to eight shards can be open per provider. Reduce the size for long outputs.
- Each HTTP call defaults to a five-minute timeout. Polls run every minute, or after five minutes on errors. Paused jobs keep collecting submitted shards. Missing or failed rows are held for review.
- Inspect **配置与批次** or `status["nativeBatches"]`. Call `client.native_batch(job_id, batch_id, action)` with the local shard ID. Use `poll` to check immediately or `cancel` to cancel the shard and pause new submissions.
- For `uncertain`, verify the remote job before using `action="attach", remote_id="..."`. Only use `abandon` if the results no longer need collection. Retrying can incur duplicate charges.

## Monitoring and recovery

Open **待办** to review samples, adjust a budget or resolve failures. Press `⌘ K` or `Ctrl K` to search by name, model, provider or ID. The finder shows 20 tasks per page and offers pause and export. The sidebar shows progress and links to settings beside the theme control.

| View | Scope |
| --- | --- |
| Online concurrency | Last 60 seconds, excluding native Batch |
| Model ranking and cost | Full history of selected jobs. Recent scope includes jobs active in the last three days, running and blocked jobs, and siblings in the same task. Select a model to inspect cache and cost details |
| Forecast | **全量预测** includes paused and unconfirmed work. **当前授权** projects only authorized queues and in-flight requests. Both include all observed charges, separate currencies and omit future retries of held items |
| Trend | The time range affects only this chart. Failed attempts remain visible after successful retries |

### Common failures

| Condition | Response |
| --- | --- |
| Rate limit or unsent request | Full runs retry after `Retry-After` (default 60 seconds) for 429 or five minutes for connection failures. These do not consume the three-attempt allowance. After 20 such failures the row is held |
| Temporary server error | Exponential backoff, up to three attempts including preflight. Three consecutive errors trigger at least a 60-second cooldown |
| Mid-flight interruption | Wait at least five minutes and retry at most once. The original request may have been billed |
| Authentication, quota or parameter error | Update credentials in the console, replenish the account or change parameters. Retry the sample on its own. Restart after editing environment endpoints or concurrency |
| Truncated or unusable response | Inspect samples. Raise the output limit and retry, or skip (跳过) without another model call |
| Partial Batch failure | Choose **Retry via real-time API** (实时 API 重试) in the error dialog, request list or single request view. Review the count and both rates. Retries are billed separately under the existing Job and Task budgets |

Only held Batch requests in the selected scope are retried. If the Job was paused, the rest of the queue stays paused. Resolve any uncertain remote submissions first to avoid duplicate charges.

Right-click a Task or Job and choose **Mark complete** (标记为完成), also available under **More** on the details page. Pause active Jobs and wait for in-flight requests and remote batches to finish. Confirmation skips outstanding requests and keeps results, errors and charges. For a Task, this applies to all unfinished Jobs.

### Concurrency and recovery

Online jobs share concurrency by provider, except OpenCode which tracks each model separately. The window starts at 4, doubles under sustained load, backs off after rate limits and recovers gradually.

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `GLOBAL_CONCURRENCY` | `128` | Global ceiling |
| `PROBE_MAX_CONCURRENCY` | `64` | Per-channel ceiling |
| `PROBE_INTERVAL_MS` | `10` | Minimum spacing in milliseconds during probing |
| `PROVIDER_CONCURRENCY_OVERRIDES` | `{}` | Starting window by channel. Automatic tuning stays active |

`client.continue_job(job_id)` respects learned limits and retry delays. The legacy `client.resume(job_id)` corresponds to **解除等待**. Use it only after verifying recovery because it clears shared cooldowns.

Pause stops new dispatches. Before deletion, pause the job and let in-flight requests finish. Stop the service with `Ctrl+C` before backing up `data/`, which contains full inputs and outputs. The database defaults to `data/jobs.sqlite`. Give each instance its own `DB_PATH` and `PORT`. Storage faults halt scheduling until repaired and restarted.

## Notifications and storage

While the console is open, in-page notices link to review, errors and budget pauses. Enable [browser notifications](https://developer.mozilla.org/en-US/docs/Web/API/Notifications_API/Using_the_Notifications_API) and optionally completion alerts in **设置 → 运行与通知**. Marking a job or task complete shows one confirmation in the current tab. System banners only show the event. Closing the page stops notifications. The service keeps running.

[Storage](http://127.0.0.1:3210/#settings/storage) shows database and log sizes, reusable pages and estimates by job. Full records are kept by default. Automatic cleanup applies to new jobs only. After completion the first read of either JSONL export (web or API) starts the timer, even if interrupted. The default is 7 days, adjustable from 1 to 365. Preview and status requests do not count. Repeat downloads do not extend the deadline. Verify the saved file and cancel cleanup if needed. The service retains a summary after idle cleanup.

Manual cleanup removes the input, output, errors, attempt and action records of a completed job immediately. Job names, submission keys, models, metrics, costs and trends remain. Export is no longer available. Deleting a job also removes its summary. SQLite can reuse freed pages. Compact the database while idle to return space to disk. Copies and backups remain unaffected.

## HTTP and development

This example imports a job without calling a model.

```sh
curl --fail-with-body http://127.0.0.1:3210/api/jobs \
  -H 'Content-Type: application/json' \
  -d '{"submissionKey":"backoff-v1","startPaused":true,"config":{"provider":"deepseek","model":"deepseek-flash"},"queries":["Explain exponential backoff."]}'
```

JSON accepts up to 16 MiB. JSONL uses `application/x-ndjson` with a header followed by one query per line. The default is 512 MiB. Set `LLM_MAX_JSONL_BYTES` up to 8 GiB. Lines can contain up to two million characters. Add `"runOne": true` to a job header for one online sample.

| Action | HTTP |
| --- | --- |
| Health and events | `GET /api/status`. Subscribe to SSE at `/api/stream` or `/api/jobs/:id/events` |
| Details and billing | `GET /api/jobs/:id`, `GET /api/tasks/:id`, `GET /api/tasks/:id/budget` |
| Run a specific sample | `POST /api/jobs/:id/run-one` with `{"itemId": 123}`. Use the numeric `id` from `GET /api/jobs/:id/items?state=queued` |
| Execution and budget | `POST` to `/api/jobs/:id` with suffix `/pause`, `/continue`, `/resume` or `/budget` |
| Trends | `GET /api/jobs/:id/trend` returns up to 36 `bins` with `step` in milliseconds. For the dashboard use `GET /api/overview/trend?range=24h` with `auto`, `1h`, `24h` or `7d` |
| Finish | `POST /api/jobs/:id/complete` closes a paused job when every row has succeeded or been skipped |
| Retry online | `POST /api/jobs/:id/retry-online` with `{"ids":[123]}` or `{"state":"held"}` and an optional `batch` filter. Review the scope and rates, then repeat the request with the returned `confirmation` field |
| Mark complete | `POST /api/jobs/:id/mark-complete` or `POST /api/tasks/:id/mark-complete` with `{}` to preview. Check the skip count and send `{"confirmation":"…"}` to proceed |
| Export | `GET /api/jobs/:id/export` downloads full records. Add `?format=compact` for analysis |

See the [Agent Skill](../skills/parallax/SKILL.md), [job routes](../src/http/routes.js) and [monitoring endpoints](../src/http/monitor.js).
