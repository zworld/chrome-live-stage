import type { McpToolDef } from './mcp-server'

export const MCP_TOOLS: McpToolDef[] = [
  {
    name: 'chrome_status',
    description:
      '获取 Chrome Live Stage 连接状态（含主 Chrome 扩展/CDP 模式、当前选中的 Chrome 资料/账号、已连接资料列表、悬浮窗状态）、当前视口、活跃标签页、AI 接管状态与错误计数。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'chrome_list_profiles',
    description:
      '列出本机所有 Chrome 资料（含显示名、目录名、Google 账号邮箱、是否上次使用、扩展安装/在线状态与当前选中状态），便于按资料名称或目录切换。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'chrome_connect',
    description:
      '连接真实 Chrome：未指定 profile 时自动跟随用户当前正在使用的 Chrome 资料（优先当前前台 Chrome 窗口/最近焦点窗口/上次使用资料），不再自动另开空白未登录 Chrome；指定 profile（如 "Tony"、"Profile 1"、"钟"、"Default" 或邮箱）时稳定落到该资料；传 profile="auto" 恢复自动跟随。',
    inputSchema: {
      type: 'object',
      properties: {
        profile: {
          type: 'string',
          description: '可选：Chrome 资料显示名、目录名或邮箱（如 "Tony"、"Profile 1"、"钟"、"Default"）；传 "auto" 恢复自动跟随当前窗口'
        },
        port: { type: 'integer' },
        launchIfMissing: { type: 'boolean' },
        url: { type: 'string' },
        isolatedProfile: {
          type: 'boolean',
          description: '仅在明确需要独立空白调试资料目录时设为 true，默认 false'
        },
        task: {
          type: 'string',
          description: '强烈建议传入：当前任务的简短语义名（建议带前置 Emoji，4-10字，如 "🔍 止血表单验证"、"🧪 工作台覆盖率验证"、"📝 需求评审跟进"），将直接作为 Chrome 标签分组名展示，让用户一眼看清 AI 正在干什么'
        }
      }
    }
  },
  {
    name: 'chrome_list_tabs',
    description: '列出当前（或指定 profile）真实 Chrome 中所有可操作的网页标签页。',
    inputSchema: {
      type: 'object',
      properties: {
        profile: { type: 'string', description: '可选：指定 Chrome 资料名、目录名或邮箱' }
      }
    }
  },
  {
    name: 'chrome_switch_tab',
    description: '切换到指定 tabId 并在悬浮窗实时直播该标签页。',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: {
        tabId: { type: 'string' },
        task: { type: 'string', description: '可选：当前任务的简短语义名（带 Emoji，如 "🧪 覆盖率验证"），用于更新 Chrome 标签分组标题' }
      }
    }
  },
  {
    name: 'chrome_new_tab',
    description: '在当前正在使用的（或指定 profile 的）真实 Chrome 中新建标签页并自动在悬浮窗显示。强烈建议传入 task 描述当前任务，让 Chrome 标签分组直接显示正在做什么。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        profile: { type: 'string', description: '可选：指定 Chrome 资料名、目录名或邮箱（省略则跟随当前正在使用的 Chrome）' },
        task: { type: 'string', description: '强烈建议传入：当前任务的简短语义名（带前置 Emoji，4-10字，如 "🔍 止血表单验证"、"🧪 覆盖率验证"、"🛏️ 婴儿床跟进"），用于 Chrome 标签分组命名' }
      }
    }
  },
  {
    name: 'chrome_close_tab',
    description: '关闭真实 Chrome 中指定（或当前）网页标签页，并同步移除对应小窗；若已无操作中标签页则自动收起悬浮窗。',
    inputSchema: {
      type: 'object',
      properties: { tabId: { type: 'string', description: '可选，要关闭的标签页 ID，默认当前正在操作的标签页' } }
    }
  },
  {
    name: 'chrome_navigate',
    description: '让当前或指定 tabId 标签页导航到指定 URL，或执行 back / forward / reload。',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: '可选：先切换到该标签页再执行' },
        profile: { type: 'string', description: '可选：指定 Chrome 资料名、目录名或邮箱' },
        task: { type: 'string', description: '强烈建议传入：当前任务的简短语义名（带前置 Emoji，4-10字，如 "🔍 止血表单验证"、"🧪 覆盖率验证"），用于 Chrome 标签分组命名' },
        url: { type: 'string' },
        action: { type: 'string', enum: ['goto', 'back', 'forward', 'reload'] }
      }
    }
  },
  {
    name: 'chrome_snapshot',
    description: '读取当前或指定 tabId 页面可视化交互元素清单（@e1, @e2...，支持开放 Shadow DOM 与同源 iframe）与页面文本摘要。',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
        maxElements: { type: 'integer' }
      }
    }
  },
  {
    name: 'chrome_screenshot',
    description: '截取当前或指定 tabId 真实 Chrome 页面高清 PNG 并作为 MCP image 返回（视觉模型可直接看图）。',
    inputSchema: {
      type: 'object',
      properties: { tabId: { type: 'string' } }
    }
  },
  {
    name: 'chrome_click',
    description: '在真实 Chrome 中点击元素（支持 @eN、CSS selector 或 x/y），并在悬浮窗同步高亮目标框与 AI 光标波纹。',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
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
    description: '向指定输入框输入文本（支持中文、Shadow DOM / 同源 iframe、React/Vue 清空与密码自动脱敏），可选回车提交。',
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        tabId: { type: 'string' },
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
    description: '在当前焦点按下按键，例如 Enter、Escape、Tab、ArrowDown、Backspace。',
    inputSchema: {
      type: 'object',
      required: ['key'],
      properties: { key: { type: 'string' } }
    }
  },
  {
    name: 'chrome_scroll',
    description: '滚动当前页面（deltaY > 0 向下滚动，deltaY < 0 向上滚动）。',
    inputSchema: {
      type: 'object',
      properties: {
        deltaY: { type: 'number' },
        deltaX: { type: 'number' }
      }
    }
  },
  {
    name: 'chrome_wait',
    description: '等待页面出现指定文本或 CSS 选择器，或等待固定毫秒数。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        selector: { type: 'string' },
        timeoutMs: { type: 'integer' }
      }
    }
  },
  {
    name: 'chrome_eval',
    description: '在当前或指定 tabId 页面上下文执行一段 JavaScript 并返回 JSON 结果。',
    inputSchema: {
      type: 'object',
      required: ['expression'],
      properties: { tabId: { type: 'string' }, expression: { type: 'string' } }
    }
  },
  {
    name: 'chrome_set_viewport',
    description: '切换 Chrome 视口模拟模式（auto / desktop / tablet / mobile iPhone 390x844）。',
    inputSchema: {
      type: 'object',
      required: ['device'],
      properties: { device: { type: 'string', enum: ['auto', 'desktop', 'tablet', 'mobile'] } }
    }
  },
  {
    name: 'chrome_inspect_element',
    description: '检查页面指定坐标 (x, y) 处的元素，返回精确 CSS 选择器、文本、class 和边界框。',
    inputSchema: {
      type: 'object',
      required: ['x', 'y'],
      properties: { x: { type: 'number' }, y: { type: 'number' } }
    }
  },
  {
    name: 'chrome_open_pip',
    description:
      '打开或关闭 macOS 全局置顶悬浮画中画小窗。AI 开始操作浏览器时小窗会自动弹出并只展示 AI 正在操作的标签页；AI 操作完成后会自动倒计时收起小窗（也可调用 chrome_finish_session 立即关闭小窗，真实 Chrome 标签页保留不关）。',
    inputSchema: {
      type: 'object',
      properties: { open: { type: 'boolean', description: 'true 打开悬浮小窗，false 关闭' } }
    }
  },
  {
    name: 'chrome_finish_session',
    description:
      'AI 完成浏览器操作后立即关闭对应的实时小窗与悬浮 PiP（保留真实 Chrome 标签页不关闭，方便用户继续查看）。不传 tabId 时关闭全部 AI 小窗。',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: '可选，只关闭指定标签页对应的小窗；省略则关闭全部 AI 小窗与悬浮窗' },
        closeAll: { type: 'boolean', description: 'true 时关闭全部 AI 小窗与悬浮窗' }
      }
    }
  },
  {
    name: 'chrome_focus_tab',
    description: '将真实 Google Chrome 窗口置前并跳转到当前正在操作（或指定 tabId）的浏览器标签页。',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: '可选，要跳转的标签页 ID，默认当前正在操作的标签页' }
      }
    }
  },
  {
    name: 'chrome_request_human',
    description: '遇到登录、扫码、二次验证或验证码时呼叫用户接管：悬浮窗弹出协助横幅与桌面通知，等待用户完成并点「交还给 AI」后自动继续。',
    inputSchema: {
      type: 'object',
      required: ['reason'],
      properties: {
        reason: { type: 'string' },
        timeoutMs: { type: 'integer' }
      }
    }
  },
  {
    name: 'chrome_diagnostics',
    description: '读取当前标签页最近捕获的 Console 日志/报错以及 Network 4xx/5xx 失败请求（含耗时）。',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer' } }
    }
  }
]
