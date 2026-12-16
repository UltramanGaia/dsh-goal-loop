# goal-loop 设计文档

> 版本：v0.1（设计稿，未实现）
> 目标运行环境：DSH 0.2.3-alpha.2（`web` profile）
> 一句话：**在 goal 外面包一层工头，负责"下一步做什么、还要不要做"，不负责"这一轮怎么跑"。**

---

## 1. 要解决的问题

DSH 现在已有三层能力：`dsh-goal` 存目标、`dsh-goal-round-driver` 自动跑轮次、`dsh-tool-goal` 让模型读写目标。缺的是**目标与目标之间的那一层**：

- 一个 session 同时只有一个 goal 槽位，goal 一旦 `complete`，自动续跑就停了；
- 停下来的原因不止"完成"一种，且有一半是静默的（见 §1.1）；
- 停下来之后**没有人决定下一步做什么**——这件事现在只能由人类在屏幕前想。

goal-loop 填的就是这个空位。

### 1.1 现有实现里 goal 的六条停机路径

| 路径 | 表现 | 持久 phase | 是否静默 |
|---|---|---|---|
| 模型自判完成 | `complete` | `complete` | 否 |
| 轮数用尽 | driver 写 `blocked/round-limit` | `blocked` | 否 |
| 入队/预检失败 | `blocked/queue-failed`、`blocked/prompt-rejected` | `blocked` | 否 |
| 人类暂停 | `/goal pause` | `paused` | 否 |
| 回合以 max-tokens 结束、`agent/error` | **只 disarm，不改 phase** | 仍 `active` | **是** |
| 进程重启 / session resume / 插件重载 | `agent/created` 直接 disarm | 仍 `active` | **是** |

后两条是"跑一段时间自己没了"的真凶：没有报错，只是丢了进程内的 continuation 授权。**goal-loop 的核心观测点因此不是 `complete` 事件，而是"持久 phase 与 activation 的漂移"。** 这样六条路径收敛进同一个判断，而不是六段 if。

---

## 2. 定位与边界

```
人类
 │  /goal-loop start "mission" --until 2h --max-iterations 8   ← 唯一的授权动作（租约）
 ▼
goal-loop（本插件）      只做：观测、验收、规划下一步、记账、喊人
 │  ctx.goals.create/resume/clear/disarm
 ▼
goal（dsh-goal）         只做：当前目标是什么、处于哪个 phase、还剩几轮
 │  goal/changed、armed
 ▼
round（dsh-goal-round-driver）  只做：现在能不能再跑一轮、prompt 长什么样
```

| 层 | 拥有 | 明确不做 |
|---|---|---|
| round driver | 轮次调度、预检围栏、取消、flush | 目标内容 |
| goal | 目标文本、phase、round cap、CAS revision | 为什么要换目标 |
| **goal-loop** | mission、目标序列、循环预算、任务日志、停机与升级判定 | 排轮次、伪造未完成 goal 的 phase、往对话注入指令 |

### 2.1 非目标（Non-goals）

- 不重写、不替换 `dsh-goal-round-driver`；
- 不做多 loop 并行；一个 session 至多一个 loop；
- v1 不做跨 session 执行器（Ralph 式），但状态文件按可迁移格式设计；
- 不做 token/费用精算，只用轮数与墙钟做预算；
- 不做 Web UI（v2 再做，v1 只有命令与日志）。

---

## 3. 核心概念

| 术语 | 含义 |
|---|---|
| **mission** | 人类一次授权里给出的长期意图，字符串 |
| **iteration** | loop 的一轮：一个 goal + 它的验收方式 + 结果 |
| **goal** | 交给 DSH 的执行单元，同一时刻只有一个 |
| **round** | goal 内部的一次自动续跑，由 driver 负责 |
| **lease（租约）** | 人类授权的有效期与额度：时间、迭代数 |
| **journal** | 追加式任务日志，崩溃后恢复的唯一依据 |
| **escalation** | 需要人拍板的挂起状态，附原因代码与问题描述 |

---

## 4. 授权模型：租约，不是移交

人类在环有四件事，只有两件可以交给 loop：

| | 内容 | 归属 |
|---|---|---|
| 授权 | 该不该做、做到什么程度 | 人类一次授予，形成**租约** |
| 监督与续跑 | 跑偏拉回、完成接续、崩了收敛 | **委托给 goal-loop** |
| 判定 | 做完了吗、算不算成功 | 交给**可执行判据**；判据给不出的，交还人类 |
| 例外 | 不可逆操作、需要取舍的分叉 | **必须升级回人类** |

