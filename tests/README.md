# 自动化测试

扩展核心与外壳的自动化测试。只用 Node 自带的 `node:test` 与 `node:assert`：没有 `package.json`，也不用 `npm install`；只有 `dom/` 要临时装 Playwright（见「真实 DOM 测试」）。`tests/` 不属于扩展本身，加载扩展时不会用到它。

## 运行

需要 **Node.js ≥ 22.7**（`extension/` 下的 `.js` 是 ES Module，但没有 `package.json` 声明 `"type": "module"`；从 22.7 起 Node 会自动识别）。

```sh
# 在仓库根目录
node --test "tests/**/*.test.mjs"

# 只跑一个文件 / 只跑名字匹配的用例
node --test tests/unit/llm-client.test.mjs
node --test --test-name-pattern="第 29 条" "tests/**/*.test.mjs"
```

glob 要加引号，由 Node 自己展开，Windows 下也能用。每次推送到 `main` 和每个 PR 都会由 `.github/workflows/test.yml` 自动跑一遍。

## 目录

```
tests/
├── helpers/                 替身与路径，不含断言
│   ├── core.mjs             extension/ 路径的唯一入口（静态检查读源码时用）
│   ├── fake-llm.mjs         假的 OpenAI 兼容接口：替换 fetch，按分片吐 SSE
│   ├── memory-storage.mjs   内存版 storage（get / set / remove），可模拟配额满
│   └── browser.mjs          加载 Playwright、读夹具、按 executeScript 的方式调用注入函数
├── unit/                    core 各模块的行为测试，一个模块一个文件，与模块同名；drivers.test.mjs 测驱动挑选，tab-provider.test.mjs 测标签页归属与操作守卫
│   └── <模块名>.test.mjs
├── dom/                     注入函数与扩展在真实 Chromium 里的行为（需要 Playwright，见下）
│   ├── fixtures/            按组件库真实结构复刻的夹具页面
│   └── <主题>.test.mjs
└── contracts/               仓库硬性约束的静态检查（读源码，不跑业务逻辑）
    ├── core-boundary.test.mjs   core 不调 chrome.*、只 import core 内部模块、注入函数自包含、工具与两个驱动的按键一致
    ├── i18n-catalog.test.mjs    中英两套 key 与占位符一致、代码与 HTML 里用到的 key 都有定义
    └── release.test.mjs         manifest / SECURITY.md / bug 报告模板的版本号一致、权限最小
```

## 覆盖范围

| 覆盖到的 | 仍靠手动验收（[docs/acceptance.md](../docs/acceptance.md)） |
|---|---|
| 回合编排（tool 链配对、400 降级、同批跳转中止、轮数上限、中止占位、回合中途抛错后补齐 tool 链、截图跟随消息、回合统计）、重新生成前的回退、流式解析与错误分类（含思考内容的三种来源、开头 `<think>` 标签的拆分、输出截断）、请求失败的自动重试（只在一个字都没吐时、次数用完照常报错、等待中可停止）、思考内容的保存与带回、脱敏、引用校验、页面同步与差异、请求链组装与压缩、上下文估算、历史淘汰、会话导出（完整上下文与仅对话两档 Markdown、脱敏与密码隐藏、工具证据分层、多页切换标注、`/compact` 全量原文与压缩点分界、双语与文件名安全）、设置迁移与导入导出、Markdown 渲染（含嵌套列表、空行不打断编号、带缩进的代码块、删除线）、工具分发的闸门与预算、执行前确认（风险判定、门控、被拒时零执行、拒绝按目标记、停止后一步也不再开始、批量在风险步骤暂停、名词短语的名称不算命令、声明不可逆的输入与选择、跳转去往别的网站、关闭不是 AI 打开的标签页）、代码运行（表格逐格脱敏、结果原样截断、Worker 引导代码的输出收集）、附图（收件判定与缩放尺寸、出网形态、跨回合保留、没开视觉时的交代）、文件附件（CSV 引号与分隔符、GBK/UTF-16 编码、xlsx 多 sheet rels 路径/稀疏列/日期/公式缓存与截断、docx 段落表格与修订删除剔除、ZIP 防炸弹与加密拒绝、会话存储预算截断，`read_attachment` 脱敏与预算、`run_javascript` `file_tables` 进沙箱精确计算的端到端回合）、页面块之外的事实行（截断字数、跨域框架、画布）、提示词拼装、技能匹配、活动行文案；`tests/dom/`：代码沙箱（真实加载扩展：出网通道全被拦、死循环超时、停止、内存爆掉后重建）、按行取表（合并单元格展开、rowspan 止于所在区段），勾选类控件（原生、Element UI、antd、sr-only、纯 ARIA）的编号、视觉代理、点击与状态回读，动作后的状态变化，自定义下拉的展开与回填，按键的默认行为补偿（文本框移光标与翻页、删字、页面与区域滚动、富文本），输入框当前值的读取，页面就位判定（常驻占位不拖住、持续增删等到上限、文字跳动不算变动），执行前确认的预检（不滚动不聚焦不派发事件、对话框与表单语境、回车提交与聊天框发出、可排序的表头不是命令）与执行时复验（指纹对不上、等待期间用户点击或输入过页面、出现新插入或重新加载的同源框架都一个事件不发，滚动不算，两条通道都覆盖；声明不可逆的选择与输入同样复验），回车提交点默认提交按钮，调试通道（Playwright 的 CDP 会话扮演 chrome.debugger：真实点击与按键、内部控件与焦点落不到目标上时退回合成事件、等接口返回、附加与断开），零尺寸裁剪容器的剪枝（正文、搜索、表格序号、增量刷新与按 ref 动作都不再碰收起的内容；sr-only、static 收起容器、`body` overflow:hidden 加绝对定位应用根三道护栏），页面事实（标题两端的格式字符、画布计数与回退内容），引用原文的定位高亮（跨行内标签、打码位按数字匹配、隐藏与脚本文字不命中、同源框架内标出） | 面板其余交互和浏览器接线；`tests/dom/` 夹具之外的真实页面行为；截图标注（`annotate.js`，依赖 `OffscreenCanvas`）与附图的解码、重编码（`images.js` 的 `prepareImage`，依赖 `createImageBitmap` / `OffscreenCanvas`）；真实模型接口的表现 |

