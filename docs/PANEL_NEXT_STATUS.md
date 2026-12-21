# 改用 Next.js 的进度

[PANEL_NEXT.md](PANEL_NEXT.md) 里那次移植做到哪一步了。切换完成后删掉这个文件。英文版 [PANEL_NEXT_STATUS.en.md](PANEL_NEXT_STATUS.en.md) 更详细。

## 已完成（`feat/panel-next`）

- 基础：`brain/panel` 包、react-i18next 读大脑的翻译目录、API、轮询和日志、共用部件、外框（登录、导航、状态区、标签页标题和图标）；三维预览移到 `src/render/viewer3d.js`。
- 服务：PanelServer 在 `/next/` 发静态导出，每个页面的 CSP 按 sha256 放行它自带的内联脚本（`src/panel/static.ts`）。浏览器里检查过：已移植的页面没有 CSP 违规。
- 收集器读 `panel/src`（.ts、.tsx），模块加载时调用 `_()` 会报出来。`tools/brain`、`tools/live` 和 CI 构建面板。
- 和旧面板对齐的页：知识（六个子页）、建造（四个）、清单。
- 12 月 20 日的内存耗尽：面板测试里一个失败的 `waitFor(() => assert.equal(节点, null))` 让 node:assert 顺着 React 挂在节点上的 fiber 把整个应用展开。现在面板测试的 `node:assert/strict` 走 `panel/tests/assert.ts`，DOM 节点自己比；测试进程的堆限 1.5 GB。

## 进行中（旁支）

- 设置：`feat/panel-next-settings` 上有草稿，还没和旧页对照。
- 对话：`feat/panel-next-chat`。现在页：`feat/panel-next-now`。

## 剩下的

1. 设置、对话、现在三页对齐后合并。
2. 每页、每个设置子页，中英文，新旧截图对照。
3. 切换：`feat/panel-next-switch`（2494b58）把导出挪到 `/`，去掉 `basePath`，删掉 `src/panel/public/` 和它的测试，更新安装和部署文档。变基到最后的分支上。
4. 删掉旁支的工作树（分支留着）。