租约的四个性质，缺一不可：

1. **有界**：`--until`、`--max-iterations`、`--max-wall-clock`。到期自动 `expired`，不续。
2. **可审计**：每轮的 goal、验收输出、规划理由、停止原因全部落盘。
3. **可撤销**：`/goal-loop stop` 随时断链，且 loop 不得吞掉该命令。
4. **确定性**：同样的观测必须得出同样的决定（`decide()` 为纯函数），使"会不会跑飞"可用测试证明，而不靠跑一夜观察。

### 4.1 为什么必须绕过工具层

`dsh-tool-goal` 要求 `create_goal`/`resume` 出现在**顶层人类回合**中，自动回合会被拒绝。因此 loop 只能调用服务层 `ctx.goals.create()`——服务层不校验授权来源，`create` 直接以 `armed` 提交。

这意味着 **loop 自己承担了授权检查的责任**。它的合法性来源只有一个：`/goal-loop start` 这条人类命令。代码里必须把这一点写成显式约束：**没有活动租约时，任何自动 create/resume 都是 bug。**

---

## 5. 运行机制：事件驱动的收敛器

不做"完成 → 规划 → 建目标"的链式回调（链在异常路径上必断）。做成幂等收敛：

```
agent 进入 idle ─┐
goal/changed ────┤
插件加载 ────────┼──► tick(agent)  单飞、串行、幂等
命令触发 ────────┘        │
                          ├─ 读 observed = goals.get(agent) + 租约 + 预算 + journal
                          ├─ action = decide(observed)          ← 纯函数，无副作用
                          └─ 执行 action（create/resume/clear/verify/plan/escalate/stop）
```

**tick 的幂等性要求**：任何时刻重复 tick 不得产生第二个 goal、不得重复记一轮账。实现上用 per-agent 单飞队列（参考 driver 的 `requestDrive`），执行前重读 revision。

### 5.1 触发点

| 事件 | 用途 |
|---|---|
| `agent/status`（idle） | 主触发点：每次收敛机会 |
| `goal/changed` | phase 变化立即收敛（含 complete/blocked） |
| `session/event` → `turn/end` | 记录 `reason`（尤其 `max-tokens`）与验收证据 |
| 插件加载 | 崩溃/重启后的首次收敛 |
| `/goal-loop` 命令 | 人类显式推进（start/stop/resume/next） |

### 5.2 让位规则（不得与人类抢）

tick 在以下情况直接返回，不做任何变更：

- 有排队中的人类输入（inbox `nextTurn` 有本轮之外的消息）；
- 当前回合由人类发起（`ctx.agents.currentInitiator()` 指向人类而非本 agent 的自动回合）；
- loop 状态不是 `running`；
- 当前 goal 不是本 loop 建立的（见 §6.3 认领）。

---

## 6. 状态机

### 6.1 loop 状态

```
        /goal-loop start
idle ───────────────────► running ◄──── /goal-loop resume
 ▲                          │  ▲
 │                          │  └── escalated（人答复后恢复）
 │  /goal-loop stop         ├──► paused（预算耗尽 / 异常 / 收回授权）
 └──────────────────────────┼──► escalated（需要人拍板）
                            └──► done（mission 达成）/ expired（租约到期）
```

`idle | running | paused | escalated | done | expired`，全部持久化。

### 6.2 iteration 状态

`running | succeeded | failed | abandoned`。一轮的生命周期严格是：

```
规划 → 落盘(iteration=running) → goals.create → 执行 → turn/end
   → 验收 → 落盘(结果+证据) → decide 下一步
```

### 6.3 认领（adoption）

loop 维护 `goalId → iteration` 映射。启动时若槽位已有 goal，则**认领**为当前轮（人类手动起的 goal 也算）。认领不到的 goal 一律视为"人类在管"，loop 让位并在日志里说明。

---

## 7. 决策表（`decide()` 的全部输入输出）

`decide()` 是纯函数，输入全部是普通数据，输出一个动作。这是整个插件唯一需要想清楚的部分，也是单元测试的主要对象。

输入：