对应验收标准的用例，名字里写了「第 N 条」，可以用 `--test-name-pattern` 单独跑。

## 真实 DOM 测试（tests/dom/）

`sidepanel.test.mjs` 在独立的 Chromium 配置中加载扩展，用预设的流式响应验证实时回复和历史回放、主动停止、受限页切换与恢复；`sidepanel-layout.test.mjs` 校验样式表契约、窄屏多列表格与附件排版、焦点隔离、文字对比度及减少动效支持。

`snapshot.js`、`actions.js`、`extract-table.js`、`highlight.js` 的判定依赖真实排版（元素尺寸、命中点、计算样式、`<label>` 的激活行为），只能在浏览器里验证。这部分用 Playwright 驱动 Chromium，按需临时安装：

```sh
npm install --no-save --no-package-lock playwright@1.56.1
npx playwright install chromium
node --test "tests/dom/*.test.mjs"
```

没装 Playwright 时这些用例整体跳过（`# SKIP 未安装 playwright`），上面那条全量命令照常通过。CI 的 `dom` 任务会装好再跑。全局安装的 Playwright 也认，只要 `NODE_PATH` 指向它。

新加的组件库写法放进 `fixtures/` 的夹具页：结构与样式照抄该库的真实输出，框架改 DOM 的时机用微任务模拟（点击当下读到的是旧值）。

## 写测试的约定

- **测试代码只放在 `tests/`**，不往 `extension/` 里加任何测试专用的导出或分支。需要读未导出的内容时读源码（参考 `contracts/i18n-catalog.test.mjs` 的做法）。
- 文件名用 `.test.mjs`，被 `node --test` 自动发现；`helpers/` 里的文件不带 `.test`，不会被当成测试跑。
- `unit/` 用静态 `import '../../extension/core/<模块>.js'`，改了模块的行为就在同名测试文件里补用例。
- 语言是模块级单例：用到文案的测试文件在 `beforeEach` 里 `setLocale('zh')`，断言文案时用 `t('key')` 生成期望值，不要抄写整句文案。
- 不连任何真实网络：接口一律用 `helpers/fake-llm.mjs`，存储一律用 `helpers/memory-storage.mjs`。
- 注释用中文，与代码库一致。

---

# Automated tests

Tests for `extension/core/`, built only on Node's own `node:test` and `node:assert` — no `package.json`, no `npm install`; only `dom/` needs a temporary Playwright install (see below). `tests/` is not part of the extension.

Run from the repo root with **Node.js ≥ 22.7**:

```sh
node --test "tests/**/*.test.mjs"
```

`unit/` holds one behaviour test file per core module, including the agent loop in `agent.js`; `contracts/` holds static checks of the repository's hard constraints (no `chrome.*` in core, self-contained injected functions, bilingual catalogs in sync, version numbers consistent). `dom/` runs the injected functions in a real Chromium against fixture pages that replicate component-library markup (native, Element UI, antd, sr-only and pure-ARIA checkboxes, a custom dropdown, keyboard defaults in text fields, rich text and scrollable areas, the debugger channel driven through a Playwright CDP session, tables read row by row with merged cells expanded, and the code sandbox with the whole extension loaded). `unit/tab-provider.test.mjs` checks tab ownership and action guards. `dom/sidepanel.test.mjs` loads the extension in a fresh Chromium profile and supplies local streaming responses to check reply rendering, history replay, stopping a turn and switching to an unreadable page; `dom/sidepanel-layout.test.mjs` checks stylesheet contracts, narrow-viewport table/attachment/menu layout, focus isolation, contrast ratios and reduced-motion support. To run the browser tests, install Playwright temporarily.

```sh
npm install --no-save --no-package-lock playwright@1.56.1
npx playwright install chromium
node --test "tests/dom/*.test.mjs"
```

Without Playwright those cases are skipped and the full command above still passes; CI's `dom` job installs it first. Other shell interactions, real-page behaviour beyond the fixtures and real model endpoints are still covered by the manual checklist in [docs/acceptance.md](../docs/acceptance.md). Keep test code inside `tests/` — never add test-only exports or branches to `extension/`.
