# chatluna-plugin-livingmemory

LivingSystem 生态下构筑的长期记忆插件，让 bot 的记忆带上生动的人格化色彩。通过异步、非阻塞的记忆召回和记忆整理流程让 bot 记叙共度的时光。

LivingMemory 不建议与原生 memory 同时启用，两者各自提取、保存和注入记忆，可能会导致额外的 token 开销与其他未知问题。

## 构建

需要 Node.js 24+ 和 Yarn 4。

在插件目录执行：

```powershell
yarn build
```

开发 WebUI 时，在插件目录运行 `yarn dev` 并保持运行，另开终端在模板项目根目录运行 `yarn start`。保存 `client/` 下的改动后，已打开的 LivingMemory 页面会自动更新。首次使用前先执行一次 `yarn build`；修改服务端或 Worker 后仍需重新构建并重启实例。

## 配套服务

必需服务：

`chatluna`、`routing`、`model`、`database`、`ai`、`tools`、`presets`、`chat_observer`、`agents`、`chat`、`conversations`

命令需要 `koishi`，管理页需要 `chatluna_webui` 和 `permissions`，每日维护需要 `timer`。

## 对话规则

在 **对话规则 → 能力 → LivingMemory** 设置全局默认值，或为指定群、频道、用户私聊单独配置。私聊也支持按频道或路由 ID 匹配。

如果只想在某位用户的私聊中使用自动记忆，把全局的提取和召回间隔设为 `0`，关闭快照和画像注入；然后新建该用户的私聊规则，设置所需间隔并开启注入。该用户在群里发言时仍按群规则处理。

| 配置项 | 配置键 | 默认值 | 说明 |
| --- | --- | --- | --- |
| 从聊天中提取记忆的间隔 | `extractionWindowMessages` | `60` | 按未提取的聊天消息条数计算（0—360）；`0` 关闭自动提取。 |
| 允许群友闲聊触发记忆提取 | `extractionIncludeOverheard` | `false` | 仅用于群聊。开启后，群友闲聊达到设定条数就能触发提取；关闭时等 bot 回复后再检查。私聊始终在 bot 回复后检查。 |
| 是否在提取新记忆后进行 Dream 整理 | `enableAutoDream` | `true` | 自动提取保存新记忆后，由 Dream 检查是否需要整理。 |
| 记忆自动召回的间隔 | `recallIntervalMessages` | `20` | bot 发完一轮回复后，按新增聊天条数判断是否在后台召回；`0` 关闭自动召回。 |
| 用于召回记忆的聊天消息数 | `recallHistoryMessages` | `20` | 召回从本轮 bot 的最后一条回复向前读取，包含该回复。画像注入使用相同条数，以本轮唤醒为截止点。 |
| 记忆快照的使用范围 | `snapshotScope` | `conversation` | 每一个会话拥有独立记忆快照（`conversation`）或所有会话共享一个记忆快照（`preset`）。开启「会话记忆隔离」时使用独立快照。 |
| 记忆快照的最大行数 | `snapshotMaxLines` | `10` | 可设为 5—50 行。 |
| 会话记忆隔离 | `enableConversationIsolation` | `false` | 召回和检索工具只查当前会话的记忆和全局记忆。 |
| 向 bot 注入记忆快照 | `enableSnapshotInjection` | `true` | 每次模型请求读取当前范围内最新保存的快照，包括工具返回后和重试时。 |
| 向 bot 注入用户画像 | `enableUserProfileInjection` | `false` | 唤醒时，根据「用于召回记忆的聊天消息数」选取近期发言人。唤醒后，其他人的消息进入本轮时再加入名单。每次模型请求读取名单中每人最新的画像。 |

启用快照或画像注入后，回合结束时可在 ChatLuna 的「轨迹」中打开该回合的「记忆注入」，查看各次模型请求使用的内容。启用快照注入时，摘要顶部标明「预设共享快照」或「会话独立快照」。连续几次请求使用相同内容时，合并显示请求序号；内容为空时显示「无」。

开启自动召回后，Bot 回复并写入聊天记录时，「记忆召回」显示本次检查结果。新消息从上一次启动召回时开始累计。即使上一次召回仍在运行，计数也会继续增长，例如「上一次召回仍在进行 · 15/10 条」。召回结束后，在下一次有效回复时再检查阈值。