```ts
interface DecisionInput {
  now: number
  loop: { status, lease: { until, maxIterations, startedAt }, iterationsStarted,
          consecutiveFailures, consecutiveNoProgress, lastIteration?: IterationSummary }
  goal: null | { id, revision, phase, activation, roundsStarted, maxGoalRounds }
  ownsGoal: boolean          // goal 是否属于本 loop 的 iteration
  lastTurnReason: null | 'max-tokens' | 'aborted' | 'completed'
  humanCompeting: boolean
  verified: null | 'pass' | 'fail' | 'manual'   // 当前 complete 目标的验收结果（由 verify 步骤填）
}
```

输出：`noop | plan | create(objective, acceptance) | resume | clearAndPlan | verify | escalate(reason, question) | stop(reason)`。

主决策顺序（先算全局闸门，再看 goal）：

| # | 条件 | 动作 |
|---|---|---|
| 0 | `humanCompeting` | `noop`（让位，只记日志） |
| 1 | 租约到期 / 迭代数用尽 / 连续失败超限 / 连续无进展超限 | `stop(原因)` |
| 2 | `goal === null` 且存在待规划的已关闭 iteration | `plan` → `create` |
| 3 | `goal === null` 且无待规划 iteration | `escalate('orphaned-goal')` |
| 4 | `goal !== null` 且 `!ownsGoal` | `noop`（人类的目标，任何 phase 都让位） |
| 5 | `phase=active, armed` | `noop`（正在跑） |
| 6 | `phase=active, disarmed`，`roundsStarted >= cap` | `escalate('round-limit')`（driver 即将 block） |
| 7 | `phase=active, disarmed`，`lastTurnReason=max-tokens` | `escalate('context-saturated')`——**不自动 resume**，因为重试只会再次撞满上下文 |
| 8 | `phase=active, disarmed`，重启后首次收敛 | `autoResumeOnRestart ? resume : escalate('restart')`（默认 escalate） |
| 9 | `phase=active, disarmed`，其它（agent/error、驱动重载） | `escalate('stalled', <具体原因>)` |
| 10 | `phase=paused` | `noop`（人类停的，或取消留下的，尊重现场；记日志） |
| 11 | `phase=blocked`，code=`round-limit` | `verified==='pass' ? clearAndPlan : escalate('iteration-exhausted')` |
| 12 | `phase=blocked`，其它 code | `escalate('blocked:' + code)`——**不清空 goal**，保留现场 |
| 13 | `phase=complete`，`verified===null` | `verify`（跑验收，不改 goal） |
| 14 | `phase=complete`，`verified='pass'` | `plan` → `create`（complete 可直接替换，无需 clear） |
| 15 | `phase=complete`，`verified='fail'` 且重试预算未尽 | `plan(retry, 更窄的目标)` |
| 16 | `phase=complete`，`verified='fail'` 且重试预算尽 | `escalate('acceptance-failed')` |
| 17 | `phase=complete`，`verified='manual'` | `escalate('needs-human-verdict')` |

两条硬规则：

- **blocked 基本不清空。** 除了 `round-limit`（预算产物），其它 blocker 都是真实信号，清掉等于毁掉现场。副作用是 goal 槽位被占住，天然阻止 loop 开新目标——这是有意的联锁。
- **不自动重试 provider 类错误。** 重试策略是人的决定，不是 loop 的。

---

## 8. 持久化

### 8.1 位置

工作区下的 `.goal-loop/`：

```
.goal-loop/
  state.json       # 当前状态，原子写（tmp + rename）
  journal.ndjson   # 追加式日志，先 fsync 再继续
```

`state.json` 里带 `sessionId`。启动时：若文件 `status=running` 但对应 session 无 live agent，则收敛为 `paused(orphaned)`，等人确认，**不自行开跑**。

### 8.2 结构

```jsonc
{
  "version": 1,
  "loopId": "loop-...",
  "mission": "把 docs 站点的构建警告清干净",
  "sessionId": "session-...",
  "status": "running",
  "lease": { "startedAt": 0, "until": 0, "maxIterations": 8 },
  "budget": { "iterationsStarted": 2, "roundsStarted": 47,
              "consecutiveFailures": 1, "consecutiveNoProgress": 0 },
  "iterations": [
    { "index": 1, "goalId": "goal-...", "objective": "...",
      "acceptance": { "kind": "command", "command": "pnpm -C site build" },
      "status": "succeeded",
      "evidence": { "exitCode": 0, "tail": "...", "at": 0 },
      "startedAt": 0, "endedAt": 0 }
  ],
  "escalation": { "reasonCode": "restart", "question": "...", "at": 0 },
  "lastDecision": { "at": 0, "kind": "create" }
}
```

