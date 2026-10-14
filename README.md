# Agent 会话管理器

单文件 Node 服务（`server.js`），把本机各 Coding Agent 的会话记录集中到一个网页里浏览、搜索和清理。
端口 `9876`，仅监听 `127.0.0.1`。

## 运行方式

由 macOS launchd 用户级 LaunchAgent 管理（`~/Library/LaunchAgents/com.agent-manager.plist`，`KeepAlive=true`，开机自启）。

```bash
# 重启
launchctl kickstart -k gui/$(id -u)/com.agent-manager

# 停止 / 启动
launchctl bootout gui/$(id -u)/com.agent-manager
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.agent-manager.plist

# 验证
launchctl list | grep agent-manager
curl -s -o /dev/null -w "%{http_code}\n" http://localhost:9876/
```

日志：`~/.agent-manager/service.log`

> 不要用 `nohup` / 手动 `node server.js` 启动（会和 launchd 抢端口）；不要 `kill` 后当作已停止（KeepAlive 会自动拉起）。
> `agent-manager.service` 是已废弃的 Fedora systemd 单元，仅作存档，**禁止在本机 bootstrap**。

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

可用环境变量扩展：`AGENT_MANAGER_EXTRA_HOMES`（额外 home，冒号分隔）、`AGENT_MANAGER_PROJECT_ROOTS`、`AGENT_MANAGER_HOST`、`PI_PACKAGE_DIR`。

## 实现要点

- **增量扫描**：按 `path + mtime + size` 缓存每个会话的解析结果，刷新只重读变化的文件（450MB 数据从 ~7.5s 降到 ~60ms）。
- **搜索**：匹配 sessionId / 项目路径 / 标题 / 正文（单文件最多前 4MB）；先用 `rg` 批量筛出可能命中的文件，再读取候选文件生成预览，找不到 `rg` 时回退到逐文件搜索。结果按 `关键词 + agent` 缓存，并根据文件真实 stat 失效。每条结果都带命中字段或正文上下文；标题、路径等命中时附上对话开头。
- **预览**：复用本机 Pi 的 HTML 阅读器；内嵌预览默认渲染前 400 条，可在提示条点「加载全部」查看完整对话。预览过滤栏的 `Match` 会逐行列出当前搜索词在整段对话中的所有命中；点开第 400 条之后的命中时才加载完整正文并定位。内嵌页面不携带原始 JSONL。Pi 的 `dark.json` 现在用 `okhsl()` 写颜色（浏览器不认），服务端按 Pi 的 OKHSL 算法换算成 hex，避免整个预览回退成白底浅字；预览里 `#content` 关掉横向溢出、宽表格与长思考行各自收缩，不再出现没用的整页横向滚动条。
- **删除**：移入对应 home 的 `.Trash`，记录写入 `~/.agent-manager/trash.json`，可撤销。
- **安全**：仅本机 Host/Origin，写操作要求 `X-Agent-Manager: 1`；路径必须落在已登记数据目录内，并校验 realpath 防软链越权。
