# dsh-goal-loop

在 DSH 的 goal 外面包一层"工头"：当一个 goal 结束（完成、卡住、被重启打断）时，
由它验收、规划下一步、开一个新的 goal，让任务能连续推进；拿不准时停下来叫人。

它**不**负责任何一轮怎么跑——那是 `dsh-goal-round-driver` 的事；
它**不**替未完成的 goal 伪造完成——判定交给可执行验收，验收不了的交还人类。

设计见 [DESIGN.md](DESIGN.md)。

## 状态

v0 已实现并装入 `web` profile（`include:goal-loop`，fiber `active`）。

v0 的范围：续跑、验收、账本、停机与升级。
v1（已实现）：**隔离规划**——目标完成后由独立一次模型调用产出下一个目标与验收命令，自动开单；
规划不可用或产出不合法时，退回“停下来问人”。

v2（部分实现）：**状态条**——composer 上方的卡片栈里（Todo → Goal → Loop → Queue），
显示轮次/目标/剩余时间/是否在等你，带「继续」「停止」两个按钮；每 3 秒从认证过的
`/goal-loop/status` 读一次，按钮走同一路由的 POST。主动通知尚未实现，见 [DESIGN.md](DESIGN.md) §14.2。

## 用法

一条命令起一个循环。`start` 会**立刻开第一张单**，不需要再补 `next`：

```
/goal-loop start "<任务>" [--next "<第一单>"] [--accept "<验收命令>"] [--until 2h] [--iterations 6]

# 每轮都能用命令验收的活，最适合它
/goal-loop start "清干净构建警告" --accept "pnpm -C site build" --until 2h --iterations 6

# 起循环之前，先看一眼规划器会给出什么（不建单、不改状态）
/goal-loop plan
```

| 命令 | 作用 |
|---|---|
| `start "<任务>"` | 唯一的人类授权点：建立有界租约（时限 + 迭代数）并开第一单 |
| `next "<目标>" [--accept "…"]` | 人工指定下一单；循环停下等你时用它接管 |
| `plan` | 先看一眼规划器会给出什么，**不落单**、不改状态 |
| `status` | 完整状态 + 账本摘要 + 当前需要你做什么 |
| `journal [n]` | 最近 n 条流水（默认 10） |
| `resume` | 从暂停/需要你 恢复；重启后必须由人执行 |
| `stop` | 停；当前目标的持久 phase 不动，只是不再排轮次 |

### 给规划器的事实

规划器只看 mission、账本和 `git status`，看不到"这个仓库没有 CLI"这类结构性事实。
根目录的 [PROJECT-FACTS.md](PROJECT-FACTS.md) 会被原样送进它的输入（上限 2000 字），
`package.json` 的 `scripts`、是否有 `bin`、顶层目录也一并附上。

改仓库结构时记得同步这份文件——它是防止规划器凭空提目标的那道闸。

### 一轮是怎么走的

```
规划（人或规划器）→ goal 创建并 armed → driver 按轮跑 → 目标 complete
      → 插件跑 --accept 命令 → 通过：规划器提下一单 / 无规划器则等你
                              → 不通过：重试一次，再失败就停下
```

### 四条规矩

- **验收命令是命门。** 不给 `--accept` 就是 `manual`，等于每轮结束都停下来问你；能用，但不是自动驾驶。
- **只接能机械验收的活。** 清警告、修测试、补文档可以；架构选型、"好不好看"不行，它会在第一轮就问你。
- **默认不设上限。** 时长和轮数都留空时，循环跑到规划器认为完成为止；`--until 2h --iterations 6` 才会设限。
- **重启后一定停住。** 进程重启、插件重载都会 `paused(restart)`，要人点「继续」或敲 `resume`——这是有意的，避免无人值守跑飞。

### 界面