### 8.3 落盘顺序（不可颠倒）

```
验收 → 写 iteration 结果 → fsync → 决策 → 写 iteration=intent → fsync → 动 goal
```

**永远先记账，再动目标。** 否则崩在中间会出现"goal 建了但没有记录"或"记录说建了但没建"的幽灵轮次。恢复时以 journal 为准，发现 intent 与现场不符则以现场为准并记一条 `drift`。

---

## 9. 规划器

### 9.1 为什么必须隔离

同一个 agent、同一段上下文里"想下一个目标"，产出的只是第一个目标的换皮，而且会被上一轮的自我评价污染。规划必须是**一次独立推理**：输入是可迁移的外部状态，而不是对话历史。

### 9.2 接口

输入：mission、最近 N 轮 journal 摘要、上次验收输出（截断）、工作区现状（`git status --short`、必要时目录树）。**不传对话历史。**

输出：严格 JSON（schema 校验失败即视为规划失败，不做宽松解析）：

```jsonc
{
  "action": "next" | "retry" | "done" | "give-up",
  "objective": "一句话目标，可被独立执行",
  "acceptance": { "kind": "command", "command": "pnpm test --filter site" },
  "rationale": "为什么这是下一步",
  "remainingWorkGuess": 2
}
```

### 9.3 失败处理

- 生成失败、JSON 不合法、objective 为空 → 重试一次；仍失败 → `escalate('planner-failed')`，不猜。
- `action=done` → `done`，mission 达成，停。
- `action=give-up` → `escalate`，附上它的理由。

---

## 10. 验收

三种形式，越靠前越可信：

| kind | 内容 | 判定 |
|---|---|---|
| `command` | 一条可执行命令 | 退出码 0 = 通过；超时/非零 = 失败；输出尾部入账 |
| `manual` | 无法机械化 | 直接 escalate，等人 |

> `assert` 已并入 `command`：`test -f dist/index.js`、`grep -q …`、`git diff --quiet` 都是 shell 一等公民，
> 再加一套断言 DSL 只会多一套没人写的接口。见 §17 的实现偏差。

规则：

- 验收命令由**插件执行**，不由模型执行，也不由模型汇报结果；
- 命令在超时（默认 10 分钟）与输出上限（默认 8 KiB）内运行，环境与工作区分开记录；
- 不允许验收命令带副作用外的危险操作（不 push、不发布、不删除工作区外内容）。

**验收是"判定权"的落点。** 能机械化就机械化；机械化不了就升级。这条不是优化项，是这个设计成立的前提。

---

## 11. 预算与终止

| 预算 | 默认 | 触发后 |
|---|---|---|
| `maxIterations` | `0`（不设上限；正数才设上限） | `paused(iterations-exhausted)`；为 0 时该闸门关闭 |
| `maxWallClock` | 无（`until: 0`；给数字才设时限） | `expired(lease-timeout)`；为 0 时该闸门关闭 |
| `maxConsecutiveFailures` | 2 | `paused(repeated-failure)` |
| `maxConsecutiveNoProgress` | 3 | `paused(no-progress)` |
| goal 内 `maxGoalRounds` | 沿用 DSH 默认 256 / 规划器建议 | 由决策表 #6、#11 处理 |

不设上限时，剩下的刹车只有：连续失败、连续无进展、规划器 `done` / `give-up`、人类停止。
默认两维都不设上限：循环的终点交给规划器的 `done` / `give-up`，而不是一个拍脑袋的数字。
想设上限随时可以（`--until 2h --iterations 6`，或表单里选）。但要清楚：不设上限时，
边界只剩"连续失败 / 连续无进展"两条，而且后者对不断换目标的规划器几乎不触发。

**无进展**的定义（不靠感觉）：连续若干轮的 `objective` 归一化后相同，或验收输出哈希相同，或 `git diff --stat` 无变化。三者任一命中即计一次。

---

## 12. 可观测与操作面

