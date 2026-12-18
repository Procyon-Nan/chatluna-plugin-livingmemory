# 配置参考

## 对话规则

在 **对话规则 → 能力 → LivingMemory** 设置全局默认值，或为指定群、频道、用户私聊单独配置。私聊也支持按频道或路由 ID 匹配。

| 配置项 | 配置键 | 默认值 | 说明 |
| --- | --- | --- | --- |
| 从聊天中提取记忆的间隔 | `extractionWindowMessages` | `60` | 按未提取的聊天消息条数计算（0—360）。`0` 关闭自动提取。 |
| 允许群友闲聊触发记忆提取 | `extractionIncludeOverheard` | `false` | 仅用于群聊。开启后，群友闲聊达到设定条数就能触发提取。关闭时等 bot 回复后再检查。私聊始终在 bot 回复后检查。 |
| 是否在提取新记忆后进行 Dream 整理 | `enableAutoDream` | `true` | 自动提取保存新记忆后，由 Dream 检查是否需要整理。 |
| 记忆自动召回的间隔 | `recallIntervalMessages` | `20` | bot 发完一轮回复后，按新增聊天条数判断是否在后台召回。`0` 关闭自动召回。 |
| 用于召回记忆的聊天消息数 | `recallHistoryMessages` | `20` | 召回从本轮 bot 的最后一条回复向前读取，包含该回复。画像注入使用相同条数，以本轮唤醒为截止点。 |
| 记忆快照的使用范围 | `snapshotScope` | `conversation` | 每一个会话拥有独立记忆快照（`conversation`）或所有会话共享一个记忆快照（`preset`）。开启「会话记忆隔离」时使用独立快照。 |
| 记忆快照的最大行数 | `snapshotMaxLines` | `10` | 可设为 5—50 行。 |
| 会话记忆隔离 | `enableConversationIsolation` | `false` | 召回和检索工具只查当前会话的记忆和全局记忆。 |
| 向 bot 注入记忆快照 | `enableSnapshotInjection` | `true` | 每次模型请求读取当前范围内最新保存的快照，包括工具返回后和重试时。 |
| 向 bot 注入用户画像 | `enableUserProfileInjection` | `false` | 唤醒时，根据「用于召回记忆的聊天消息数」选取近期发言人。唤醒后，其他人的消息进入本轮时再加入名单。每次模型请求读取名单中每人最新的画像。 |

「记忆自动召回的间隔」决定多久触发一次召回。「用于召回记忆的聊天消息数」决定每次回看多少条消息。两者默认都是 20 条。调大间隔时，检查「插件 → 对话与路由 → @chatluna/chat-observer → 缓存条数」，避免未处理的消息提前移出缓存。

## 插件配置

在 **LivingMemory → 插件配置** 调整模型、记忆工具、画像生成等选项，点「保存设置」后对所有预设生效。

模型项取值 `无` 表示未配置。重排序模型是可选的。不启用时，检索沿用向量和关键词的综合排序。

### 模型配置

| 配置键 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `mainModel` | string | `无` | 主模型负责提取记忆、运行 Dream、更新人物画像和人设卡，需支持工具调用 |
| `subModel` | string | `无` | 召回模型，需支持工具调用 |
| `embeddingModel` | string | `无` | 嵌入模型将记忆和查询文本转换为向量，用于检索与 Dream |
| `rerankModel` | string | `无` | 可选的重排序模型按候选记忆与查询的相关性重新排序 |

Dream 需要上下文窗口至少为 200,000 tokens 的主模型。自动整理和手动全量整理的触发条件见[工作流程与轨迹](workflows.md)。

### 工具配置

| 配置键 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `enabledMemoryTools` | string[] | 检索、来源、创建三项 | 勾选的工具向 ChatLuna 注册，委派模式下的角色也可直接调用。其他工具过滤和权限规则仍然生效。 |
| `memorySearchToolMaxResults` | number | `15` | 单次检索最多返回条数（1—60） |
| `memorySearchMinSimilarity` | number | `0` | 最低余弦相似度。`0` 表示不限制 |
| `memoryCreateToolMaxMemories` | number | `10` | 单次创建工具最多创建条数（1—60） |

### 用户画像配置

| 配置键 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `enableUserProfileGeneration` | boolean | `true` | 提取后生成或更新画像 |
| `enableDreamUserProfileGeneration` | boolean | `true` | 手动全量 Dream 后生成或更新画像 |
| `userProfileMemoryLimit` | number | `30` | 全量 Dream 和手动重新生成时每位用户的关联记忆上限 |
