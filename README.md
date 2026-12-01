# Chrome Live Stage (`orca-plugin`) — v0.3.0

> 在 Orca 侧边小屏或 **macOS 全局置顶可拖拽悬浮 PiP 小窗** 实时直播并双向操控真实 Google Chrome。
> 兼具 **Codex 极简流光与多 Tab 小窗墙** 与 **Pro 专业排障模式**，只展示 AI 正在操作的标签页、操作完毕自动收起小窗（保留真实浏览器标签页），提供 **双击跳转真实 Chrome**、**主 Chrome MV3 扩展零重启直连** 与 **22 工具跨 Agent MCP 桥接**。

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

- **只展示 AI 操作中的浏览器窗口 + 操作完毕自动收起小窗**：
  - 闲置时零无关标签页干扰、自动暂停推流（0% 空闲 CPU）。
  - AI 开始操作浏览器时自动弹出小窗并仅展示正在操作的标签页（操作 2+ 个 Tab 时自动呈现 Codex 风格多标签小窗轨/平铺墙）；AI 操作完毕后自动倒计时收起小窗（也可点 **`📌 固定`** 保持常驻，或调用 `chrome_finish_session` 立即关闭），真实 Chrome 标签页保留不关。
- **macOS 原生全局置顶可拖拽悬浮 PiP 小窗 (`🪟 悬浮` / `chrome_open_pip`)**：
  - 由 `native/macos-pip/main.swift` 编译的原生 `NSPanel`（`.floating` + `.nonactivatingPanel` + `.canJoinAllSpaces`），通过 macOS WindowServer `panel.performDrag(with:)` 实现原生丝滑跨屏拖拽，支持 `⤢` 放大/还原尺寸、顶部标题栏与观看态拖拽挪动、**双击画面或点击 `↗ 跳转` 直达真实 Chrome 对应标签页**。
- **Codex 极简流光模式 ↔ Pro 专业模式一键切换 + 高性能渲染**：
  - 采用 `requestAnimationFrame` 帧合并、原地 DOM 局部更新（零 `innerHTML` 闪烁）、首帧快速抓取与紧凑 JPEG 推流（约 18fps），交互丝滑低延迟。
  - 点击右上角 **`🛠 专业`** 秒切完整开发者工具栏与底部抽屉（动作时间线、Console 报错、Network 4xx/5xx、录制回放、MCP / 扩展管理），点击 **`✨ 极简`** 随时回到极简态。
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
- **内置 22 工具 Streamable HTTP MCP 桥接 (`http://127.0.0.1:19222/mcp`)**：
  - 通过 `contributes.mcpServers` 自动暴露给 Orca 中的所有 Agent（Antigravity / Codex / Claude / Cursor 等），支持 `chrome_open_pip`、`chrome_focus_tab`、`chrome_close_tab`、`chrome_finish_session`、`chrome_screenshot`（真 PNG）、`chrome_request_human`、`chrome_set_viewport`、`chrome_diagnostics` 等 22 个工具。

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
