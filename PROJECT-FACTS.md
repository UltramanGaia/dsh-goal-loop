# 项目事实

给规划器看的、从 diff 里看不出来的结构性事实。改仓库结构时同步更新这份文件。

## 形态

- 这是一个 **DSH 插件 bundle**，不是可执行程序：`package.json` 没有 `bin`，
  没有 `bin/` 目录，也没有命令行入口。任何"用真实 CLI 跑一遍"的目标都不可能达成。
- 宿主半是 `src/index.js` 的 `apply(ctx)`；浏览器半是根目录的 `client.js`。
- 它只活在 DSH 宿主进程里，测试用 `testkit/harness.js` 模拟宿主服务。

## 命令

- 全量测试：`node --test`
- 单个文件：`node --test test/xxx.test.js`
- **不存在** `node --test test/`：Node 会把目录参数当模块路径解析，报 `MODULE_NOT_FOUND` 并以非零退出。

## 验收命令的约束

- 必须在不达标时以非零退出。
- 不要接 `| tail` / `| head` / `| grep`：管道会把退出码换成最后一段的，测试全红也算"通过"。
- 不要用 `&&` 串联两条会互相掩盖的命令。
