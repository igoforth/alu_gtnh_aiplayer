# 网页面板改用 Next.js

大脑的网页面板从手写的浏览器模块（`brain/src/panel/public/`）移植到 Next.js，功能和样子不变。这里是设计；代码在 `brain/panel/`。英文版 [PANEL_NEXT.en.md](PANEL_NEXT.en.md) 更详细。

## 结构

- `brain/panel/`：面板，pnpm workspace 包 `@aiplayer/panel`（大脑是 workspace 的根）。`src/app/` 是唯一的路由和样式表 `panel.css`（主题、元素，以及随状态或内容变化的部件；间距、字号、布局用写在标记里的 Tailwind 工具类，构建时编译，见 `postcss.config.mjs`，运行时不注入样式，CSP 不变），`src/shell/` 是登录、框架、状态区、导航，`src/views/<页>/` 是六个页面，`src/components/`、`src/lib/` 是共用的部件（物品格子、游戏风格的提示、物品栏、三维预览的外壳……）和不带界面的模块。
- `brain/src/render/viewer3d.js`：三维预览从 `public/` 移出来，仍是没有 import 的普通 ES 模块：面板打包它，视觉渲染器原样发给无头 Chrome，测试直接载入。

## 构建和服务

- `next build`（`output: 'export'`）把静态文件写到 `brain/panel/out/`（不进 git）。没有 Next 服务进程：大脑自己的 `PanelServer` 发这些文件；`/api/*`、会话 cookie、Origin 校验和 systemd 单元都不变。
- 整个面板是一个 HTML 页面，照旧按 hash 选页（`#now`、`#settings/models`、`#knowledge/guide:<页>`）。
- 没构建时大脑照样运行，日志里提示运行 `pnpm build:panel`。

## CSP

仍然是 `script-src 'self'`，不加 `'unsafe-inline'`。导出的页面自带几段内联脚本；`PanelServer` 发 HTML 文件时算出其中每段内联脚本的 sha256，只把这几个哈希加进这个响应的 `script-src`（`src/panel/static.ts`，文件不变就用缓存）。别的响应的策略一字不改。

## 数据、状态、翻译、测试

- 轮询和以前一样（状态一秒、概览和清单四秒、游戏里的样子两秒或五秒，后台不问）；日志是 SSE 加往上翻。事件总线换成了小的外部 store（`useSyncExternalStore`）。
- 键仍是英文原句，zho 目录不变。组件里 `const { _, t } = useTranslation()`（react-i18next）；模块加载时不调用 `_()`，表格用 `N_()` 标记、显示时 `t()`。`pnpm translations:check` 也收集 `panel/src/` 的 .ts/.tsx。
- `pnpm test` 跑 `brain` 和 `panel` 两个 Vitest 项目（面板的用 jsdom）。面板测试里的 `node:assert/strict` 指向 `panel/tests/assert.ts`：DOM 节点由它自己比，失败时只写节点的名字。node:assert 生成差异时会把 React 渲染的节点连同挂在上面的 fiber 整个展开，一个失败的 `waitFor` 曾让测试进程涨到 16 GB 以上；面板测试进程的堆也限在 1.5 GB。

## 部署

重启大脑之前要先构建：在 `brain/` 下 `pnpm install --frozen-lockfile`（要带开发依赖）然后 `pnpm build:panel`。`tools/brain deploy` 已经这样做；CI 也构建面板。`pnpm dist` 把 `panel/out` 打包进 mod 的 jar 所带的大脑里，没构建就拒绝打包。

## 过渡

移植期间旧面板留在 `/`，新面板在 `/next/`，同一个大脑同时提供，方便在同样的数据上对照。每页都对齐以后，单独一个提交删掉了 `public/`，新面板挪到 `/`。
