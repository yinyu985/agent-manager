# Agent 会话管理器

本地 Node 服务（入口为 `server.js`），把各 Coding Agent 的会话记录集中到一个网页里浏览、搜索和清理。
端口 `9876`，仅监听 `127.0.0.1`。

## 运行

需要 Node.js 20+。从完整项目目录启动，阅读器资源在 `vendor/pi-reader/`，无需安装 Pi 即可预览和导出会话。

```bash
npm start          # 或 node server.js
```

打开 `http://localhost:9876/`。

## 测试

```bash
npm test        # 等价于 node --test
```

## 数据来源

| Agent  | 会话 |
| ------ | ---- |
| Qoder  | `~/.qoder/projects/<encoded>/<sid>.jsonl` |
| Codex  | `~/.codex/sessions/**/rollout-*.jsonl` |
| Claude | `~/.claude/projects/<encoded>/<sid>.jsonl` |
| Pi     | `~/.pi/agent/sessions/**/*.jsonl` |

可用环境变量扩展：`AGENT_MANAGER_EXTRA_HOMES`（额外 home，冒号分隔）、`AGENT_MANAGER_PROJECT_ROOTS`、`AGENT_MANAGER_HOST`。

## 实现要点

- **增量扫描**：按 `path + mtime + size` 缓存每个会话的解析结果，刷新只重读变化的文件（450MB 数据从 ~7.5s 降到 ~60ms）。
- **搜索**：匹配 sessionId / 项目路径 / 标题 / 正文（单文件最多前 4MB）；先用 `rg` 批量筛出可能命中的文件，再读取候选文件生成预览，找不到 `rg` 时回退到逐文件搜索。结果按 `关键词 + agent` 缓存，并根据文件真实 stat 失效。每条结果都带命中字段或正文上下文；标题、路径等命中时附上对话开头。
- **预览与导出**：使用仓库内置的 Pi 1.7.0 HTML 阅读器，支持 Markdown、中文标点旁的粗体和斜体，以及代码高亮。深色主题已转换为浏览器可用的 CSS 颜色。Pi 升级不会影响这份副本。阅读器及依赖的版本和许可见 [`LICENSES.txt`](vendor/pi-reader/LICENSES.txt)。
- **会话内搜索**：预览中的 `Search...` 可过滤消息树并高亮正文。`Match` 逐行列出整段对话的命中。内嵌预览默认渲染前 400 条，可点「加载全部」，也可点开第 400 条之后的命中自动加载并定位。
- **删除**：移入对应 home 的 `.Trash`，记录写入 `~/.agent-manager/trash.json`，可撤销。
- **安全**：仅本机 Host/Origin，写操作要求 `X-Agent-Manager: 1`；路径必须落在已登记数据目录内，并校验 realpath 防软链越权。