- **启动**：composer 工具行的循环图标 → **右侧栏**打开「目标循环」标签页，写一句"要达成什么"，两个出口：
  - **探讨需求**：把这句发给 agent，先在 Plan 模式里把边界、验收、完成判据聊清楚，谈拢后由它创建循环；
  - **直接开始**：让 agent 在信息足够时直接创建循环。
  两个出口都走**对话**：面板把这句话发到左侧对话，循环由 agent 调用 `start_goal_loop` 创建。
  循环创建后，面板自动切换成状态视图（这就是"回填"）。
- 循环创建后，第一阶段目标和之后每一轮都由规划器提出；验收方式从仓库推断
  （`package.json` 的 `test` 脚本 → `npm test`，否则有 `test/` → `node --test`，都没有则人工判定）。
- **状态**：卡片栈里一行（Todo → Goal → **Loop** → Queue），显示轮次和当前目标，悬停看完整诊断。
- **随时可改**：齿轮打开一行编辑器——使命、再给多久、上限多少，保存即生效，不用停循环。
  改的是**循环自己**的旋钮；当前目标的文本仍归 Goal 卡片管，两边不会抢同一个字段。
- **需要你时**变橙，并多出三个动作：铅笔（就地交入下一个目标）、▶ 继续、■ 停止；已结束的记录可以 🗑 清除。
- 数据每 3 秒从认证过的 `/goal-loop/status` 读一次；按钮走同一路由的 POST。

<!-- goal-loop:journal-contract:start -->
## 账本格式

账本在 `<工作区>/.goal-loop/journal.ndjson`，一行一条 JSON 记录，只追加。字段分两组：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `at` | number | 写入时刻，epoch 毫秒 |
| `loopId` | string | 拥有这条记录的循环 id，必填 |
| `kind` | string | 记录类型 |

按 `kind` 出现的附加字段：

| 字段 | 出现于 | 说明 |
| --- | --- | --- |
| `mission` | `start` `update` | 任务文本 |
| `maxIterations` | `start` | 创建时的轮数上限，`0` 表示不限 |
| `until` | `start` | 授权截止时刻，`0` 表示不限期 |
| `goalId` | `start` `create` `resume` `clear` | 关联的 goal |
| `objective` | `create` | 这一单的目标 |
| `acceptance` | `create` | 验收方式 `{kind, command?}` |
| `source` | `create` | `planner` 表示由规划器开出 |
| `iteration` | `verify` | 第几轮迭代 |
| `result` | `verify` | `pass` / `fail` / `manual` |
| `evidence` | `verify` | 验收证据（退出码、命令、输出尾部） |
| `reasonCode` | `stop` `escalate` | 稳定原因码 |
| `message` | `stop` | 人类可读说明 |
| `fields` | `update` | 本次改了哪些旋钮 |
| `detail` | `escalate` | 失败细节 |
| `question` | `escalate` | 需要人回答什么 |
| `rationale` | `done` `escalate` | 规划器给出的理由 |
| `retry` | `awaiting-objective` | 是否是验收失败后的重试 |
| `planner` | `awaiting-objective` | 当时规划器是否可用 |

### 读取行为

```json
{
  "order": "file-order",
  "damagedLines": "skip-and-count",
  "legacyLoopId": null,
  "fields": ["at", "loopId", "kind"],
  "optionalFields": ["mission", "maxIterations", "until", "goalId", "objective", "acceptance", "source", "iteration", "result", "evidence", "reasonCode", "message", "fields", "detail", "question", "rationale", "retry", "planner"],
  "kinds": ["start", "create", "verify", "stop", "resume", "clear", "escalate", "done", "update", "awaiting-objective"]
}
```

- **顺序**：读取顺序就是文件顺序，不重排。
- **损坏行**：不是合法 JSON 对象的行会计入 `damaged` 并跳过，不抛异常；空行不算损坏。
- **历史记录**：没有 `loopId` 的旧记录保留为 `loopId: null`，不会被重新归属给后来读取它的循环。
- **半行修复**：文件末尾缺换行时，追加前先补一个，避免崩溃留下的残片吞掉下一条记录。
<!-- goal-loop:journal-contract:end -->

