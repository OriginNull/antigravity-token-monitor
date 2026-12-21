# Changelog

本项目遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/) 语义化版本规范。

## [1.3.0] - 2026-12-21

### Added
- 新增零依赖后端单元测试（`sidecars/token_monitor/main.test.mjs`，基于 `node:test`）与 GitHub Actions CI（Node 18/20/22 语法检查、JSON 校验与单测）。
- 设置抽屉新增 **未知模型兜底规则（Fallback）** 编辑入口，可直接修改默认上下文上限与输入/缓存/输出单价。
- `transcript.jsonl` 支持基于字节偏移量与首尾指纹锚点的增量解析（含不完整尾行处理与截断重写安全回退）。
- `styles.css` 为热力图 `color-mix()` 色阶与跨期占位格补充静态回退色值。

### Fixed
- 统一 `locateConversation()` 非空文件优先匹配策略，并支持跨同级 `appData` 目录（如桌面端 + `agy` CLI）递归查找与聚合子会话。
- 加固 Sidecar 模式 `POST /api/pricing` 异常捕获与载荷约束（`64KB` 上限、非法 JSON/非对象拦截、危险键过滤与最多 `200` 个模型键限制）；补充独立 HTTP 模式静态文件容错与 `EADDRINUSE` 友好错误提示。
- 修复侧边栏跨年常驻未刷新时默认年份不自动切到新年的问题。
- 统一设置抽屉「上限 (K)」输入框最小阈值为 `1K`，与前后端校验逻辑对齐。
- 同步更新 `README.md`：补充 `agy` CLI 自动同步、宽屏（`>= 820px`）自适应布局、`fallback` 编辑说明与本地测试命令。

### Changed
- 性能优化：后台目录扫描引入 `brain/` 目录 `fs.watch` 与活跃会话跟踪集合（每 8s 全量兜底）；`timings.json` 改为 1.5s 防抖批量刷盘并在退出/自重启前 flush；`buildPricingResponse()` 改为基于轻量元数据缓存发现本地模型；热重载 `node --check` 改为异步 `execFile`；前端 `resolveTheme()` 增加缓存与 `requestAnimationFrame` 合帧节流。
- `.gitignore` 追加 `.gemini-task/`。

## [1.2.0] - 2026-12-15

### Added
- Sidecar 模式下自动扫描 `~/.gemini/` 同级目录（如 `agy` CLI）的 `brain/` 日志并去重汇总，修复跨目录空占位文件遮蔽真实日志的问题（`baac619`）。
- 宽屏（`>= 820px`）全宽自适应布局：当前对话 KPI 自动展开为 4 列单行、年度热力图左右并排，并补全热力图跨期占位底格（`dca11d1`）。

### Changed
- 将默认上下文窗口上限统一对齐为 `512K`（`cc5b90a`）。

## [1.1.0] - 2026-11-29

### Added
- 全局总览新增 12 个月双排年度每日活跃热力图、跨年对比切换与单日下钻（`7c9a277`）。
- 前后端源码变更自动热刷新与 `node --check` 校验自重启（`8b9fcef`）。
- 分模型消耗列表新增各模型独立缓存命中率徽标（`5fe1474`）。
- 全渠道深浅色主题同步与窄屏 Container Query 响应式排版（`7058e15`）。

### Fixed
- 修复流式多工具调用末条 `GENERIC` 耗时推导（`abe8e1e`）、缺省 `model` 双向继承（`d9e32a6`）、滚动条槽位与热力图 DOM 复用防闪动（`a94e3af`）。

## [1.0.0] - 2026-11-20

### Added
- 初始版本：Antigravity Token Monitor 插件框架、实时上下文监控、端到端输出速度采样、跨会话全局总览、逐次实时请求明细与单价设置抽屉。
