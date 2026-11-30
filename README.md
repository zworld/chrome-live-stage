# Chrome Live Stage (`orca-plugin`)

> 在 Orca 侧边小屏实时直播并双向操控真实 Google Chrome——集成 **18 工具全 Agent MCP 桥接**、**`@eN` 实时元素标注**、**人机无缝接管交还 (`chrome_request_human`)**、**操作录制/回放/Playwright 导出**、**多端视口模拟**、**标签页网格视图**与**隐私模糊遮罩**。

## 实机交互效果

| AI 中文输入 + `@e` 元素标注 | Console / Network 实时排障 |
| :---: | :---: |
| ![AI 中文输入与实时标注](docs/screenshots/demo-1-ai-type-click.png) | ![Console 与 Network 异常监控](docs/screenshots/demo-2-diagnostics.png) |

| iPhone 390×844 移动端视口 | AI 呼叫人工协助 & 一键交还 |
| :---: | :---: |
| ![移动端视口模拟](docs/screenshots/demo-3-mobile-responsive.png) | ![人机接管交还](docs/screenshots/demo-4-human-handoff.png) |

## 安装方式

在安装了 Orca（`>=1.4.276`）的机器上运行：

```bash
orca plugin install zworld/chrome-live-stage
```

或开发模式加载本地目录：

```bash
orca plugin dev load /path/to/chrome-live-stage
```

## 核心特性

- **侧边内嵌实时小屏**：通过原生 Chrome DevTools Protocol (`Page.startScreencast`) 零扩展直连真实 Chrome，支持省流 / 均衡 / 高清三档画质、自适应亮暗主题与实时 FPS 指示。
- **双向实时操控 + 人机无缝接管 (`Cmd+Alt+P`)**：在小屏内直接点击、滚轮、输入中文；AI 遇到登录、扫码或验证码时可调用 `chrome_request_human` 弹出琥珀色协助横幅与桌面通知，你操作完点 **「✅ 交还给 AI」** 后 AI 自动无缝续跑。
- **`@eN` 实时交互元素标注 + AI 动作可视化**：工具栏一键开启 `@e1/@e2…` 编号叠加，Agent 每次点击/输入都会绘制蓝色目标高亮框、光标轨迹、点击波纹与底部毫秒级动作时间线。
- **多端视口模拟**：一键切换 **自适应 / 桌面 (`1440×900`) / 平板 (`820×1180`) / 手机 (`390×844` 触控)**。
- **操作录制、持久化保存、回放与导出**：支持录制小屏操作、保存到 Orca 私有存储、一键带 AI 光标回放，以及一键导出 Playwright `.spec.mjs` / JSON 脚本。
- **⊞ 多标签页网格视图 + 🔒 隐私模糊遮罩 + 📋 一键 AI 排障诊断包**：随时总览切换全部 Chrome 标签页；演示投屏时一键模糊预览；遇到异常一键复制包含 URL、Console 报错与 Network 4xx/5xx（含耗时）的 Markdown 诊断包。
- **内置 18 工具 Streamable HTTP MCP 桥接 (`http://127.0.0.1:19222/mcp`)**：通过 `contributes.mcpServers` 自动暴露给 Orca 里的所有 Agent（Antigravity / Codex / Claude / Cursor 等），含 `chrome_screenshot` 真 PNG 视觉截屏、`chrome_request_human`、`chrome_set_viewport`、`chrome_diagnostics` 等 18 个工具。

## 连接 Chrome 的两种零扩展方式

1. **一键启动持久化登录态 Chrome**：直接在插件小屏点击「🚀 一键启动 Chrome（持久化登录态）」（默认目录 `~/.orca-chrome-stage-profile`，登录一次永久记住）。
2. **免重启直连当前正在用的 Chrome（Chrome 136+）**：在 Chrome 地址栏打开 `chrome://inspect/#remote-debugging` 勾选开启远程调试，插件自动探测 `DevToolsActivePort` 直连。

## 本地验证与测试

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

## License

MIT