```
/goal-loop start "mission" [--until 2h] [--max-iterations 8]
/goal-loop status
/goal-loop journal [n]
/goal-loop stop
/goal-loop resume
/goal-loop next "<objective>"     # 人跳过规划，直接给下一轮目标
```

`status` 必须一眼回答四件事：现在第几轮、当前 goal 是什么、预算还剩多少、上次为什么停。

v1 的升级通道（诚实说明其局限）：

- 写入持久状态 + `logger.warn` + `status` 可见；
- **不注入对话消息**（`kind:'user'` 的消息会被模型当指令执行，副作用不可控）；
- 因此 v1 的"喊人"实际上要求人主动查 `status`。这是已知缺陷，v2 用 client UI 的 action card / 通知补齐。**在此之前，不要把 v1 用在真正无人值守的长任务上。**

---

## 13. 安全

- **不可逆动作不走委派通道**：push、发布、对外发送、删除工作区外内容、花钱。规划器若要求这些，`escalate`，不执行。
- **loop 不得修改自己的租约与预算**：额度只能由人类命令或配置文件设定。
- **loop 不得吞掉 `stop`**：停止路径必须是同步、无 await 的开关。
- **作用域声明**：只允许在工作区内读写；状态文件写在工作区内。
- 当前 profile 是 `danger-full-access`，无人值守时风险被放大。实现须提供 `--read-only` 之类的降级选项，或在无验收命令时禁止 `create`。

---

## 14. 包结构与实现计划

### 14.1 结构

```
dsh-goal-loop/
  package.json            # dsh.bundle.patch → cordis.patch.yml
  cordis.patch.yml        # insert: 本插件条目
  README.md
  DESIGN.md               # 本文
  src/
    index.ts              # apply(): 事件接线、单飞 tick、执行动作
    decide.ts             # 纯函数决策表（无依赖、可单测）
    state.ts              # 原子读写、schema 校验、版本迁移
    planner.ts            # 隔离推理 + JSON 校验
    verifier.ts           # 三类验收
    command.ts            # /goal-loop 注册
    types.ts
  test/
    decide.spec.ts        # 决策表逐条覆盖
    state.spec.ts         # 原子性与崩溃恢复
    integration.spec.ts   # 假 agent + 假 goal 服务
```

依赖注入：`inject = ['agents', 'goals', 'sessions', 'commands']`；规划用 `ctx.get('subagents')`（可选，缺失时降级为 `escalate`）。命令注册照 `dsh-command-goal` 的写法（`ctx.commands.register({ definitionId, name, description, input, handler })`），命令名用 `goal-loop`，避免与 `/goal` 冲突。

### 14.2 里程碑

| 版本 | 内容 | 验收标准 |
|---|---|---|
| **v0 续跑** ✅ 已实现 | decide + state + create/resume/stop + 命令；规划一律走 `/goal-loop next`（人给） | 目标完成后能自动接续人手给的下一个目标；重启后收敛到 paused 而非跑飞 |
| **v1 自动规划** ✅ 已实现 | 隔离规划器（`ctx.llm` 一次直调，不带工具与对话历史）+ 严格 JSON + 自动验收 | 无人干预下连续跑满 `maxIterations`；任一轮跑偏则 escalate 而不是继续 |
| **v2 可用性** | client UI 状态卡与通知、journal 聚合、跨 session 执行器、Ralph 式 evaluation | 撤掉"必须查 status"这一缺陷 |
| **v2a 状态条** ✅ 已实现（含 继续/停止 按钮，走 `POST /goal-loop/status`） | `client.js` 挂 `conversation.input.dock`（与 `/goal` 同一个槽位，order 15：Todo 0 → Goal 10 → **Loop 15** → Queue 20），沿用 GoalBar 的 36px 卡片几何；数据走认证过的 `GET /goal-loop/status?session=…`，3 秒轮询 | composer 上方出现一行状态；无 loop 时不渲染 |
| **v2b 通知** | 升级时主动提示（需要状态条做载体） | 不在屏幕前也能被叫到 |

**先做 v0 的理由**：续跑的正确性（不重复建 goal、不与人类抢、崩溃可恢复）是全部价值的地基，而它与"自动规划"完全解耦。规划是锦上添花，接续是命门。

---

## 15. 已核实的运行时事实

