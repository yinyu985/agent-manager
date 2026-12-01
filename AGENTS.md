# Agent 会话管理器

本地 Node 服务（`server.js`），端口 9876。主页面内嵌在 `server.js`，会话阅读器资源在 `vendor/pi-reader/`。

数据源是本机 Agent 目录（`~/.qoder`、`~/.codex`、`~/.claude`、`~/.pi`）。Linux 下会额外扫描 `/Users/<用户>`，同一份代码会同时看到两边的会话。

## 开发

```bash
npm test        # 等价于 node --test，改完代码务必先跑
```

关键实现细节见 `README.md`（增量扫描缓存、搜索缓存与分块、预览轻量化、realpath 防软链等）。改服务端逻辑时注意：`state` 是内存快照，只有 `/api/refresh` 会重扫；搜索/预览的失效判断都依赖磁盘真实 stat。

端口 9876 写死在 `server.js`。
