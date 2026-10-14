# Agent 会话管理器

单文件 Node 服务（server.js），HTML/CSS/JS 全部内嵌，端口 9876。服务直接跑在 Mac 上，由 launchd 用户级 LaunchAgent 管理，访问 `http://localhost:9876/`。

数据源即 Mac 本机的 Agent 目录（`~/.qoder`、`~/.codex`、`~/.claude`、`~/.pi`）。注意 server.js 在 Linux 上运行时会额外扫描 `/Users/<用户>`（Mac home），因此同一份代码若跑在 Fedora 里会把 Fedora 和 Mac 两边的会话混在一起；现在只在 Mac 上跑，看到的就是 Mac 的数据。

## 服务管理

服务由 launchd 管理（`~/Library/LaunchAgents/com.agent-manager.plist`，`KeepAlive=true`，开机自启）。

从 Mac 重启服务：

```bash
launchctl kickstart -k gui/$(id -u)/com.agent-manager
```

停止 / 启动：

```bash
launchctl bootout gui/$(id -u)/com.agent-manager      # 停止（重启前需重新 bootstrap）
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.agent-manager.plist
```

禁止事项：
- 禁止用 nohup / 手动 `node server.js` 启动服务。
- 禁止只 kill 进程后就认为完成——launchd 的 KeepAlive 会自动拉起。
- 禁止再在 Fedora 里启动同一服务；Fedora 侧的 `agent-manager.service` 已 stop + disable，否则会和 Mac 抢 9876 端口。

验证：

```bash
launchctl list | grep agent-manager                              # 应为运行中的 PID
curl -s -o /dev/null -w "%{http_code}" http://localhost:9876/    # 应为 200
```

日志：`~/.agent-manager/service.log`。

## 开发

```bash
npm test        # 等价于 node --test，改完代码务必先跑
```

关键实现细节见 `README.md`（增量扫描缓存、搜索缓存与分块、预览轻量化、realpath 防软链等）。改服务端逻辑时注意：`state` 是内存快照，只有 `/api/refresh` 会重扫；搜索/预览的失效判断都依赖磁盘真实 stat。
