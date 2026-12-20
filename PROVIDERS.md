# 模型目录与价格

`GET /api/providers` 仅读取本机配置，返回平台、协议和可查询的来源。查询目录不会生成内容或提交任务。

| 平台 | 平台接口 | 单价来源与限制 |
| --- | --- | --- |
| `openai` | [GET /v1/models](https://developers.openai.com/api/reference/resources/models/methods/list) | 目录无单价。可查询公开参考价，对照 [OpenAI 价格表](https://developers.openai.com/api/docs/pricing) |
| `anthropic` | [GET /v1/models](https://platform.claude.com/docs/en/api/models/list) | 目录无单价。可查询公开参考价。[缓存写入价格](https://platform.claude.com/docs/en/about-claude/pricing)按有效期区分 |
| `google_ai_studio`、`google` | [GET /v1beta/models](https://aistudio.google.com/api-reference/models/list-models) | 仅保留支持 generateContent 的模型，去掉 `models/`。可查询公开参考价，按 [Gemini 价格表](https://aistudio.google.com/docs/pricing)核对 |
| `deepseek` | [GET /models](https://api-docs.deepseek.com/api/list-models/) | 目录无单价。可查询公开参考价，时段价见 [DeepSeek 价格表](https://api-docs.deepseek.com/quick_start/pricing/) |
| `mimo` | [GET /v1/models](https://mimo.mi.com/docs/zh-CN/api/model/list-models) | 目录无单价。可查询公开参考价，按 [MiMo 地域与计费方案](https://mimo.mi.com/platform/docs/zh-CN/price/pay-as-you-go)核对 |
| `bailian` | [GET /api/v1/models](https://help.aliyun.com/zh/model-studio/list-models) | 使用[同域名原生接口](https://help.aliyun.com/zh/model-studio/base-url)。只提取[北京地域](https://help.aliyun.com/zh/model-studio/model-pricing)以元计费的标准单档价 |
| `opencode` | [GET /inference/v1/models](https://opencode.ai/docs/console/api/models/) | 无密钥时查询公开目录。配置密钥后查询工作区可用模型。读取 `cost.text` 美元价格及明确的 [Batch](https://opencode.ai/docs/console/api/batches/) 系数 |
| 自定义 | 服务端配置的基础地址加 `/models` | 支持 OpenAI、Anthropic、Google 列表结构。兼容 [OpenRouter](https://openrouter.ai/docs/api/api-reference/models/get-models) 的 `pricing.prompt` 和 `pricing.completion` 按每 Token 美元转为每百万 Token |

## 凭据与刷新

- 「设置 → 平台与密钥」支持内置平台及自定义 HTTPS 或本机地址。环境中已配置的目标地址只读，保存的密钥优先于同一地址的环境变量。更换自定义地址时需重新输入密钥，留空会改为匿名访问。只使用自己信任的地址。
- macOS 使用[钥匙串](https://developer.apple.com/documentation/security/adding-a-password-to-the-keychain)，依赖系统 Swift 工具链。Linux 使用 [secret-tool](https://manpages.debian.org/bookworm/libsecret-tools/secret-tool.1.en.html)。系统密钥库不可用时，仅在本次服务内存中使用。已有 `.env` 文件仍由用户管理。网页保存后只返回脱敏值。
- `npm start` 监听成功后，在后台刷新已配置平台和公开 OpenCode 目录。有适用平台时拉取 models.dev 参考价。保存或更新平台时刷新该平台，也可在「模型与价格」手动刷新。创建 Job 时自动保存与模型、协议、执行方式和币种匹配的平台价。已同步的第三方参考价只供查看，不能自动作为计费依据。

## 查询与核对

- `GET /api/providers/openai/models` 查询平台目录。可用 `protocol` 指定协议。目录可见性依账号而异，模型能否接受当前请求还取决于协议、参数和权限。
- `GET /api/providers/openai/models?source=reference` 读取 [models.dev 公开目录](https://github.com/anomalyco/models.dev#api)。服务端匿名下载 [v2 全表](https://models.dev/experimental/v2.0/api.json)，在本地按默认平台与完整模型 ID 匹配。不会发送密钥、任务或待查模型名。自定义地址不套用官方参考价。
- `prices` 表示实时价，`batchPrices` 表示原生批处理价。两者都以 `currency` 标明币种，`input`、`output`、`cacheRead`、`cacheWrite` 为每百万文本 Token 单价。缺失字段表示没有明确单价。上下文分档、时段和多种缓存有效期等无法用单价表达的项目留空。
- 同币种费用回执优先，其次是平台接口单价。未返回的单价可在任务详情或由 Agent 创建 Job 时补填。`budget.priceSources` 记录自动采用的字段和同步时间。刷新目录不修改已有任务。查询结果缓存在本次服务进程中。刷新失败时保留上一次成功的目录。请求不跟随重定向，超时 15 秒。
