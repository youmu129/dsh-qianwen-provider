# dsh-qianwen-provider

DSH（DeepSeek Harness）插件：为 Web GUI 接入千问 Token Plan（Qianwen Token Plan，OpenAI 兼容端点），并附带用量展示。结构参考 `dsh-aliyun-bailian-provider`，用量数据改经官方 `qianwen` CLI 子进程获取（不走 API 直连）。

## 功能

- **provider 播种（种子权威）**：每次启动把生效配置中的 `qianwen-token-plan` 路由与种子比对，缺失或不一致即覆写进 `llm-pi-ai` 用户设置层——与 Models 页「自定义模型 API」卡片同一条写入路径，按 provider 键合并、只覆写本路由；模型上架 / 规格跟进只需更新种子，重启即自动同步。注意：对该路由的手工编辑（Models 页或用户层文件）会在下次启动被种子还原，要自定义请卸载本插件或禁用其挂载行。模型选择器随即出现 `qwen4-max` / `deepseek-v4.1-flash-1017` / `deepseek-v4-pro-0813` / `glm-5.3`。
- **用量 pill**：会话选用千问模型时，输入卡片下方显示用量 pill——摘要为 Token 配额已用百分比（≥90% 标红，胶囊只展示 5h / 周 / 月窗口段），点击弹出面板查看个人信用窗口（每周 / 月度）与团队席位配额的明细、进度条与重置时间。MCP 工具次数额度（harnessAllowances）非 Token 配额，不展示。数据来自命令行 `qianwen subscription tokenplan status --format json`（插件派生 CLI 子进程，登录态由 CLI 自行管理，插件不经手凭证）。

## 用法

```powershell
dsh plugin --profile web add https://github.com/youmu129/dsh-qianwen-provider
```

1. 配置凭证：
   - 推理 key：在设置页录入，或设置环境变量 `QIANWEN_API_KEY`；
   - 用量查询：安装官方 CLI（`npm i -g @qianwenai/qianwen-cli`）并执行 `qianwen login`；
2. 重启 `dsh web`，选用千问模型即见 pill；未安装 CLI 或未登录时 pill 显示「未登录」并给出指引。

可选设置（覆盖 schema 默认值）：`usage.cliPath`（空 = PATH 上的 `qianwen`）、`usage.pollIntervalMs`（默认 0，关闭自动轮询，以手动刷新为主）、`usage.requestTimeoutMs`（默认 30000，CLI 子进程超时）。

## 开发

```powershell
pnpm install
pnpm run build
pnpm test
```

## 状态

首版：播种 + CLI 用量 pill 已实现，32 项单测全绿；CLI 取数已经线上实测（2026-11-28，`@qianwenai/qianwen-cli` 1.12.0，Standard 套餐月度信用窗口正确归一）。已 link 安装进 web profile 并经重挂载生效：播种已落盘用户层（Models 页可见 Qianwen Token Plan 四模型），选用千问模型即见 pill；浏览器页面刷新后加载最新 client 产物。

> API Key 只存放于 DSH 凭证机制或 `apiKeyEnv` 引用的环境变量；CLI 登录态由 `qianwen` CLI 自行持久化，插件不经手存储凭证。凭证不入库、不写入日志与文档。
