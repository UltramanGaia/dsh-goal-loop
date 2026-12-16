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

```
/goal-loop start "把这批构建警告清干净" --until 2h --iterations 8
/goal-loop next "修掉 docs 站的 12 条警告" --accept "pnpm -C site build"
/goal-loop next "补上缺失的迁移说明" --accept "pnpm test --filter docs"
/goal-loop plan            # 先看一眼规划器会给出什么，不落单
/goal-loop status
/goal-loop journal 20
/goal-loop stop
```

- `/goal-loop start` 是唯一的人类授权点，形成一份有界租约（时限 + 迭代数）。
- 目标完成时：有 `--accept` 命令就跑它；通过后如果规划器可用，自动开下一个目标，否则等你交入。没命令则直接等你裁决。
- 规划器只看 mission、账本和工作区现状，看不到对话历史；输出必须是严格 JSON，解析失败就停下来，不猜。
- 卡住、失联、上下文撑爆、重启——都收敛成一条明确的“需要你”，而不是静默停住。

## 测试

```
node --test
```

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