| 事实 | 出处 |
|---|---|
| `create()` 提交即 `armed`，无需额外 resume | `dsh-goal/src/index.ts` `create()` |
| 只有 `complete` 的 goal 可被直接替换，其余需先 `clear` | 同上，`GOAL_ALREADY_EXISTS` |
| `agent/created` 时 activation 被置为 `disarmed`；activation 从不持久化 | `dsh-goal/src/index.ts` `[Service.init]` |
| `resume()` 服务层不校验授权来源（授权检查在 tool 层） | `dsh-goal/src/index.ts` `resume()` |
| driver 在 max-tokens / `disposed` / `agent/error` 时只 disarm，不改 phase | `dsh-goal-round-driver/src/index.ts` |
| driver 在轮数用尽时写 `blocked/round-limit` | 同上 |
| `goal/changed` 携带 `operation` 与完整 `goal` 快照，agent 作用域分发 | `dsh-goal/src/domain.ts` |
| 人类 `/goal` 命令已存在，`/goal <objective>` 也会 armed | `dsh-command-goal/src/index.ts` |

## 16. 待验证 / 待决定

1. ~~状态文件落点~~ → 已解决：`ctx.workingDirectory.get(session)`（可选注入，缺失时退回 `session.header.cwd`，再退回 `process.cwd()`）。
2. 规划所用 subagent 的创建与结果获取 API，以及它在无 goal 的独立 session 中的行为（v1）。
3. ~~命令 handler 能否在 agent 无 turn 的情况下触发~~ → 已解决：idle 时可触发，`next` 在 agent 忙碌时明确拒绝。
4. ~~`agent/status` 是否补发初值~~ → 不需要：插件加载时不做收敛，只处理“发现 running 就 paused(restart)”，其余等事件。
5. 重启策略默认值：`escalate('restart')` 还是可配 `autoResumeOnRestart`。v0 固定前者。
6. session 恢复后 `sessionId` 是否稳定：v0 假定稳定，并按 `sessionId` 把 loop 绑定到单一 session（跨 session 只观察、不操作）。

## 16.1 状态条的数据通路

不引入 session projection，也不做 typert Remote：宿主注册一条**认证的** JSON 路由
`GET /goal-loop/status?session=<id>`（Web server 默认 `auth: required`，浏览器自带凭据），
client 半用 `conversation.composer.dock` 的 session 标准 props 拿到 `sessionId`，每 3 秒轮询。

- 代价：轮询而非推送，最坏 3 秒延迟；读取的是宿主内存里的 loop 记录，不产生新的持久状态。
- 收益：没有 projection 单元、没有 schema 生成、没有 RPC 编解码，client 半只有 React 一个依赖。
- 归属：路由只服务活着的 agent；会话关掉后返回 `active: false`。
- 写操作：同一路由收 `POST`（`content-type: application/json`，body ≤ 8 KiB），只接受 `resume` / `stop` 两个动作，
  复用命令层同一份实现（`resumeLoop` / `stopLoop`），因此 UI 与 `/goal-loop` 的语义不会分叉。
  跨站请求带不上 JSON 预检，加上 Web server 默认鉴权，按钮不会变成 CSRF 面。
  另有 `clear`：只允许非 `running` 的记录，删掉快照但保留 journal，卡片随之消失。
- 外观：按钮抄 GoalBar 的 `.iconBtn`——28×28 圆形、14px 描边图标、悬停 `--dsw-alias-interactive-bg-hover`、
  禁用 `opacity .4`；文案色 `--dsw-alias-label-primary-dimmed`、错误色 `--dsw-alias-state-error-primary`。
  纯 JS 客户端没有 CSS module，悬停用 React 状态实现。
- 交互：启动靠表单（`conversation.input.left` 的触发按钮 + 卡片栈里的表单），
  升级时卡片就地展开「交入下一个目标」一行（铅笔按钮），不必再回命令行。
  卡片正文显示**当前目标**而不是 `active/armed` 这类内部状态，诊断信息挪进 tooltip。
- 运行中编辑：`POST` 的 `update` 动作改 `mission`、当前迭代的 `acceptance`、`lease.until`（"再给 N 分钟"）、
  `maxIterations`；空编辑拒绝。字段归属是刻意的——**目标文本属于 goal，循环旋钮属于 loop**，
  避免与 Goal 卡片的 inline editor 抢同一个 CAS 字段。
