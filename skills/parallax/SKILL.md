---
name: parallax
description: 通过本机 Parallax 批量标注数据、对比模型、检查任务并导出原始结果。Use for batch inference and model evaluation with Parallax.
---

# Parallax

<!-- parallax:connection -->
使用用户指定的本机服务，默认 `http://127.0.0.1:3210`。先查 `GET /api/status`，核对 `service=parallax`。
<!-- /parallax:connection -->

地址或实例不符时先核对控制台地址。服务报告 `fatal` 时暂停操作。密钥由用户在控制台配置。

## 提交

用 `GET /api/providers` 和 `GET /api/providers/{provider}/models` 核对平台和模型。按用户授权的数据、模型和预算提交。以下 `POST /api/jobs` 示例会发出一条可能计费的实时请求，其余等待确认。

```json
{
  "name": "评价标注",
  "submissionKey": "reviews-v1",
  "config": {"provider": "deepseek", "model": "deepseek-flash"},
  "prepare": true,
  "runPolicy": {"online": "review", "batch": "manual"},
  "queries": [
    {"id": "r1", "prompt": "判断情感。包装完好。"},
    {"id": "r2", "prompt": "判断情感。少发了一件。"}
  ]
}
```

- 仅导入时用 `"startPaused": true` 取代 `prepare` 和 `runPolicy`。沿用控制台偏好时仅保留 `prepare: true`，可能自动全量运行。
- 多模型用 `POST /api/tasks`。把 `config` 换成 `"batches":[{"id":"a","config":{…}},…]`。每个模型各写一份样本，指定 `batch` 并沿用样本 ID。按上述策略，每个 Job 只跑首条实时请求，`execution: "batch"` 等待确认。
- 按用户限额添加 `"budget":{"currency":"USD","limit":10}`。Task 共享预算含单条运行，在途请求仍可能产生超支。缺少单价时向用户核实。
- 大文件用 `application/x-ndjson`。首行写除 `queries` 外的参数，其余每行一条请求。每个 Job 最多 10 万条，ID 唯一。

## 跟进与导出

提交后给出 `/#job/{id}` 或 `/#task/{id}`。从 Task 响应的 `jobs[].id` 获取各 Job。超时先从 `GET /api/jobs` 或 `GET /api/tasks` 按 `submission_key` 查原任务，保留原 `submissionKey`。

用 `GET /api/jobs/{id}` 查看进度。按 `single.item` 查 `GET /api/items/{item}` 核对样本。遇到异常或预算暂停，报告原因、影响数量和链接。仅在获准全量运行后对原 Job 调用 `POST /api/jobs/{id}/continue`。

完成后逐个 Job 保存 `GET /api/jobs/{id}/export` 返回的原始 JSONL，核对 `query_id` 覆盖率，按需在研究项目内合并。开启自动清理时，首次导出开始计时。
