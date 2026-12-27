/** @type {import('tailwindcss').Config} */
export default {
  darkMode: 'class',
  content: {
    // 路径相对配置文件解析，避免从仓库根目录或其他 cwd 构建时漏扫。
    relative: true,
    files: [
      './src/renderer/**/*.{js,ts,jsx,tsx}',
      // @profer/ui 的基元/组件源码也参与类名扫描（source-as-entry，无构建产物），
      // 否则 animate-in、data-[state] 等仅基元使用的类不会生成 CSS。
      '../../packages/ui/src/**/*.{js,ts,jsx,tsx}',
      // 排除构建期生成的 vendored 静态资源：public/vendor/ooxml 由 scripts/build-ooxml.mjs
      // 每次 dev/build 启动时清空重写，内容是第三方 OOXML 解析器与 .d.ts（约 6.3MB），
      // 既不参与模块图也不含 Tailwind 类名。
      // 若不排除，Tailwind 首次扫描会白解析这 6.3MB：冷启动 CSS 变换从 ~1.7s 涨到 ~8.8s，
      // 而 Vite dev server 是单线程，所有模块请求都被这个变换阻塞，首屏因此延迟十几秒。
      '!./src/renderer/public/**',
    ],
  },
  // LEGACY theme-* 类：applyThemeToDOM 自 2026-09-11 起不再拼接 theme-${style}
  // （无 IPC 的 tablet 入口已退役）；列表保留以兼容仍可能带 theme-* 类的 DOM。
  safelist: [
    'theme-ocean-light',
    'theme-ocean-dark',
    'theme-construct-light',
    'theme-forest-dark',
    'theme-slate-light',
    'theme-slate-dark',
    'theme-terminal-dark',
    'theme-mist-paper-dark',
  ],
  theme: {
    extend: {
      colors: {
        border: 'hsl(var(--border) / <alpha-value>)',
        ring: 'hsl(var(--ring))',
        background: 'hsl(var(--background) / <alpha-value>)',
        foreground: 'hsl(var(--foreground) / <alpha-value>)',
        primary: {
          DEFAULT: 'hsl(var(--primary))',
          foreground: 'hsl(var(--primary-foreground))',
        },
        secondary: {
          DEFAULT: 'hsl(var(--secondary))',
          foreground: 'hsl(var(--secondary-foreground))',
        },
        muted: {
          DEFAULT: 'hsl(var(--muted))',
          foreground: 'hsl(var(--muted-foreground))',
        },
        accent: {
          DEFAULT: 'hsl(var(--accent))',
          foreground: 'hsl(var(--accent-foreground))',
        },
        destructive: {
          DEFAULT: 'hsl(var(--destructive))',
          foreground: 'hsl(var(--destructive-foreground))',
          // 错误正文向主题前景混合，避免按钮用危险底色在深色卡片上对比不足。
          text: 'color-mix(in srgb, hsl(var(--destructive)) 72%, hsl(var(--foreground)))',
        },
        card: {
          DEFAULT: 'hsl(var(--card))',
          foreground: 'hsl(var(--card-foreground))',
        },
        popover: {
          DEFAULT: 'hsl(var(--popover))',
          foreground: 'hsl(var(--popover-foreground))',
        },
        dialog: {
          DEFAULT: 'hsl(var(--dialog))',
          foreground: 'hsl(var(--dialog-foreground))',
        },
        tooltip: {
          DEFAULT: 'hsl(var(--tooltip) / <alpha-value>)',
          foreground: 'hsl(var(--tooltip-foreground) / <alpha-value>)',
          muted: 'hsl(var(--tooltip-muted) / <alpha-value>)',
        },
        'content-area': 'hsl(var(--content-area) / <alpha-value>)',
        'workspace-canvas': 'hsl(var(--workspace-canvas, var(--sunken-surface)) / <alpha-value>)',
        'panel-surface': 'hsl(var(--panel-surface, var(--raised-surface)) / <alpha-value>)',
        'panel-border': 'hsl(var(--panel-border, var(--surface-border)) / <alpha-value>)',
        sidebar: 'hsl(var(--sidebar-surface) / <alpha-value>)',
        tabbar: 'hsl(var(--tabbar-surface) / <alpha-value>)',
        tab: 'hsl(var(--tab-surface) / <alpha-value>)',
        input: {
          DEFAULT: 'hsl(var(--input-surface) / <alpha-value>)',
          hover: 'hsl(var(--input-hover) / <alpha-value>)',
        },
        surface: {
          shell: 'hsl(var(--shell-surface) / <alpha-value>)',
          raised: 'hsl(var(--raised-surface) / <alpha-value>)',
          sunken: 'hsl(var(--sunken-surface) / <alpha-value>)',
          selected: 'hsl(var(--selected-surface) / <alpha-value>)',
          border: 'hsl(var(--surface-border) / <alpha-value>)',
          'border-strong': 'hsl(var(--surface-border-strong) / <alpha-value>)',
        },
        control: {
          DEFAULT: 'hsl(var(--control-surface) / <alpha-value>)',
          hover: 'hsl(var(--control-hover) / <alpha-value>)',
        },
        overlay: 'hsl(var(--overlay) / <alpha-value>)',
        focus: 'hsl(var(--focus-ring) / <alpha-value>)',
        message: {
          DEFAULT: 'hsl(var(--message-surface) / <alpha-value>)',
          user: 'hsl(var(--message-user-surface) / <alpha-value>)',
        },
        code: {
          DEFAULT: 'hsl(var(--code-bg) / <alpha-value>)',
          foreground: 'hsl(var(--code-fg) / <alpha-value>)',
        },
        quote: 'hsl(var(--blockquote-surface) / <alpha-value>)',
        'table-header': 'hsl(var(--table-header-surface) / <alpha-value>)',
        'browser-host': 'hsl(var(--browser-host-surface) / <alpha-value>)',
        success: {
          DEFAULT: 'hsl(var(--success) / <alpha-value>)',
          foreground: 'hsl(var(--success-foreground) / <alpha-value>)',
          text: 'color-mix(in srgb, hsl(var(--success)) 64%, hsl(var(--foreground)))',
        },
        warning: {
          DEFAULT: 'hsl(var(--warning) / <alpha-value>)',
          foreground: 'hsl(var(--warning-foreground) / <alpha-value>)',
          text: 'color-mix(in srgb, hsl(var(--warning)) 48%, hsl(var(--foreground)))',
        },
        info: {
          DEFAULT: 'hsl(var(--info) / <alpha-value>)',
          foreground: 'hsl(var(--info-foreground) / <alpha-value>)',
          text: 'color-mix(in srgb, hsl(var(--info)) 64%, hsl(var(--foreground)))',
        },
      },
      // border-input 专门映射边框 token，避免被 colors.input（--input-surface 背景色）覆盖。
      borderColor: {
        input: 'hsl(var(--input) / <alpha-value>)',
      },
      // ===== 字体栈：Inter Variable 优先，回退 SF Pro Text / 系统中文字体 =====
      fontFamily: {
        sans: [
          'Inter Variable',
          'Inter',
          '-apple-system',
          'BlinkMacSystemFont',
          'SF Pro Text',
          'PingFang SC',
          'Segoe UI',
          'Microsoft YaHei',
          'system-ui',
          'sans-serif',
        ],
        mono: [
          'Cascadia Code',
          'Cascadia Mono',
          'JetBrainsMono Nerd Font',
          'ui-monospace',
          'SFMono-Regular',
          'Menlo',
          'Monaco',
          'Consolas',
          'Courier New',
          'monospace',
        ],
      },
      // ===== 圆角：覆写 shadcn 标准三档，全部由 --radius 派生 =====
      // 改一处 --radius 即可整站统一调圆角节奏，无需 grep 替换 300+ 处 rounded-*
      borderRadius: {
        // 下限保护为 0px，避免 terminal-dark (--radius: 2px) 下 calc(-2px) 变成无效值。
        sm: 'max(0px, calc(var(--radius) - 4px))',
        DEFAULT: 'calc(var(--radius) - 2px)',
        md: 'calc(var(--radius) - 2px)',
        lg: 'var(--radius)',
        xl: 'calc(var(--radius) + var(--radius-xl-extra, 4px))',
        '2xl': 'calc(var(--radius) + var(--radius-2xl-extra, 8px))',
        // 外侧壳层（左侧栏、主区+右栏工作台卡片）：比内层控件大一档，但不跟着 rounded-2xl 膨胀。
        shell: 'var(--radius-shell)',
      },
      // ===== 阴影：覆写 Tailwind 内置的 sm/md/lg/xl/DEFAULT =====
      // 现有 78 处 shadow-md / shadow-lg 等代码无需改动，自动吃多层柔阴影 + 主题自适应
      boxShadow: {
        xs: 'var(--shadow-xs)',
        sm: 'var(--shadow-sm)',
        DEFAULT: 'var(--shadow-sm)',
        md: 'var(--shadow-md)',
        lg: 'var(--shadow-lg)',
        xl: 'var(--shadow-xl)',
        '2xl': 'var(--shadow-xl)',
      },
      keyframes: {
        'slide-in-from-top': {
          from: { transform: 'translateY(-100%)' },
          to: { transform: 'translateY(0)' },
        },
        'slide-in-from-bottom': {
          from: { transform: 'translateY(100%)' },
          to: { transform: 'translateY(0)' },
        },
        'slide-out-to-right': {
          from: { transform: 'translateX(0)' },
          to: { transform: 'translateX(100%)' },
        },
        'preview-slide-out': {
          '0%': { opacity: '1', transform: 'translateX(0)' },
          '100%': { opacity: '0', transform: 'translateX(100%)' },
        },
      },
      animation: {
        'in': 'slide-in-from-top 0.3s ease-out',
        'out': 'slide-out-to-right 0.2s ease-in',
        'preview-slide-out': 'preview-slide-out 0.25s ease-out forwards',
      },
      transitionTimingFunction: {
        // 展开/收起类微动效：快速起步、缓收尾，到位那一帧不硬停。
        'out-quint': 'cubic-bezier(0.22, 1, 0.36, 1)',
      },
    },
  },
  plugins: [
    require('@tailwindcss/typography'),
    require('tailwindcss-animate'),
  ],
}