<!-- goal-loop:trace-contract:start -->
## 轨迹重放

`src/trace.js` 只从账本还原一条 loop 做了什么，不依赖进程内状态。

| 字段 | 说明 |
| --- | --- |
| `loopId` | 这条轨迹属于谁；没有 `loopId` 的历史记录成组为 `null` |
| `mission` | 第一条 `start` 里的任务文本 |
| `startedAt` | 第一条 `start` 的时刻 |
| `endedAt` | 收尾记录的时刻，未收尾为 `null` |
| `complete` | 是否收尾 |
| `endReason` | 收尾原因：`stop` 的 `reasonCode`、`done` 记为 `mission-done`、没收尾为 `unfinished` |
| `timeline` | 全部 `kind`，严格按文件顺序 |
| `iterations` | 每轮一条，按 `create` 出现顺序 |

每轮迭代的字段：

| 字段 | 说明 |
| --- | --- |
| `index` | 从 1 开始 |
| `goalId` | 关联 goal |
| `objective` | 目标 |
| `acceptance` | 验收方式 |
| `verification` | `pass` / `fail` / `manual`，没验过为 `null` |
| `evidence` | 验收证据，没有为 `null` |
| `closed` | 该轮是否验过 |

```json
{
  "traceFields": ["loopId", "mission", "startedAt", "endedAt", "complete", "endReason", "timeline", "iterations"],
  "iterationFields": ["index", "goalId", "objective", "acceptance", "verification", "evidence", "closed"],
  "unfinishedEndReason": "unfinished",
  "closingKinds": ["stop", "done"],
  "legacyLoopId": null
}
```

- **顺序**：`timeline` 和 `iterations` 都是文件顺序，不重排、不合并。
- **未完成**：既没有 `stop` 也没有 `done` 的轨迹，`complete` 为 `false`，`endReason` 为 `unfinished`。
- **未验收的轮次**：`create` 之后没有 `verify`，该轮 `closed` 为 `false`。
- **孤儿 `verify`**：没有对应 `create` 的 `verify` 只进 `timeline`，不凭空造出迭代。
- **legacy 分组**：没有 `loopId` 的历史记录单独成组，**不会**被算进任何真实 loop。
<!-- goal-loop:trace-contract:end -->

## 测试

```
node --test                    # 全部
node --test test/docs.test.js  # 单个文件
```

`test/e2e.test.js` 会起两个子进程，各跑一个真实循环（一个正常收尾、一个中途放弃），
然后只读它们留在磁盘上的账本、用重放重建轨迹。

不要写 `node --test test/` —— Node 会把目录参数当成模块路径，报 `MODULE_NOT_FOUND`。
验收命令里也不要接 `| tail`：管道会把整条命令的退出码换成最后一段的，测试全红了也算“通过”。

## 审查验收命令

插件会检查当前迭代的验收命令是否可能掩盖失败（管道接 `tail`/`grep`、`|| true` 之类），
在卡片和 `/goal-loop status` 里给出警告。命令仍会执行，但**别把它的 pass 当成证据**。

## 分层

```
goal-loop   下一步做什么、还要不要做
  goal      当前目标是什么、处于哪个 phase
    round   这一轮怎么跑、能不能再跑一轮
```

## 快速理解

- 人类 `start` 一次 = 签一份**有界租约**（时限 + 迭代数），这也是唯一的人类授权。
- 之后 loop 事件驱动地收敛：读现场 → 决策 → 动 goal → 记账。
- 决策是纯函数，同样的现场必然同样的动作，因此"会不会跑飞"可以测，不用赌。
- 停下来的原因分六种，其中两种是静默的；loop 的观测点是"phase 与 activation 的漂移"，
  而不是 `complete` 事件。