- 外观：与 `dsh-client-ui-goal` 同槽位、同卡片几何（`--dsh-composer-*` 计算宽度、`--dsw-specific-menu` 底、`--dsw-elevation-panel` 阴影、`--dsw-radius-md` 圆角、36px 高、13/24 字），
  使 Todo / Goal / Goal loop / Queue 四张卡读作一族。第一版误挂在 `conversation.composer.dock`，那是输入框内部的 dock 区，不是卡片栈。

## 17. v0 实现状态与偏差

| 项 | 设计 | 实现 |
|---|---|---|
| 停止 | 写 `paused` + 原因 | 同；另加 `stop.reasonCode`（`human-stop` / `lease-timeout` / `iterations-exhausted` / `repeated-failure` / `no-progress`） |
| 人工停止 | 断链 | `/goal-loop stop` 只 `disarm`，不动 durable phase，避免污染 goal 语义 |
| 验收 | 插件执行 | 同；`exec` 带 10 min 超时、4 MiB 缓冲、8 KiB 证据尾部 |
| 规划 | v1 | 已实现：`src/planner.js` 用 `ctx.llm.prepareCall` + 单条 user 消息，输出严格 JSON；失败/不可用一律 `escalated/planner-failed` 或 `awaiting-next-objective`，绝不猜。`/goal-loop plan` 可在不落单的情况下预览 |
| 会话归属 | 未定义 | 新增：loop 记录带 `sessionId`，跨 session 只观察不操作 |
| 重启 | `paused(restart)` | 同；插件重载也按重启处理，防止热重载把正在跑的任务打断后自行续跑 |
| 预算 | 决策表开头统一判定 | 迭代关闭时计数器才前进，所以 `planNext` 在规划前**重新执行一次预算闸门**，否则会多开一张单 |
| 验收 | `command` / `assert` / `manual` | `assert` 并入 `command`；实际只有两种，少一套没人写的 DSL |
| 规划请求 | 未规定 | `maxTokens` 必须放进 `prepareCall` 的 config：服务端会拒绝与已解析 config 不一致的 stream |
| 账本归属 | 未规定 | 每条 journal 记录都带 `loopId`，缺失即拒绝写入；`start` 开出的第一单也补一条 `create`，使 `start/create/verify/stop` 四类记录在任意入口下都齐全 |
| 验收自查 | 未规定 | `src/acceptance.js` 判定验收命令是否可能掩盖失败（管道接 `tail`/`grep`/`wc` 等、`|| true`），结论随状态 payload 返回并显示在卡片上；命令照常执行，但它的 `pass` 不再被当证据 |
| 账本文档 | 未规定 | README 的「账本格式」一节由 `test/docs.test.js` 守着：字段表、`kind` 表与 JSON 契约三者必须一致，实际写入的字段既不能多也不能少；`damagedLines` / `legacyLoopId` / `order` 三条行为描述会被逐条断言 |
| 轨迹重放 | v2 才提"journal 聚合" | `src/trace.js`：`traceLoop(entries, loopId)` 纯函数重放，输出有序 `timeline`、逐轮迭代（`closed` / `verification` / `evidence`），无 `stop` 也没有 `done` 的轨迹标记为 `unfinished`；孤儿 `verify` 不凭空造迭代；缺失 `loopId` 与 `null` 同等对待 |
| 端到端测试 | 未规定 | `test/e2e.test.js` 用子进程跑 `testkit/cycle-driver.js`：进程内建的是插件入口 + 命令处理器 + 真实文件系统，DSH 服务仍是测试替身——本仓库没有可执行 CLI，所谓"真 CLI"无从谈起 |
| 重放文档 | 未规定 | README 的「轨迹重放」一节同样由 `test/docs.test.js` 守着：字段集合与 `traceLoop` 返回值逐字段比对，未完成规则、收尾 `kind`、legacy 分组三条语义各有一条断言 |
| 账本读取 | 未规定 | `readJournal()` 的契约：顺序 = 文件顺序；非 JSON 对象的行计入 `damaged` 并跳过（不抛）；没有 `loopId` 的历史记录保留为 `loopId: null`，**不**重新归属；追加前若末尾缺换行先补一个，避免崩溃留下的半行吞掉下一条 |

测试：`node --test`，38 项，覆盖决策表全部 17 行、状态原子写与校验、规划器提示词与 JSON 契约、
以及真实 `apply()` 的事件接线（跨 session 隔离、自动规划推进、非法规划停机、失败预算与租约上限）。
