# Chrome Live Stage (Orca Plugin)

在 Orca 侧边小屏实时直播并双向操控真实 Google Chrome，支持全 Agent 共用的内置 MCP 控制桥。

## 核心能力（对标并超越 Codex 浏览器体验）

- **侧边内嵌实时小屏**：通过 Chrome DevTools Protocol (`Page.startScreencast`) 零扩展直连真实 Chrome，支持省流 / 均衡 / 高清三档画质。
- **双向实时操控 + 人工接管开关 (`Cmd+Alt+P`)**：在小屏里直接点击、滚动、中英文输入、切换标签页；遇到登录或验证码一键暂停 AI，完成后一键恢复。
- **AI 动作可视化**：Agent 点击、输入、滚动、导航时，小屏实时播放 AI 蓝色光标、点击波纹、浮动操作提示与底部时间线。
- **内置 Streamable HTTP MCP 桥接 (`http://127.0.0.1:19222/mcp`)**：通过 `contributes.mcpServers` 自动向 Orca 里的所有 Agent（Antigravity / Codex / Claude / Cursor 等）暴露 14 个 Chrome 操控与诊断工具。
- **开发者调试抽屉**：实时汇聚浏览器 Console 报错、Network 4xx/5xx 失败请求、元素选择器检查与高清 PNG 截图保存。
- **零扩展连接方式**：
  1. 一键启动带持久化登录态的 Chrome（默认 `~/.orca-chrome-stage-profile`）；
  2. 或在已有 Chrome 打开 `chrome://inspect/#remote-debugging` 勾选开启远程调试，免重启自动探测 `DevToolsActivePort` 直连。
