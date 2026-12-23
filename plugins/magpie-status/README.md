# Magpie Status

Alma 状态栏插件：把 Magpie 本地服务的额度、当前线程的 TPS / 用量 / 成本，以及工具权限模式放进输入框下方工具行。

## 功能

- **⚡ TPS**：上一轮 tokens/s；生成中实时轮询流式文本估算（带 `…` 后缀），结束后切回官方 `metadata.usage.tokensPerSecond`
- **用量**：当前激活线程的 token 累计（Input / Output / Cached / Total）+ 成本 + 上下文占用%；点击可打开用量明细弹窗
- **额度**：Magpie 各 provider 剩余额度（最低优先），支持按 provider / 窗口过滤（QuickPick 多选 + 设置里的单选下拉），同时支持 `kind: balance` 的余额型 provider（如 bilibili）
- **权限**：查看 / 切换 `security.autoApproveToolRequests`（自动批准 / 需要询问）
- 4 套布局：`v1 分区卡片` / `v2 进度条` / `v3 极简` / `v4 混合`（v2 弹窗 + v1 悬浮卡片）
- 数字缩写（K/M）与成本小数位可配

## 依赖

本机需要运行 Magpie 本地服务，默认 `http://127.0.0.1:3425`（设置里可改 `Magpie Status: Base Url`）。

## 安装

把这个目录拷到 `~/.config/alma/plugins/magpie-status/`（或 workspace 的 `.alma/plugins/magpie-status/`），然后重启 Alma 或在设置里刷新插件。

## 设置（Settings › Magpie Status）

- `baseUrl` 默认 `http://127.0.0.1:3425`
- `refreshSec` 默认 60
- `maxProviders` 状态栏额度项显示几个 provider
- `alignment` left / right
- `providerFilter` / `windowFilter` 单选下拉过滤
- `layout` v1 分区卡片 / v2 进度条 / v3 极简 / v4 混合
- `decimals` 数字缩写小数位（默认 1）
- `costDecimals` 成本小数位（默认 4）

## 命令

- `magpie-status.magpieStatus.showQuotas` — 额度明细弹窗
- `magpie-status.magpieStatus.showUsage` — 用量弹窗
- `magpie-status.magpieStatus.pickProviders` / `pickWindows` — 多选过滤
- `magpie-status.magpieStatus.togglePermission` — 权限切换
- `magpie-status.magpieStatus.refresh` — 刷新
- `magpie-status.magpieStatus.cycleLayout` — 切换布局

## 权限

`chat:read`, `network:localhost`, `notifications`, `settings:write`
