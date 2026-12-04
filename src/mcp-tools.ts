import type { McpToolDef } from './mcp-server'

export const MCP_SERVER_INSTRUCTIONS =
  'Chrome Live Stage (chrome-live-stage / chrome_live_stage / mcp__chrome_live_stage) controls the user\'s real logged-in Google Chrome browser in Orca with a live macOS floating PiP stage and parallel multi-tab task groups. ' +
  'Use chrome_status, chrome_list_profiles, chrome_connect, chrome_list_tabs, chrome_new_tab, chrome_navigate, chrome_snapshot, chrome_screenshot, chrome_click, chrome_type, chrome_press_key, chrome_scroll, chrome_wait, chrome_eval, chrome_close_tab, chrome_switch_tab, chrome_focus_tab, chrome_diagnostics, chrome_request_human, and always call chrome_finish_session when done.'

export const MCP_TOOLS: McpToolDef[] = [
  {
    name: 'chrome_status',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] Get Chrome browser connection status, active profiles, tabs, PiP floating stage state, parallel activeTasks, busyTabIds, viewport, and error counts. 获取 Chrome Live Stage 连接状态（含主 Chrome 扩展/CDP 模式、当前选中的 Chrome 资料/账号、已连接资料列表、悬浮窗状态、并行任务列表 activeTasks 与忙碌标签页 busyTabIds）、当前视口、活跃标签页、AI 接管状态与错误计数。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'chrome_list_profiles',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] List all local Google Chrome browser profiles and accounts (display name, directory, email, extension online status, active selection). 列出本机所有 Chrome 资料（含显示名、目录名、Google 账号邮箱、是否上次使用、扩展安装/在线状态与当前选中状态），便于按资料名称或目录切换。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'chrome_connect',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] Connect and open the user\'s real logged-in Google Chrome browser (auto-follows active Chrome profile by default, or switches to a named profile/email, optional URL). 连接真实 Chrome：未指定 profile 时自动跟随用户当前正在使用的 Chrome 资料（优先当前前台 Chrome 窗口/最近焦点窗口/上次使用资料），不再自动另开空白未登录 Chrome；指定 profile（如 "Tony"、"Profile 1"、"钟"、"Default" 或邮箱）时稳定落到该资料；传 profile="auto" 恢复自动跟随。',
    inputSchema: {
      type: 'object',
      properties: {
        profile: {
          type: 'string',
          description: 'Optional Chrome profile display name, directory, or email (e.g. "Tony", "Profile 1", "Default", or "auto"). 可选：Chrome 资料显示名、目录名或邮箱；传 "auto" 恢复自动跟随当前窗口'
        },
        port: { type: 'integer' },
        launchIfMissing: { type: 'boolean' },
        url: { type: 'string', description: 'Optional URL to open after connecting. 可选：连接后打开的网址' },
        isolatedProfile: {
          type: 'boolean',
          description: 'Set true only when an isolated blank debug profile is explicitly needed (default false). 仅在明确需要独立空白调试资料目录时设为 true，默认 false'
        },
        task: {
          type: 'string',
          description: 'Short semantic task label (4-10 chars with leading emoji) used as the Chrome Tab Group name and parallel isolation key. 强烈建议传入：当前任务的简短语义名（建议带前置 Emoji，4-10字，如 "🔍 止血表单验证"、"🧪 工作台覆盖率验证"），将作为该任务独立的 Chrome 标签分组名与并行隔离标识'
        },
        sessionId: {
          type: 'string',
          description: 'Optional parallel task isolation session ID (defaults to task). 可选：并行任务隔离 ID（省略时自动以 task 作为隔离键）'
        }
      }
    }
  },
  {
    name: 'chrome_list_tabs',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] List all open browser tabs in real Google Chrome with tab IDs, titles, URLs, and parallel task groups. 列出当前（或指定 profile）真实 Chrome 中所有可操作的网页标签页及各自所属的并行任务分组。',
    inputSchema: {
      type: 'object',
      properties: {
        profile: { type: 'string', description: 'Optional Chrome profile name, directory, or email. 可选：指定 Chrome 资料名、目录名或邮箱' }
      }
    }
  },
  {
    name: 'chrome_switch_tab',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] Switch the live PiP preview stage to a specific Chrome browser tabId without interrupting other parallel background tasks. 将悬浮窗实时直播画面切换到指定 tabId（不会中断其他并行任务在后台标签页的操作）。',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: {
        tabId: { type: 'string' },
        task: { type: 'string', description: 'Optional task label to bind/update on this tab. 可选：绑定/更新该标签页所属任务的简短语义名（带 Emoji，如 "🧪 覆盖率验证"）' },
        sessionId: { type: 'string', description: 'Optional parallel task isolation ID. 可选：并行任务隔离 ID' }
      }
    }
  },
  {
    name: 'chrome_new_tab',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] Open a new browser tab and navigate to a URL in real Google Chrome with its own isolated tabId and Chrome Tab Group for parallel multi-task automation. 在当前（或指定 profile）真实 Chrome 中为当前任务新建独立标签页并并行附加调试。支持多任务同时调用 chrome_new_tab 并各自持有独立 tabId 与 Chrome 标签分组，互不抢占、真正并行操作网页！强烈建议传入 task，并在后续操作带上返回的 tabId（或相同的 task/sessionId）。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to open in the new browser tab. 要在新标签页打开的 URL' },
        profile: { type: 'string', description: 'Optional Chrome profile name, directory, or email. 可选：指定 Chrome 资料名、目录名或邮箱（省略则跟随当前正在使用的 Chrome）' },
        task: { type: 'string', description: 'Recommended short semantic task label with leading emoji for Chrome Tab Group & parallel isolation. 强烈建议传入：当前任务的简短语义名（带前置 Emoji，4-10字），用于独立 Chrome 标签分组命名与并行隔离' },
        sessionId: { type: 'string', description: 'Optional parallel task isolation ID. 可选：并行任务隔离 ID（省略时自动使用 task）' },
        background: { type: 'boolean', description: 'Open and attach tab in background without stealing active PiP view. 可选：true 时在后台新建并附加标签页，不抢占当前悬浮窗观看的标签页' }
      }
    }
  },
  {
    name: 'chrome_close_tab',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] Close a specific browser tab in real Google Chrome and detach its debugger session without affecting other parallel tasks. 关闭真实 Chrome 中指定（或当前任务）网页标签页，并同步释放该标签页调试连接；不影响其他并行任务继续运行。',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional tab ID to close. 可选，要关闭的标签页 ID，默认当前任务或活跃标签页' },
        task: { type: 'string', description: 'Optional task label. 可选：并行任务名' },
        sessionId: { type: 'string', description: 'Optional parallel session ID. 可选：并行任务隔离 ID' }
      }
    }
  },
  {
    name: 'chrome_navigate',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] Open a URL or navigate a Chrome browser tab (goto, back, forward, reload); supports parallel execution across different tabIds. 让指定 tabId（或对应 task/sessionId 的独立标签页）导航到指定 URL，或执行 back / forward / reload。不同 tabId 支持真正并行执行。',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Target browser tab ID for parallel execution. 推荐在并行场景传入：目标标签页 ID（不抢占其他任务的标签页）' },
        profile: { type: 'string', description: 'Optional Chrome profile name, directory, or email. 可选：指定 Chrome 资料名、目录名或邮箱' },
        task: { type: 'string', description: 'Recommended task label with leading emoji for Chrome Tab Group routing. 强烈建议传入：当前任务的简短语义名（带前置 Emoji，4-10字），用于独立标签分组与并行路由' },
        sessionId: { type: 'string', description: 'Optional parallel session ID. 可选：并行任务隔离 ID' },
        url: { type: 'string', description: 'Target webpage URL to open/navigate. 目标网址' },
        action: { type: 'string', enum: ['goto', 'back', 'forward', 'reload'] }
      }
    }
  },
  {
    name: 'chrome_snapshot',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] Capture a DOM accessibility snapshot of a Chrome browser tab with interactive element refs (@e1, @e2...) and readable page text summary (supports Shadow DOM and same-origin iframes). 读取指定 tabId（或对应 task/sessionId）页面可视化交互元素清单（@e1, @e2...，各标签页独立引用，支持开放 Shadow DOM 与同源 iframe）与页面文本摘要。',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Target tab ID. 推荐在并行场景传入：目标标签页 ID' },
        task: { type: 'string', description: 'Optional task label. 可选：并行任务名' },
        sessionId: { type: 'string', description: 'Optional parallel session ID. 可选：并行任务隔离 ID' },
        maxElements: { type: 'integer' }
      }
    }
  },
  {
    name: 'chrome_screenshot',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] Take a high-resolution PNG screenshot of a real Chrome browser tab and return it as an MCP image. 截取指定 tabId（或当前）真实 Chrome 页面高清 PNG 并作为 MCP image 返回（视觉模型可直接看图）。',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Target tab ID. 推荐在并行场景传入：目标标签页 ID' },
        task: { type: 'string', description: 'Optional task label. 可选：并行任务名' },
        sessionId: { type: 'string', description: 'Optional parallel session ID. 可选：并行任务隔离 ID' }
      }
    }
  },
  {
    name: 'chrome_click',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] Click an element on a Chrome browser page by @eN ref, CSS selector, or (x, y) coordinates; supports parallel execution across tabs. 在指定 tabId 真实 Chrome 页面点击元素（支持 @eN、CSS selector 或 x/y）。不同 tabId 完全并行执行互不干扰。',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Target tab ID. 推荐在并行场景传入：目标标签页 ID' },
        task: { type: 'string', description: 'Optional task label. 可选：并行任务名' },
        sessionId: { type: 'string', description: 'Optional parallel session ID. 可选：并行任务隔离 ID' },
        ref: { type: 'string' },
        selector: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
        doubleClick: { type: 'boolean' }
      }
    }
  },
  {
    name: 'chrome_type',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] Type or fill text into an input field on a Chrome browser page (supports Unicode/Chinese, Shadow DOM, React/Vue clear, password masking, optional Enter submit). 向指定 tabId 页面的输入框输入文本（支持中文、Shadow DOM / 同源 iframe、React/Vue 清空与密码自动脱敏），可选回车提交。不同 tabId 可并行输入。',
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        tabId: { type: 'string', description: 'Target tab ID. 推荐在并行场景传入：目标标签页 ID' },
        task: { type: 'string', description: 'Optional task label. 可选：并行任务名' },
        sessionId: { type: 'string', description: 'Optional parallel session ID. 可选：并行任务隔离 ID' },
        ref: { type: 'string' },
        selector: { type: 'string' },
        text: { type: 'string' },
        clear: { type: 'boolean' },
        submit: { type: 'boolean' }
      }
    }
  },
  {
    name: 'chrome_press_key',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] Press a keyboard key (Enter, Escape, Tab, ArrowDown, Backspace, etc.) in a Chrome browser tab. 在指定 tabId（或当前）页面焦点按下按键，例如 Enter、Escape、Tab、ArrowDown、Backspace。',
    inputSchema: {
      type: 'object',
      required: ['key'],
      properties: {
        tabId: { type: 'string', description: 'Optional target tab ID. 可选：目标标签页 ID' },
        task: { type: 'string', description: 'Optional task label. 可选：并行任务名' },
        sessionId: { type: 'string', description: 'Optional parallel session ID. 可选：并行任务隔离 ID' },
        key: { type: 'string' }
      }
    }
  },
  {
    name: 'chrome_scroll',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] Scroll a Chrome browser webpage vertically or horizontally (deltaY > 0 scrolls down, deltaY < 0 scrolls up). 滚动指定 tabId（或当前）页面（deltaY > 0 向下滚动，deltaY < 0 向上滚动）。',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional target tab ID. 可选：目标标签页 ID' },
        task: { type: 'string', description: 'Optional task label. 可选：并行任务名' },
        sessionId: { type: 'string', description: 'Optional parallel session ID. 可选：并行任务隔离 ID' },
        deltaY: { type: 'number' },
        deltaX: { type: 'number' }
      }
    }
  },
  {
    name: 'chrome_wait',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] Wait for text, a CSS selector, or a fixed timeout on a Chrome browser tab without blocking other parallel tabs. 在指定 tabId 页面等待出现指定文本或 CSS 选择器，或等待固定毫秒数（等待期间不会阻塞其他并行标签页的操作）。',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional target tab ID. 可选：目标标签页 ID' },
        task: { type: 'string', description: 'Optional task label. 可选：并行任务名' },
        sessionId: { type: 'string', description: 'Optional parallel session ID. 可选：并行任务隔离 ID' },
        text: { type: 'string' },
        selector: { type: 'string' },
        timeoutMs: { type: 'integer' }
      }
    }
  },
  {
    name: 'chrome_eval',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] Evaluate a JavaScript expression in a Chrome browser tab page context and return the JSON result. 在指定 tabId（或当前）页面上下文执行一段 JavaScript 并返回 JSON 结果。不同 tabId 完全并行执行。',
    inputSchema: {
      type: 'object',
      required: ['expression'],
      properties: {
        tabId: { type: 'string', description: 'Target tab ID. 推荐在并行场景传入：目标标签页 ID' },
        task: { type: 'string', description: 'Optional task label. 可选：并行任务名' },
        sessionId: { type: 'string', description: 'Optional parallel session ID. 可选：并行任务隔离 ID' },
        expression: { type: 'string' }
      }
    }
  },
  {
    name: 'chrome_set_viewport',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] Switch Chrome browser tab viewport emulation mode (auto, desktop, tablet, mobile iPhone 390x844). 切换指定 tabId（或当前）Chrome 视口模拟模式（auto / desktop / tablet / mobile iPhone 390x844）。',
    inputSchema: {
      type: 'object',
      required: ['device'],
      properties: {
        tabId: { type: 'string', description: 'Optional target tab ID. 可选：目标标签页 ID' },
        task: { type: 'string', description: 'Optional task label. 可选：并行任务名' },
        sessionId: { type: 'string', description: 'Optional parallel session ID. 可选：并行任务隔离 ID' },
        device: { type: 'string', enum: ['auto', 'desktop', 'tablet', 'mobile'] }
      }
    }
  },
  {
    name: 'chrome_inspect_element',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] Inspect the DOM element at (x, y) coordinates in a Chrome browser tab and return selector, text, class, and bounding box. 检查指定 tabId（或当前）页面坐标 (x, y) 处的元素，返回精确 CSS 选择器、文本、class 和边界框。',
    inputSchema: {
      type: 'object',
      required: ['x', 'y'],
      properties: {
        tabId: { type: 'string', description: 'Optional target tab ID. 可选：目标标签页 ID' },
        task: { type: 'string', description: 'Optional task label. 可选：并行任务名' },
        sessionId: { type: 'string', description: 'Optional parallel session ID. 可选：并行任务隔离 ID' },
        x: { type: 'number' },
        y: { type: 'number' }
      }
    }
  },
  {
    name: 'chrome_open_pip',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] Open or close the macOS floating PiP live preview stage window for Chrome Live Stage. 打开或关闭 macOS 悬浮画中画小窗。AI 开始操作浏览器时小窗会自动弹出并展示所有并行操作中的标签页；全部任务完成后自动倒计时收起（真实 Chrome 标签页保留不关）。',
    inputSchema: {
      type: 'object',
      properties: { open: { type: 'boolean', description: 'true to open PiP floating window, false to close. true 打开悬浮小窗，false 关闭' } }
    }
  },
  {
    name: 'chrome_finish_session',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] Finish Chrome browser automation for a tab/task (or all tasks), detach debugger, ungroup tabs, and close the floating PiP window while keeping real Chrome tabs open. AI 完成浏览器操作后释放对应标签页/任务的调试连接与标签分组（保留真实 Chrome 标签页不关闭）。传 tabId 或 task/sessionId 仅结束该任务，不影响其他并行任务；都不传或 closeAll=true 时结束全部任务并收起悬浮窗。',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional tab ID to finish. 可选：仅结束并释放指定标签页' },
        task: { type: 'string', description: 'Optional task label to finish. 可选：仅结束并释放该任务名下的所有标签页，不影响其他并行任务' },
        sessionId: { type: 'string', description: 'Optional session ID to finish. 可选：仅结束并释放该 sessionId 下的所有标签页' },
        closeAll: { type: 'boolean', description: 'Set true to finish all tasks and close PiP. true 时结束全部 AI 任务并收起悬浮窗' }
      }
    }
  },
  {
    name: 'chrome_focus_tab',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] Bring the real Google Chrome window to the front and activate the target browser tab. 将真实 Google Chrome 窗口置前并跳转到当前正在操作（或指定 tabId / task）的浏览器标签页。',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional tab ID to focus. 可选，要跳转的标签页 ID' },
        task: { type: 'string', description: 'Optional task label. 可选：并行任务名' },
        sessionId: { type: 'string', description: 'Optional parallel session ID. 可选：并行任务隔离 ID' }
      }
    }
  },
  {
    name: 'chrome_request_human',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] Request human takeover for login, QR code scan, 2FA, or CAPTCHA in Chrome Live Stage and wait until the user hands back control. 遇到登录、扫码、二次验证或验证码时呼叫用户接管：悬浮窗自动切到该任务标签页并弹出协助横幅与桌面通知，等待用户完成并点「交还给 AI」后自动继续。',
    inputSchema: {
      type: 'object',
      required: ['reason'],
      properties: {
        tabId: { type: 'string', description: 'Optional tab ID needing help. 可选：需要协助的标签页 ID' },
        task: { type: 'string', description: 'Optional task label. 可选：需要协助的任务名' },
        sessionId: { type: 'string', description: 'Optional session ID. 可选：需要协助的任务隔离 ID' },
        reason: { type: 'string' },
        timeoutMs: { type: 'integer' }
      }
    }
  },
  {
    name: 'chrome_diagnostics',
    description:
      '[chrome_live_stage / mcp__chrome_live_stage] Read recent browser console logs/errors and failed HTTP 4xx/5xx network requests from a Chrome tab. 读取指定 tabId（或当前）标签页最近捕获的 Console 日志/报错以及 Network 4xx/5xx 失败请求（含耗时）。',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional tab ID to inspect diagnostics. 可选：指定标签页 ID，独立读取该标签页的诊断日志' },
        task: { type: 'string', description: 'Optional task label. 可选：并行任务名' },
        sessionId: { type: 'string', description: 'Optional parallel session ID. 可选：并行任务隔离 ID' },
        limit: { type: 'integer' }
      }
    }
  }
]
