# Chrome Live Stage (`orca-plugin`) — v0.3.0

> 在 Orca 侧边小屏或 **macOS 全局置顶悬浮 PiP 小窗** 实时直播并双向操控真实 Google Chrome。
> 兼具 **Codex 极简流光模式** 与 **Pro 专业排障模式**，提供 **主 Chrome MV3 扩展零重启直连**、**19 工具跨 Agent MCP 桥接**、**`@eN` 实时元素标注**、**人机无缝接管交还 (`chrome_request_human`)**、**操作录制 / Playwright 导出**与**多端视口模拟**。

## 实机交互效果（v0.3.0）

| Codex 极简流光模式 + `@e` 标注 | Codex 模式人机接管与一键交还 |
| :---: | :---: |
| ![Codex 极简模式](docs/screenshots/v3-1-codex-minimal.png) | ![Codex 人机交还](docs/screenshots/v3-2-codex-handoff.png) |

| macOS 全局置顶悬浮 PiP 小窗 | Pro 专业模式（DevTools / 录制 / MCP） |
| :---: | :---: |
| ![macOS 悬浮 PiP 小窗](docs/screenshots/v3-4-macos-pip.png) | ![Pro 专业排障模式](docs/screenshots/v3-3-pro-mode.png) |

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

- **Codex 极简流光模式 ↔ Pro 专业模式一键切换**：
  - 默认进入 **Codex 极简模式**：精简顶部单行栏（连接状态 + 页面标题 + `🪟 悬浮` / `🛠 专业`）、圆角悬浮画面卡片（AI 忙碌时呈现蓝青紫流光渐变边框，人工接管时切换为琥珀色边框）、底部深色磨砂胶囊（状态指示、`@e` 标注、`✋ 接管 / ✅ 交还 AI`）。
  - 点击右上角 **`🛠 专业`** 秒切完整开发者工具栏与底部抽屉（动作时间线、Console 报错、Network 4xx/5xx、录制回放、MCP / 扩展管理），点击 **`✨ 极简`** 随时回到极简态。
- **macOS 原生全局置顶悬浮 PiP 小窗 (`🪟 悬浮` / `chrome_open_pip`)**：
  - 由 `native/macos-pip/main.swift` 编译的原生 `NSPanel`（`.floating` + `.nonactivatingPanel` + `.canJoinAllSpaces`），浮于所有桌面空间与全屏应用之上，不抢焦点。
  - 通过本地 `ws://127.0.0.1:19222/pip` 实时同步 Chrome 画面与 AI 光标，并支持在悬浮小窗里直接点击、滚轮、中文输入与一键接管 / 交还 AI。
- **主 Chrome MV3 伴生扩展零重启直连 (`chrome-extension/`)**：
  - 无需命令行参数、无需重启正在用的主力 Chrome，全部登录态、Cookie 与插件原样保留。
  - 扩展通过 `chrome.debugger` + `ws://127.0.0.1:19222/ext` 将标签页与 CDP 通道桥接到 Orca 插件，与端口模式无缝统一。
- **双向实时操控 + 人机无缝接管 (`Cmd+Alt+P`)**：
  - 支持直接点击、滚轮、中文 IME 组合输入；AI 遇到登录、扫码或验证码时可调用 `chrome_request_human` 触发琥珀色协助横幅与系统通知，人工操作完毕点 **「✅ 交还 AI」** 即可无缝继续。
- **`@eN` 实时元素标注 + 多标签页并发定向 (`tabId`)**：
  - 工具栏或胶囊一键开启 `@e1/@e2…` 编号叠加；AI 每次操作绘制蓝色目标高亮框、光标轨迹、点击波纹与毫秒级时间线。
  - `chrome_navigate` / `chrome_snapshot` / `chrome_click` / `chrome_type` / `chrome_eval` / `chrome_screenshot` 等核心 MCP 工具支持可选 `tabId` 参数，跨标签页精准操作。
- **录制 / 回放 / Playwright 导出 + 多端视口 + 排障诊断包**：
  - 支持自适应 / 桌面 (`1440×900`) / 平板 (`820×1180`) / 手机 (`390×844`) 视口模拟、多标签页网格视图、演示投屏隐私模糊遮罩、录制保存与导出 Playwright `.spec.mjs`，以及一键复制包含 URL / Console / Network 异常的 Markdown 诊断包。
- **内置 19 工具 Streamable HTTP MCP 桥接 (`http://127.0.0.1:19222/mcp`)**：
  - 通过 `contributes.mcpServers` 自动暴露给 Orca 中的所有 Agent（Antigravity / Codex / Claude / Cursor 等），支持 `chrome_open_pip`、`chrome_screenshot`（真 PNG）、`chrome_request_human`、`chrome_set_viewport`、`chrome_diagnostics` 等 19 个工具。

## 连接真实 Chrome 的三种方式

1. **方式一：主 Chrome 扩展免重启直连（最推荐，保留你主浏览器全部登录态）**
   - 在插件的 `Pro → MCP / 扩展` 标签页点击 **「复制目录」**（或使用本仓库下的 `chrome-extension/` 目录）。
   - 打开你日常用的 Google Chrome，地址栏输入 `chrome://extensions`，开启右上角 **「开发者模式」**。
   - 点击 **「加载已解压的扩展程序」** 并选中 `chrome-extension/` 文件夹——扩展会自动连上 `ws://127.0.0.1:19222/ext`，插件左上角状态变为 `● 主Chrome扩展`。
2. **方式二：一键启动持久化登录态 Chrome**
   - 在插件小屏点击 **「🚀 一键启动 Chrome（持久化登录态）」**（默认独立配置目录 `~/.orca-chrome-stage-profile`，登录一次永久记住）。
3. **方式三：Chrome 136+ 免重启远程调试**
   - 在 Chrome 地址栏打开 `chrome://inspect/#remote-debugging` 勾选开启远程调试，插件自动探测 `DevToolsActivePort` 直连。

## 本地验证与测试

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

## License

MIT