展开触发召回的回合可查看工具参数、完整返回结果或错误，以及快照的逐行变化（`+` 新增，`-` 删除）。跨回合完成的召回会更新原来的记录，各轮「记忆注入」保留请求当时实际使用的内容。

## 插件配置

在 **LivingMemory → 插件配置** 调整模型、记忆工具、画像生成和调试选项，点「保存设置」后对所有预设生效。

模型项取值 `无` 表示未配置。重排序模型是可选的；不启用时，检索沿用向量和关键词的综合排序。

### 基础配置

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `debug` | boolean | `false` | 记录 LivingMemory 每次调用对话模型时的提示词、消息和模型响应 |

### 模型配置

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `mainModel` | string | `无` | 主模型：提取记忆、运行 Dream、更新人物画像和人设卡。需支持工具调用 |
| `subModel` | string | `无` | 子 LLM：召回记忆 |
| `embeddingModel` | string | `无` | 嵌入模型：将记忆和查询文本转换为向量，用于检索与 Dream |
| `rerankModel` | string | `无` | 重排序模型（可选）：按候选记忆与查询的相关性重新排序 |

### 工具配置

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `enabledMemoryTools` | string[] | 检索、来源、创建三项 | 向 ChatLuna 注册的记忆工具 |
| `memorySearchToolMaxResults` | number | `15` | 单次检索最多返回条数（1—60） |
| `memorySearchMinSimilarity` | number | `0` | 最低余弦相似度；`0` 表示不限制 |
| `memoryCreateToolMaxMemories` | number | `10` | 单次创建工具最多创建条数（1—60） |

### 用户画像配置

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `enableUserProfileGeneration` | boolean | `true` | 提取后生成或更新画像 |
| `enableDreamUserProfileGeneration` | boolean | `true` | Dream 后生成或更新画像 |
| `userProfileMinMemoryCount` | number | `3` | 生成画像所需最少活跃记忆数 |
| `userProfileMemoryLimit` | number | `30` | 送入模型的关联记忆上限 |

### 提取与自动整理轨迹

Bot 分段回复时，每段都计入消息数，整轮回复交付完成后统一检查一次提取阈值。未达到阈值时在对应回合显示消息计数，实际提取时按批次展示处理的消息数、新增记忆、关键词、重要性和关联用户。批次失败后重试仍记在原触发位置。开启群聊旁听后，每条群友消息都会即时触发检查，实际提取时显示在「已观察消息」下，未达到阈值的群友消息不单独生成轨迹。

开启提取后自动整理并成功保存新记忆时，同一位置会新增一条「提取后整理」。可查看整理工具的参数、结果或错误，以及合并、拆分、更新和归档前后的记忆正文。整理按预设排队，提取完成后无需等待整理结果。

## 命令

`/livingmemory clear`（权限等级 3）直接清除当前会话使用的快照，无需确认。独立快照仅影响当前会话，共享快照影响同一预设下使用它的所有会话。清除会等待该快照已排队的召回完成，保留记忆和用户画像。

`/livingmemory <预设> delete <text|user|profile> <匹配值>`（权限等级 3）

简写 `/livingmemory <预设> -d -<t|u|p> <匹配值>`。删除前会发送确认消息并等待
60 秒回复；记忆按归档处理，画像直接删除。

## 管理页

在 WebUI 的「能力」中打开 `/livingmemory`，可按预设查看记忆、用户画像和人设卡片，也可以测试召回效果。写操作需要权限等级 4。

首次使用可打开「插件配置指南」，按步骤配置模型、设置对话规则，并用一条记忆测试检索。

在「记忆」页点「新建记忆」，选择目标预设或输入新的预设 ID。已有条目可点「编辑」修改正文、关联用户、情绪和重要度等内容。

可逐条勾选记忆，也可全选当前筛选的所有结果（含其他页）。永久删除选中记忆前需要确认；清空整个预设时，需输入弹窗中包含预设名的完整短语。

要迁移记忆，在原实例选好预设后点「导出记忆」。在目标实例选好预设，点「导入记忆」，选择 LivingMemory v1 或 v2 导出的 JSON 文件并确认。目标实例还没有预设时，使用文件中的预设名。

导入时，能对应到本实例会话的记忆保留其会话归属；找不到对应会话的记忆改为该预设内全局可见，来源显示为 `unknown`。已导入的旧来源在插件下次启动时按同一规则转换。
