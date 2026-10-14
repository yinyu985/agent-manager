#!/usr/bin/env node
// 本地 Coding Agent 会话管理器；由 macOS launchd 管理，重启方式见 AGENTS.md。
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { execFile } = require("child_process");

const PORT = 9876;
const BIND_HOST = process.env.AGENT_MANAGER_HOST || "127.0.0.1";
const HOME = os.homedir();

// 可用冒号分隔的环境变量扩展数据目录。
function uniqueExistingDirs(paths) {
  const seen = new Set();
  const out = [];
  for (const candidate of paths.filter(Boolean)) {
    try {
      const resolved = path.resolve(candidate);
      const real = fs.realpathSync(resolved);
      if (!fs.statSync(real).isDirectory() || seen.has(real)) continue;
      seen.add(real);
      out.push({ path: resolved, real });
    } catch {}
  }
  return out;
}

const EXTRA_HOMES = (process.env.AGENT_MANAGER_EXTRA_HOMES || "").split(path.delimiter).filter(Boolean);
const MAC_HOME = process.platform === "linux" ? path.join("/Users", path.basename(HOME)) : null;
const DATA_HOMES = uniqueExistingDirs([HOME, MAC_HOME, ...EXTRA_HOMES]).map((entry) => ({
  ...entry,
  name: entry.real === fs.realpathSync(HOME)
    ? (process.platform === "linux" ? "Fedora" : "Mac")
    : (entry.path.startsWith("/Users/") ? "Mac" : path.basename(entry.path)),
}));
const PROJECT_ROOTS = uniqueExistingDirs([
  ...DATA_HOMES.map((entry) => entry.path),
  ...(process.env.AGENT_MANAGER_PROJECT_ROOTS || (process.platform === "linux" ? "/workspace" : "")).split(path.delimiter).filter(Boolean),
]);

// ============================================================
// Agent 候选列表（唯一维护点：新增 Agent 往这里加一条即可被识别）
// - detect:             任一路径存在即视为已安装
// - sessions:           会话扫描规则（可选）
//     qoder-projects:   ~/.qoder/projects/<encoded>/<sid>.jsonl
//     codex-sessions:   ~/.codex/sessions/**/rollout-*.jsonl
//     claude-projects:  ~/.claude/projects/<encoded>/<sid>.jsonl
//     pi-sessions:      ~/.pi/agent/sessions/**/*.jsonl
// ============================================================
const AGENT_CANDIDATES = [
  { id: "qoder", name: "qoder", detect: ["~/.qoder"], sessions: { kind: "qoder-projects", dir: "~/.qoder/projects" } },
  { id: "codex", name: "codex", detect: ["~/.codex"], sessions: { kind: "codex-sessions", dir: "~/.codex/sessions" } },
  { id: "claude", name: "claude", detect: ["~/.claude"], sessions: { kind: "claude-projects", dir: "~/.claude/projects" } },
  { id: "pi", name: "Pi", detect: ["~/.pi/agent"], sessions: { kind: "pi-sessions", dir: "~/.pi/agent/sessions" } },
];

// ---------------- 基础工具 ----------------
function expandHome(p, dataHome = HOME) {
  return p.replace(/^~(?=$|\/)/, dataHome);
}

// 路径必须位于已登记的数据目录或项目目录内，防止越权。
function safeResolve(p) {
  if (typeof p !== "string" || !p) return null;
  const resolved = path.resolve(expandHome(p));
  for (const root of PROJECT_ROOTS) {
    // 登记目录可能本身是软链（如 macOS 的 /var/folders → /private/var/folders），
    // realpath 后的路径也要放行。
    for (const base of [root.path, root.real]) {
      if (resolved === base || resolved.startsWith(base + path.sep)) return resolved;
    }
  }
  return null;
}

// 在 safeResolve 基础上校验真实路径：文件被替换成指向登记目录之外的软链时拒绝读写
function safeResolveReal(p) {
  const resolved = safeResolve(p);
  if (!resolved) return null;
  try {
    return safeResolve(fs.realpathSync(resolved)) ? resolved : null;
  } catch {
    return null;
  }
}

function dataHomeForPath(p) {
  const resolved = path.resolve(p);
  return DATA_HOMES.find((home) => resolved === home.path || resolved.startsWith(home.path + path.sep)) || DATA_HOMES[0];
}

function statOf(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

// 先记录原路径，再移动文件；重启服务后仍可撤销。
const TRASH_JOURNAL = path.join(HOME, ".agent-manager", "trash.json");

function readTrashJournal() {
  if (!fs.existsSync(TRASH_JOURNAL)) return [];
  const records = JSON.parse(fs.readFileSync(TRASH_JOURNAL, "utf8"));
  if (!Array.isArray(records)) throw new Error("删除记录损坏，请先检查 " + TRASH_JOURNAL);
  return records;
}

function saveTrashJournal(records) {
  fs.mkdirSync(path.dirname(TRASH_JOURNAL), { recursive: true, mode: 0o700 });
  const tmp = TRASH_JOURNAL + "." + crypto.randomUUID() + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(records), { mode: 0o600 });
  fs.renameSync(tmp, TRASH_JOURNAL);
}

function moveToTrash(session) {
  const p = session.filePath;
  const trash = path.join(dataHomeForPath(p).path, ".Trash");
  fs.mkdirSync(trash, { recursive: true });
  const id = crypto.randomUUID();
  const dest = path.join(trash, "agent-manager-" + id + "-" + path.basename(p));
  const records = readTrashJournal();
  records.push({ id, originalPath: p, trashPath: dest, session, deletedAt: Date.now() });
  saveTrashJournal(records);
  try {
    try { fs.renameSync(p, dest); }
    catch (e) {
      if (e.code !== "EXDEV") throw e;
      fs.copyFileSync(p, dest, fs.constants.COPYFILE_EXCL);
      fs.unlinkSync(p);
    }
  } catch (err) {
    // 若复制成功但删除源失败，保留记录，以免遗失废纸篓文件的位置。
    if (!fs.existsSync(dest)) saveTrashJournal(records.filter((r) => r.id !== id));
    throw err;
  }
  return id;
}

function deleteSessions(paths) {
  const deletedPaths = [], failed = [], undoIds = [];
  for (const raw of new Set(paths)) {
    try {
      const p = safeResolve(raw);
      if (!p) throw new Error("路径越权");
      const target = state.sessions.find((s) => s.filePath === p);
      if (!target) throw new Error("会话不存在，请刷新后重试");
      if (!p.endsWith(".jsonl") || !fs.lstatSync(p).isFile()) throw new Error("仅允许删除普通 JSONL 会话文件");
      const real = fs.realpathSync(p);
      if (!safeResolve(real)) throw new Error("实际文件路径越权");
      undoIds.push(moveToTrash(target));
      deletedPaths.push(p);
    } catch (err) { failed.push({ path: raw, error: err.message }); }
  }
  const removed = new Set(deletedPaths);
  state.sessions = state.sessions.filter((s) => !removed.has(s.filePath));
  for (const a of state.agents) a.sessionCount = state.sessions.filter((s) => s.agent === a.id).length;
  return { deleted: deletedPaths.length, deletedPaths, failed, undoIds };
}

function restoreSessions(ids) {
  const records = readTrashJournal();
  const restoredPaths = [], restoredIds = new Set(), failed = [];
  for (const id of new Set(ids)) {
    const record = records.find((r) => r.id === id);
    try {
      if (!record) throw new Error("删除记录不存在");
      const p = safeResolve(record.originalPath);
      const trashPath = safeResolve(record.trashPath);
      if (!p || !trashPath) throw new Error("路径越权");
      const sourceHome = dataHomeForPath(p);
      const trashHome = dataHomeForPath(trashPath);
      if (sourceHome.path !== trashHome.path
        || path.dirname(trashPath) !== path.join(sourceHome.path, ".Trash")
        || !path.basename(trashPath).startsWith("agent-manager-")) throw new Error("路径越权");
      if (!safeResolve(fs.realpathSync(path.dirname(p)))) throw new Error("原目录路径越权");
      if (!fs.lstatSync(trashPath).isFile()) throw new Error("废纸篓文件不存在或类型不正确");
      // EXCL 同时防止覆盖已经重新创建的会话，以及目标符号链接。
      fs.copyFileSync(trashPath, p, fs.constants.COPYFILE_EXCL);
      fs.unlinkSync(trashPath);
      restoredPaths.push(p);
      restoredIds.add(id);
    } catch (err) {
      failed.push({ id, path: record?.originalPath || id, error: err.code === "EEXIST" ? "原路径已有文件，未覆盖" : err.message });
    }
  }
  saveTrashJournal(records.filter((r) => !restoredIds.has(r.id)));
  if (restoredPaths.length) rescan();
  return { restoredPaths, failed };
}

// 废纸篓里已被手动清空的文件，从日志里剔除，避免日志无限增长
function pruneTrashJournal() {
  try {
    const records = readTrashJournal();
    const alive = records.filter((r) => fs.existsSync(r.trashPath));
    if (alive.length !== records.length) saveTrashJournal(alive);
  } catch {}
}

function listDir(p) {
  try {
    return fs.readdirSync(p, { withFileTypes: true });
  } catch {
    return [];
  }
}

function readText(p) {
  try {
    return fs.readFileSync(p, "utf-8");
  } catch {
    return null;
  }
}

// 只读文件头部参与全文搜索，避免被超大文件拖垮
function readTextHead(p, max) {
  try {
    const fd = fs.openSync(p, "r");
    try {
      const size = Math.min(max, fs.fstatSync(fd).size);
      const buf = Buffer.alloc(size);
      fs.readSync(fd, buf, 0, size, 0);
      return buf.toString("utf-8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function parseJsonLines(content) {
  const records = [];
  for (const line of content.split("\n")) {
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value)) records.push(value);
    } catch {} // 活跃会话末尾可能尚未写完。
  }
  return records;
}

function isConversationMessage(message) {
  return message && (message.role === "user" || message.role === "assistant");
}

// 提取消息里的纯文本（字符串或 content 块数组），用于生成列表摘要
function textOfContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (b && typeof b === "object" && ["text", "input_text", "output_text"].includes(b.type) && typeof b.text === "string" ? b.text : ""))
    .join(" ");
}

// 取第一条用户消息的前 200 字符作为会话摘要；current 为 null 表示尚未遇到
function pickSummary(record, current) {
  if (current !== null) return current;
  if (!record || record.isMeta || !isConversationMessage({ role: record.message?.role || record.type })) return null;
  if ((record.message?.role || record.type) !== "user") return null;
  const t = textOfContent(record.message?.content).replace(/\s+/g, " ").trim();
  return t ? t.slice(0, 200) : null;
}

// ---------------- 扫描缓存（增量扫描） ----------------
// key = filePath；文件 mtime/size 未变时直接复用上次解析结果，避免刷新时全量重读 450MB
const scanCache = new Map();
function scanFacts(filePath, compute) {
  const st = statOf(filePath);
  const hit = st && scanCache.get(filePath);
  if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit.facts;
  const content = readText(filePath);
  if (content === null) return null;
  const facts = compute(content);
  if (st) scanCache.set(filePath, { mtime: st.mtimeMs, size: st.size, facts });
  return facts;
}

function walkFiles(root, match) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of listDir(dir)) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(p);
      else if (entry.isFile() && match(entry.name)) out.push(p);
    }
  }
  return out;
}

// ---------------- 会话扫描 ----------------
// 统一产出: { agent, sessionId, projectPath, filePath, model, size, mtime, messageCount }

// 目录名编码还原：'-' 既可能是 '/' 也可能是目录名自带的连字符，解码后用真实路径校验，不成立就保留原名
function decodeProjDir(name) {
  const decoded = name.replace(/^-/, "/").replace(/-/g, "/");
  return fs.existsSync(decoded) ? decoded : name;
}

function scanQoderProjects(agentId, dir) {
  const out = [];
  for (const projEntry of listDir(dir)) {
    if (!projEntry.isDirectory()) continue;
    const projDir = path.join(dir, projEntry.name);
    for (const f of listDir(projDir)) {
      if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
      const filePath = path.join(projDir, f.name);
      const facts = scanFacts(filePath, (content) => {
        let projectPath = null;
        let messageCount = 0;
        let summary = null;
        for (const record of parseJsonLines(content)) {
          if (record.type === "workspace-directories") {
            const dirs = record.directories;
            if (Array.isArray(dirs) && typeof dirs[0] === "string") projectPath = dirs[0];
          } else if (record.type === "user" || record.type === "assistant") {
            if (!record.isMeta && isConversationMessage({ role: record.message?.role || record.type })) messageCount++;
            if (!projectPath && typeof record.cwd === "string") projectPath = record.cwd;
            summary = pickSummary(record, summary);
          }
        }
        if (!projectPath) projectPath = decodeProjDir(projEntry.name);
        return { projectPath, messageCount, summary };
      });
      if (!facts || facts.messageCount === 0) continue;
      const st = statOf(filePath);
      out.push({
        agent: agentId,
        sessionId: f.name.replace(/\.jsonl$/, ""),
        projectPath: facts.projectPath,
        filePath,
        size: st ? st.size : 0,
        mtime: st ? st.mtimeMs : 0,
        messageCount: facts.messageCount,
        summary: facts.summary,
      });
    }
  }
  return out;
}

function scanCodexSessions(agentId, dir) {
  const out = [];
  for (const filePath of walkFiles(dir, (n) => n.startsWith("rollout-") && n.endsWith(".jsonl"))) {
    const facts = scanFacts(filePath, (content) => {
      let sessionId = null;
      let projectPath = null;
      let messageCount = 0;
      let summary = null;
      for (const record of parseJsonLines(content)) {
        if (record.type === "session_meta") {
          const p = record.payload || {};
          if (typeof (p.session_id || p.id) === "string") sessionId = p.session_id || p.id;
          if (typeof p.cwd === "string") projectPath = p.cwd;
        } else if (record.type === "response_item" && record.payload?.type === "message" && isConversationMessage(record.payload)) {
          messageCount++;
          summary = pickSummary({ type: "user", isMeta: false, message: record.payload }, summary);
        }
      }
      return { sessionId, projectPath, messageCount, summary };
    });
    if (!facts) continue;
    if (!facts.sessionId) {
      facts.sessionId = path
        .basename(filePath, ".jsonl")
        .replace(/^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-/, "");
    }
    if (facts.messageCount === 0) continue;
    const st = statOf(filePath);
    out.push({
      agent: agentId,
      sessionId: facts.sessionId || path.basename(filePath),
      projectPath: facts.projectPath || "unknown",
      filePath,
      size: st ? st.size : 0,
      mtime: st ? st.mtimeMs : 0,
      messageCount: facts.messageCount,
      summary: facts.summary,
    });
  }
  return out;
}

function scanClaudeProjects(agentId, dir) {
  const out = [];
  for (const projEntry of listDir(dir)) {
    if (!projEntry.isDirectory()) continue;
    const projDir = path.join(dir, projEntry.name);
    for (const f of listDir(projDir)) {
      if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
      const filePath = path.join(projDir, f.name);
      const facts = scanFacts(filePath, (content) => {
        let projectPath = null;
        let messageCount = 0;
        let summary = null;
        for (const record of parseJsonLines(content)) {
          if (record.type === "user" || record.type === "assistant") {
            if (!record.isMeta && isConversationMessage({ role: record.message?.role || record.type })) messageCount++;
            if (!projectPath && typeof record.cwd === "string") projectPath = record.cwd;
            summary = pickSummary(record, summary);
          }
        }
        if (!projectPath) projectPath = decodeProjDir(projEntry.name);
        return { projectPath, messageCount, summary };
      });
      if (!facts || facts.messageCount === 0) continue;
      const st = statOf(filePath);
      out.push({
        agent: agentId,
        sessionId: f.name.replace(/\.jsonl$/, ""),
        projectPath: facts.projectPath,
        filePath,
        size: st ? st.size : 0,
        mtime: st ? st.mtimeMs : 0,
        messageCount: facts.messageCount,
        summary: facts.summary,
      });
    }
  }
  return out;
}

function scanPiSessions(agentId, dir) {
  const out = [];
  for (const filePath of walkFiles(dir, (name) => name.endsWith(".jsonl"))) {
    const facts = scanFacts(filePath, (content) => {
      const records = parseJsonLines(content);
      const header = records.find((r) => r.type === "session");
      if (!header || typeof header.id !== "string") return null;
      let title = null;
      let messageCount = 0;
      let summary = null;
      for (const r of records) {
        if (r.type === "session_info") title = typeof r.name === "string" ? r.name.trim() || null : null;
        else if (r.type === "message" && isConversationMessage(r.message)) {
          messageCount++;
          summary = pickSummary({ type: r.message.role, isMeta: r.isMeta, message: r.message }, summary);
        }
      }
      return { sessionId: header.id, title, messageCount, summary, projectPath: typeof header.cwd === "string" ? header.cwd : "unknown" };
    });
    if (!facts || facts.messageCount === 0) continue;
    const st = statOf(filePath);
    out.push({
      agent: agentId, sessionId: facts.sessionId, title: facts.title,
      projectPath: facts.projectPath, filePath,
      size: st?.size || 0, mtime: st?.mtimeMs || 0,
      messageCount: facts.messageCount, summary: facts.summary,
    });
  }
  return out;
}

// 全文搜索结果缓存：key = q + agent
const searchCache = new Map();

// rg 批量筛出可能命中的文件；只对候选文件读取正文并生成预览。
// 找不到 rg 或搜索失败时回退到原来的逐文件检索。
async function searchCandidateFiles(files, q) {
  const candidates = new Set();
  for (let i = 0; i < files.length;) {
    const batch = [];
    let bytes = 0;
    while (i < files.length && batch.length < 100 && bytes + Buffer.byteLength(files[i]) < 64 * 1024) {
      bytes += Buffer.byteLength(files[i]);
      batch.push(files[i++]);
    }
    if (!batch.length) batch.push(files[i++]);
    const args = ["-l", "-0", "-F", "-i", "-a", "--no-messages", "-e", q, "--", ...batch];
    const result = await new Promise((resolve) => {
      execFile(process.env.AGENT_MANAGER_RG || "rg", args, { maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
        resolve({ error, stdout });
      });
    });
    if (result.error && result.error.code !== 1) return null;
    for (const file of result.stdout.split("\0")) if (file) candidates.add(file);
  }
  return candidates;
}

// 把关键词放在结果片段的前半段；左侧栏较窄，过长的前文会把高亮挤出两行预览。
function matchContext(value, q) {
  const flat = String(value || "").replace(/\\[nrt]/g, " ").replace(/\s+/g, " ").trim();
  const at = flat.toLowerCase().indexOf(q.toLowerCase());
  if (at < 0) return { text: flat.slice(0, 180), matched: false };
  const start = Math.max(0, at - 24);
  const end = Math.min(flat.length, at + q.length + 120);
  const body = (start ? "…" : "") + flat.slice(start, end) + (end < flat.length ? "…" : "");
  return { text: body, matched: true };
}

// 只取人能读的字段，跳过 JSON 键名、ID 和图片数据；从实际包含关键词的字段生成片段。
function visibleStrings(value, out, depth = 0) {
  if (depth > 6 || out.length >= 200) return;
  if (typeof value === "string") { if (value.trim()) out.push(value); return; }
  if (Array.isArray(value)) { for (const part of value) visibleStrings(part, out, depth + 1); return; }
  if (!value || typeof value !== "object" || value.type === "image") return;
  for (const key of ["content", "text", "input_text", "output_text", "output", "stdout", "stderr", "aggregated_output", "formatted_output", "thinking", "summary", "item", "input", "arguments", "command", "cmd", "message", "payload"]) {
    if (key in value) visibleStrings(value[key], out, depth + 1);
  }
}

function snippetFromContent(content, q) {
  const needle = q.toLowerCase();
  let rawFallback = null;
  for (const line of content.split("\n")) {
    if (!line.toLowerCase().includes(needle)) continue;
    let record = null;
    try { record = JSON.parse(line); } catch {}
    if (!record || typeof record !== "object") { if (rawFallback === null) rawFallback = line; continue; }
    const role = record.message?.role || record.payload?.role || record.role || (["user", "assistant"].includes(record.type) ? record.type : "tool");
    const values = [];
    visibleStrings(record.message, values);
    visibleStrings(record.payload, values);
    visibleStrings(record, values);
    const matched = values.find((value) => value.toLowerCase().includes(needle));
    if (matched) return { ...matchContext(matched, q), role };
  }
  if (rawFallback === null) return null;
  // 活跃会话可能有尚未写完的 JSON 行；保留真实命中位置，不给空白预览。
  return { ...matchContext(rawFallback, q), source: "原始记录", matched: false };
}

function firstConversationPreview(filePath) {
  const content = readTextHead(filePath, 256 * 1024);
  if (!content) return "";
  for (const record of parseJsonLines(content)) {
    const message = record.message || (record.payload?.type === "message" ? record.payload : null);
    if (!isConversationMessage(message)) continue;
    const text = textOfContent(message.content).replace(/\s+/g, " ").trim();
    if (text) return text.slice(0, 140);
  }
  return "";
}

function metadataSnippet(session, q) {
  if (session.summary?.toLowerCase().includes(q)) return { ...matchContext(session.summary, q), role: "user" };
  const fields = [["会话标题", session.title], ["项目路径", session.projectPath], ["Session ID", session.sessionId]];
  for (const [source, value] of fields) {
    if (typeof value !== "string" || !value.toLowerCase().includes(q)) continue;
    const opening = session.summary || firstConversationPreview(session.filePath);
    return { ...matchContext(value, q), source, secondary: opening ? "开头：" + opening : "" };
  }
  return null;
}

function scanAgentSessions(agent, source) {
  const rule = agent.sessions;
  if (!rule) return [];
  const dir = expandHome(rule.dir, source.path);
  if (!fs.existsSync(dir)) return [];
  let sessions = [];
  if (rule.kind === "pi-sessions") sessions = scanPiSessions(agent.id, dir);
  else if (rule.kind === "qoder-projects") sessions = scanQoderProjects(agent.id, dir);
  else if (rule.kind === "codex-sessions") sessions = scanCodexSessions(agent.id, dir);
  else if (rule.kind === "claude-projects") sessions = scanClaudeProjects(agent.id, dir);
  return sessions.map((session) => ({ ...session, source: source.name, sourceHome: source.path }));
}

// ---------------- 全局状态 ----------------
let state = { agents: [], sessions: [], sources: [], scannedAt: 0 };

function rescan() {
  const agents = [];
  const sessions = [];
  for (const agent of AGENT_CANDIDATES) {
    const sources = DATA_HOMES.filter((source) => agent.detect.some((p) => fs.existsSync(expandHome(p, source.path))));
    if (!sources.length) continue;
    const s = sources.flatMap((source) => scanAgentSessions(agent, source));
    if (s.length === 0) continue;
    sessions.push(...s);
    agents.push({ id: agent.id, name: agent.name, sessionCount: s.length });
  }
  sessions.sort((a, b) => b.mtime - a.mtime);
  // 清理已不存在的文件缓存，避免 scanCache 随删除/重命名无限增长
  const livePaths = new Set(sessions.map((s) => s.filePath));
  for (const key of scanCache.keys()) if (!livePaths.has(key)) scanCache.delete(key);
  pruneTrashJournal();
  state = { agents, sessions, sources: DATA_HOMES.map(({ name, path: sourcePath }) => ({ name, path: sourcePath })), scannedAt: Date.now() };
  return state;
}

// Pi 的主题色现在写成 okhsl(...)，浏览器没有这个颜色函数，直接塞进 CSS 变量会让
// 背景/文字回退成默认的白底浅字。这里按 Pi 自己的算法（pi-tui oklab.js，Björn Ottosson
// 的 OKHSL 参考实现）换算成 hex，保证内嵌预览与 Pi 导出的配色一致。
const OKHSL_K1 = 0.206;
const OKHSL_K2 = 0.03;
const OKHSL_K3 = (1 + OKHSL_K1) / (1 + OKHSL_K2);
const OKLAB_LAB_TO_LMS = [[1, 0.3963377773761749, 0.2158037573099136], [1, -0.1055613458156586, -0.0638541728258133], [1, -0.0894841775298119, -1.2914855480194092]];
const OKLAB_LMS_TO_LINEAR_SRGB = [[4.0767416360759583, -3.3077115392580629, 0.2309699031821043], [-1.2684379732850315, 2.6097573492876882, -0.341319376002657], [-0.0041960761386756, -0.7034186179359362, 1.7076146940746117]];
const OKLAB_SATURATION_FIT = [
  { edge: [-1.8817031, -0.80936501], fit: [1.19086277, 1.76576728, 0.59662641, 0.75515197, 0.56771245] },
  { edge: [1.8144408, -1.19445267], fit: [0.73956515, -0.45954404, 0.08285427, 0.12541073, -0.14503204] },
  { edge: [0.13110758, 1.81333971], fit: [1.35733652, -0.00915799, -1.1513021, -0.50559606, 0.00692167] },
];
function dot3(row, values) { return row[0] * values[0] + row[1] * values[1] + row[2] * values[2]; }
function oklabToLinearSrgb(L, a, b) {
  const cubed = OKLAB_LAB_TO_LMS.map((row) => (row[0] * L + row[1] * a + row[2] * b) ** 3);
  return OKLAB_LMS_TO_LINEAR_SRGB.map((row) => dot3(row, cubed));
}
function oklabLmsSlopes(a, b) { return OKLAB_LAB_TO_LMS.map((row) => row[1] * a + row[2] * b); }
function okhslMaxSaturation(a, b) {
  const index = OKLAB_SATURATION_FIT.findIndex((entry, i) => i === 2 || entry.edge[0] * a + entry.edge[1] * b > 1);
  const [k0, k1, k2, k3, k4] = OKLAB_SATURATION_FIT[index].fit;
  const weights = OKLAB_LMS_TO_LINEAR_SRGB[index];
  const saturation = k0 + k1 * a + k2 * b + k3 * a * a + k4 * a * b;
  const slopes = oklabLmsSlopes(a, b);
  const base = slopes.map((k) => 1 + saturation * k);
  const f = dot3(weights, base.map((value) => value ** 3));
  const f1 = dot3(weights, base.map((value, i) => 3 * slopes[i] * value ** 2));
  const f2 = dot3(weights, base.map((value, i) => 6 * slopes[i] ** 2 * value));
  return saturation - (f * f1) / (f1 * f1 - 0.5 * f * f2);
}
function okhslCusp(a, b) {
  const saturation = okhslMaxSaturation(a, b);
  const lightness = Math.cbrt(1 / Math.max(...oklabToLinearSrgb(1, saturation * a, saturation * b)));
  return [lightness, lightness * saturation];
}
function okhslMaxChroma(a, b, lightness, [cuspL, cuspC]) {
  if (lightness <= cuspL) return (cuspC * lightness) / cuspL;
  const t = (cuspC * (lightness - 1)) / (cuspL - 1);
  const slopes = oklabLmsSlopes(a, b);
  const lms = slopes.map((k) => lightness + t * k);
  const cubes = lms.map((value) => value ** 3);
  const first = lms.map((value, i) => 3 * slopes[i] * value ** 2);
  const second = lms.map((value, i) => 6 * slopes[i] ** 2 * value);
  const steps = OKLAB_LMS_TO_LINEAR_SRGB.map((row) => {
    const f = dot3(row, cubes) - 1;
    const f1 = dot3(row, first);
    const f2 = dot3(row, second);
    const u = f1 / (f1 * f1 - 0.5 * f * f2);
    return u >= 0 ? -f * u : Number.MAX_VALUE;
  });
  return t + Math.min(...steps);
}
function okhslChromaStops(L, a, b) {
  const peak = okhslCusp(a, b);
  const cMax = okhslMaxChroma(a, b, L, peak);
  const k = cMax / Math.min(L * (peak[1] / peak[0]), (1 - L) * (peak[1] / (1 - peak[0])));
  const midS = 0.11516993 + 1 / (7.4477897 + 4.1590124 * b + a * (-2.19557347 + 1.75198401 * b + a * (-2.13704948 - 10.02301043 * b + a * (-4.24894561 + 5.38770819 * b + 4.69891013 * a))));
  const midT = 0.11239642 + 1 / (1.6132032 - 0.68124379 * b + a * (0.40370612 + 0.90148123 * b + a * (-0.27087943 + 0.6122399 * b + a * (0.00299215 - 0.45399568 * b - 0.14661872 * a))));
  const cMid = 0.9 * k * Math.sqrt(Math.sqrt(1 / (1 / (L * midS) ** 4 + 1 / ((1 - L) * midT) ** 4)));
  const c0 = Math.sqrt(1 / (1 / (L * 0.4) ** 2 + 1 / ((1 - L) * 0.8) ** 2));
  return [c0, cMid, cMax];
}
function okhslToHex(hue, saturation, lightness) {
  const L = (lightness * lightness + OKHSL_K1 * lightness) / (OKHSL_K3 * (lightness + OKHSL_K2));
  let lab = [L, 0, 0];
  if (L > 0 && L < 1 && saturation > 0) {
    const angle = (2 * Math.PI * (((hue % 360) + 360) % 360)) / 360;
    const a = Math.cos(angle);
    const b = Math.sin(angle);
    const [c0, cMid, cMax] = okhslChromaStops(L, a, b);
    let chroma;
    if (saturation < 0.8) {
      const t = 1.25 * saturation;
      const k1 = 0.8 * c0;
      chroma = (t * k1) / (1 - (1 - k1 / cMid) * t);
    } else {
      const t = 5 * (saturation - 0.8);
      const k1 = (0.2 * cMid ** 2 * 1.25 ** 2) / c0;
      chroma = cMid + (t * k1) / (1 - (1 - k1 / (cMax - cMid)) * t);
    }
    lab = [L, chroma * a, chroma * b];
  }
  const channel = (value) => {
    const encoded = value > 0.0031308 ? 1.055 * value ** (1 / 2.4) - 0.055 : 12.92 * value;
    return Math.round(Math.min(1, Math.max(0, encoded)) * 255).toString(16).padStart(2, "0");
  };
  return "#" + oklabToLinearSrgb(...lab).map(channel).join("");
}
// 已是浏览器认识的写法（hex / rgb() / oklch() …）就直接透传，okhsl() 走上面的换算。
const CSS_COLOR_RE = /^(#[0-9a-f]{3,8}|rgba?\(|hsla?\(|oklch\(|oklab\(|lab\(|lch\(|color\()/i;
const OKHSL_RE = /^okhsl\(\s*([+-]?[\d.]+)(?:deg)?[\s,]+([\d.]+)%[\s,]+([\d.]+)%\s*\)$/i;
function resolveThemeColor(value, vars) {
  let current = value;
  // 主题文件里颜色可以一路引用 vars 里的名字，逐层展开
  for (let depth = 0; depth < 8 && typeof current === "string"; depth++) {
    const name = current.trim();
    if (!name || !Object.hasOwn(vars, name)) break;
    current = vars[name];
  }
  if (typeof current !== "string") return null;
  const color = current.trim();
  const match = OKHSL_RE.exec(color);
  if (match) return okhslToHex(Number(match[1]), Number(match[2]) / 100, Number(match[3]) / 100);
  return CSS_COLOR_RE.test(color) ? color : null;
}

// 复用本机 Pi 的独立 HTML 阅读器；仅读取静态模板，不加载扩展或执行 CLI。
let previewAssets = null;
// 预览 HTML 缓存：key = filePath:mtime:mode，会话文件追加写入后 mtime 变化自动失效
const previewCache = new Map();
// Pi 升级后 export-html 资源会整体替换，用 mtime+size 指纹判断是否需要重读，避免服务常驻时一直用旧模板。
const TEMPLATE_ASSET_FILES = ["dist/core/export-html/template.html", "dist/core/export-html/template.css", "dist/core/export-html/template.js", "dist/core/export-html/vendor/marked.min.js", "dist/core/export-html/vendor/highlight.min.js", "dist/modes/interactive/theme/dark.json"];
function templateFingerprint(root) {
  const parts = [];
  for (const rel of TEMPLATE_ASSET_FILES) {
    try {
      const st = fs.statSync(path.join(root, rel));
      parts.push(rel + ":" + st.mtimeMs + ":" + st.size);
    } catch {
      parts.push(rel + ":missing");
    }
  }
  return parts.join("|");
}
function loadPreviewAssets() {
  if (previewAssets && templateFingerprint(previewAssets.root) === previewAssets.fingerprint) return previewAssets;
  const roots = [process.env.PI_PACKAGE_DIR];
  for (const prefix of [path.resolve(path.dirname(process.execPath), ".."), "/opt/homebrew", "/usr/local", path.join(HOME, ".local")]) {
    for (const scope of ["@earendil-works", "@mariozechner"]) roots.push(path.join(prefix, "lib/node_modules", scope, "pi-coding-agent"));
  }
  // 兼容通过 npm、pnpm 或用户目录安装的 Pi 可执行文件。
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    try {
      let root = path.dirname(fs.realpathSync(path.join(dir, "pi")));
      for (let n = 0; n < 4; n++, root = path.dirname(root)) roots.push(root);
    } catch {}
  }
  for (const root of roots.filter(Boolean)) {
    const dir = path.join(root, "dist/core/export-html");
    if (!fs.existsSync(path.join(dir, "template.html"))) continue;
    const theme = JSON.parse(fs.readFileSync(path.join(root, "dist/modes/interactive/theme/dark.json"), "utf8"));
    const vars = theme.vars || {};
    const color = (value, fallback) => resolveThemeColor(value, vars) || fallback;
    const colors = Object.entries(theme.colors)
      .map(([key, value]) => "--" + key + ":" + color(value, "#d4d4d4") + ";")
      .join("\n");
    const css = fs.readFileSync(path.join(dir, "template.css"), "utf8")
      .replace("{{THEME_VARS}}", () => colors)
      .replace("{{BODY_BG}}", () => color(theme.export?.pageBg, "#18181e"))
      .replace("{{CONTAINER_BG}}", () => color(theme.export?.cardBg, "#1e1e24"))
      .replace("{{INFO_BG}}", () => color(theme.export?.infoBg, "#3c3728"));
    previewAssets = {
      root, dir, fingerprint: templateFingerprint(root),
      template: fs.readFileSync(path.join(dir, "template.html"), "utf8"), css,
      js: fs.readFileSync(path.join(dir, "template.js"), "utf8"),
      marked: fs.readFileSync(path.join(dir, "vendor/marked.min.js"), "utf8"),
      highlight: fs.readFileSync(path.join(dir, "vendor/highlight.min.js"), "utf8"),
    };
    // 模板换了，已渲染的预览 HTML 也失效，否则仍会吐出旧模板生成的缓存。
    previewCache.clear();
    return previewAssets;
  }
  throw new HttpError(503, "未找到 Pi 的导出模板，请安装 Pi，或通过 PI_PACKAGE_DIR 指定安装目录。");
}

function sessionPreviewData(session, content) {
  const records = parseJsonLines(content);
  const timestamp = (value) => {
    const ms = typeof value === "number" ? value : Date.parse(value);
    return new Date(Number.isFinite(ms) ? ms : session.mtime || 0).toISOString();
  };
  const header = { type: "session", version: 3, id: session.sessionId, cwd: session.projectPath, timestamp: timestamp(records[0]?.timestamp) };
  if (session.agent === "pi") {
    const originalHeader = records.find((r) => r.type === "session");
    const entries = records.filter((r) => r.type !== "session" && typeof r.id === "string" && (r.type !== "message" || r.message));
    return { header: originalHeader || header, entries, leafId: entries.at(-1)?.id || null, sourceJsonl: content };
  }
  const entries = [];
  let model;
  const add = (message, record) => {
    const id = "message-" + entries.length;
    const time = timestamp(record.timestamp || message.timestamp);
    entries.push({ type: "message", id, parentId: entries.at(-1)?.id || null, timestamp: time,
      message: { ...message, timestamp: Date.parse(time), ...(message.role === "assistant" && !message.model && model ? { model } : {}) } });
  };
  const toolArgs = (value) => {
    if (value && typeof value === "object") return value;
    try { const parsed = JSON.parse(value); if (parsed && typeof parsed === "object") return parsed; } catch {}
    return { input: String(value || "") };
  };
  const normalizeContent = (value) => {
    if (typeof value === "string") return [{ type: "text", text: value }];
    if (!Array.isArray(value)) return [];
    return value.flatMap((block) => {
      if (typeof block === "string") return [{ type: "text", text: block }];
      if (!block) return [];
      if (["text", "input_text", "output_text"].includes(block.type) && typeof block.text === "string") return [{ type: "text", text: block.text }];
      if (block.type === "thinking" && typeof block.thinking === "string") return [{ type: "thinking", thinking: block.thinking }];
      if (block.type === "tool_use") return [{ type: "toolCall", id: block.id, name: block.name, arguments: toolArgs(block.input) }];
      if (block.type === "image" && block.source?.type === "base64") return [{ type: "image", data: block.source.data, mimeType: block.source.media_type }];
      return [];
    });
  };
  for (const record of records) {
    if (record.isMeta) continue;
    if (record.type === "turn_context" && typeof record.payload?.model === "string") model = record.payload.model;
    if (record.type === "response_item" && record.payload) {
      const p = record.payload;
      if (p.type === "message" && isConversationMessage(p)) add({ role: p.role, content: normalizeContent(p.content) }, record);
      else if (p.type === "function_call" || p.type === "custom_tool_call") add({ role: "assistant", content: [{ type: "toolCall", id: p.call_id, name: p.name, arguments: toolArgs(p.arguments ?? p.input) }] }, record);
      else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") add({ role: "toolResult", toolCallId: p.call_id, content: normalizeContent(typeof p.output === "object" && !Array.isArray(p.output) ? JSON.stringify(p.output) : p.output) }, record);
      else if (p.type === "reasoning" && Array.isArray(p.summary)) {
        const thinking = p.summary.map((part) => part.text || "").join("\n");
        if (thinking) add({ role: "assistant", content: [{ type: "thinking", thinking }] }, record);
      }
    } else if ((record.type === "user" || record.type === "assistant") && record.message) {
      const message = record.message;
      const role = message.role || record.type;
      if (!isConversationMessage({ role })) continue;
      const parts = normalizeContent(message.content);
      if (parts.length) add({ role, content: parts, model: message.model }, record);
      if (Array.isArray(message.content)) for (const block of message.content) {
        if (block?.type === "tool_result") add({ role: "toolResult", toolCallId: block.tool_use_id, content: normalizeContent(block.content), isError: !!block.is_error }, record);
      }
    }
  }
  return { header, entries, leafId: entries.at(-1)?.id || null, sourceJsonl: content };
}

function readableTextParts(value, parts, depth = 0) {
  if (value == null || depth > 6) return;
  if (typeof value === "string") { parts.push(value); return; }
  if (Array.isArray(value)) { for (const part of value) readableTextParts(part, parts, depth + 1); return; }
  if (typeof value !== "object" || value.type === "image") return;
  if (value.type === "toolCall" && value.arguments != null) {
    parts.push(typeof value.arguments === "string" ? value.arguments : JSON.stringify(value.arguments));
    return;
  }
  let found = false;
  for (const key of ["text", "thinking", "content", "output", "stdout", "stderr", "command", "summary", "input"]) {
    if (!Object.hasOwn(value, key)) continue;
    found = true;
    readableTextParts(value[key], parts, depth + 1);
  }
  if (!found && depth > 0) parts.push(JSON.stringify(value));
}

function matchingLinesFromEntries(entries, query) {
  const needle = query.toLowerCase();
  if (!needle) return [];
  const hits = [];
  entries.forEach((entry, index) => {
    const parts = [];
    readableTextParts(entry.type === "message" ? entry.message : entry, parts);
    let lineNumber = 0;
    for (const part of parts) for (const line of part.split(/\r\n|\n|\r/)) {
      lineNumber++;
      if (line.toLowerCase().includes(needle)) {
        hits.push({ id: entry.id, number: index + 1, line: lineNumber, role: entry.message?.role || entry.type, text: line });
      }
    }
  });
  return hits;
}

// 预览缓存键用磁盘上的真实 mtime/size，而不是可能过期的内存快照，否则会话增长后会返回旧预览
function previewCacheKey(session, previewMode) {
  const st = statOf(session.filePath);
  return session.filePath + ":" + (st ? st.mtimeMs + ":" + st.size : session.mtime) + ":" + (previewMode ? 1 : 0);
}

function renderSessionPreview(session, content, previewMode, initialSearch = "", fullPreview = false) {
  const assets = loadPreviewAssets();
  const safeSearch = previewMode && typeof initialSearch === "string" ? initialSearch.trim().slice(0, 500) : "";
  const showAll = previewMode && fullPreview;
  const cacheKey = previewCacheKey(session, previewMode) + ":full=" + (showAll ? 1 : 0) + ":q=" + safeSearch;
  const cached = previewCache.get(cacheKey);
  if (cached) return cached;
  const data = sessionPreviewData(session, content);
  const matchLines = previewMode && safeSearch ? matchingLinesFromEntries(data.entries, safeSearch) : [];
  let truncationNote = "";
  if (previewMode) {
    // 内嵌预览默认只渲染前 400 条；用户可在提示条中按需加载完整对话。
    const PREVIEW_ENTRY_CAP = 400;
    if (!showAll && data.entries.length > PREVIEW_ENTRY_CAP) {
      truncationNote = "当前预览显示前 " + PREVIEW_ENTRY_CAP + " 条消息，共 " + data.entries.length + " 条。";
      data.entries = data.entries.slice(0, PREVIEW_ENTRY_CAP);
      data.leafId = data.entries.at(-1)?.id || null;
    }
    delete data.sourceJsonl;
  }
  const renderedEntryCount = data.entries.length;
  const payload = Buffer.from(JSON.stringify(data)).toString("base64");
  // 阅读器和离线导出均禁止网络请求；JSONL 下载始终返回原始格式。
  const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
  const downloadScript = previewMode
    ? "window.downloadSessionJson = function () {};"
    : `
    window.downloadSessionJson = function () {
      const bytes = Uint8Array.from(atob(document.getElementById('session-data').textContent), c => c.charCodeAt(0));
      const data = JSON.parse(new TextDecoder().decode(bytes));
      const url = URL.createObjectURL(new Blob([data.sourceJsonl], {type:'application/x-ndjson;charset=utf-8'}));
      const a = document.createElement('a'); a.href = url; a.download = 'session.jsonl'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    };`;
  // 提示条跟着内容走，不做 fixed 浮层：预览 iframe 顶部会盖住左侧列表的搜索框。
  // 插到右侧内容区的 header-container，与左侧 sidebar 完全错开。
  const banner = truncationNote
    ? `<script>
window.addEventListener('load', function () {
  var note = document.createElement('div');
  note.className = 'preview-limit-note';
  note.setAttribute('data-truncation-note', '');
  var label = document.createElement('span');
  label.textContent = ${JSON.stringify(truncationNote)};
  var button = document.createElement('button');
  button.type = 'button';
  button.textContent = '加载全部';
  button.addEventListener('click', function () {
    button.disabled = true;
    button.textContent = '正在加载…';
    window.parent.postMessage({ type: 'agent-manager-load-all' }, '*');
  });
  note.append(label, button);
  var header = document.getElementById('header-container');
  if (header) {
    function keepNote() { if (!header.contains(note)) header.appendChild(note); }
    keepNote();
    new MutationObserver(keepNote).observe(header, { childList: true });
  } else {
    var content = document.getElementById('content') || document.body;
    content.insertBefore(note, content.firstChild);
  }
});
</script>`
    : "";
  // Pi 的搜索只过滤左侧树；右侧消息每次切换分支都会重新生成，需要同步标出正文命中词。
  const previewSearchJs = previewMode ? String.raw`
(function () {
  var input = document.getElementById('tree-search');
  var messages = document.getElementById('messages');
  if (!input || !messages) return;
  var initialQuery = ${JSON.stringify(safeSearch).replace(/</g, "\\u003c")};
  var pending = false;
  var observer = new MutationObserver(scheduleHighlight);

  function highlight() {
    pending = false;
    observer.disconnect();
    messages.querySelectorAll('mark.agent-manager-search-hit').forEach(function (mark) {
      var parent = mark.parentNode;
      mark.replaceWith(document.createTextNode(mark.textContent));
      parent.normalize();
    });
    var terms = Array.from(new Set(input.value.toLowerCase().split(/\s+/).filter(Boolean)));
    if (terms.length) {
      var walker = document.createTreeWalker(messages, NodeFilter.SHOW_TEXT);
      var nodes = [];
      for (var node; (node = walker.nextNode());) {
        if (node.nodeValue && node.parentElement && !node.parentElement.closest('button, script, style, textarea')) nodes.push(node);
      }
      nodes.forEach(function (node) {
        var value = node.nodeValue;
        var folded = value.toLowerCase();
        var start = 0;
        var fragment = document.createDocumentFragment();
        var found = false;
        while (start < value.length) {
          var at = -1;
          var length = 0;
          terms.forEach(function (term) {
            var index = folded.indexOf(term, start);
            if (index !== -1 && (at === -1 || index < at || (index === at && term.length > length))) {
              at = index;
              length = term.length;
            }
          });
          if (at === -1) break;
          if (at > start) fragment.appendChild(document.createTextNode(value.slice(start, at)));
          var mark = document.createElement('mark');
          mark.className = 'agent-manager-search-hit';
          mark.textContent = value.slice(at, at + length);
          fragment.appendChild(mark);
          start = at + length;
          found = true;
        }
        if (found) {
          if (start < value.length) fragment.appendChild(document.createTextNode(value.slice(start)));
          node.replaceWith(fragment);
        }
      });
    }
    observer.observe(messages, { childList: true, subtree: true });
  }

  function scheduleHighlight() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(highlight);
  }

  observer.observe(messages, { childList: true, subtree: true });
  input.addEventListener('input', scheduleHighlight);
  if (initialQuery) {
    input.value = initialQuery;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    setTimeout(function () {
      var first = document.querySelector('.tree-node');
      if (first) first.click();
    }, 0);
  }
  scheduleHighlight();
})();
` : "";
  const previewMatchJs = previewMode ? String.raw`
(function () {
  var input = document.getElementById('tree-search');
  var filters = document.querySelector('.sidebar-filters');
  var tree = document.getElementById('tree-container');
  var status = document.getElementById('tree-status');
  var sessionData = document.getElementById('session-data');
  if (!input || !filters || !tree || !status || !sessionData) return;

  var button = document.createElement('button');
  button.type = 'button';
  button.className = 'filter-btn';
  button.textContent = 'Match';
  button.title = 'Show every matching text line';
  filters.insertBefore(button, filters.querySelector('.sidebar-close'));

  var list = document.createElement('div');
  list.id = 'agent-manager-match-list';
  list.hidden = true;
  tree.after(list);
  var active = false;
  var renderTimer = null;
  var hits = ${JSON.stringify(matchLines).replace(/</g, "\\u003c")};
  var indexedQuery = ${JSON.stringify(safeSearch).replace(/</g, "\\u003c")};
  var renderedEntryCount = ${renderedEntryCount};

  function appendHighlightedLine(target, line, query) {
    var folded = line.toLowerCase();
    var needle = query.toLowerCase();
    var start = 0;
    for (var at; (at = folded.indexOf(needle, start)) !== -1;) {
      target.appendChild(document.createTextNode(line.slice(start, at)));
      var mark = document.createElement('mark');
      mark.textContent = line.slice(at, at + query.length);
      target.appendChild(mark);
      start = at + query.length;
    }
    target.appendChild(document.createTextNode(line.slice(start)));
  }

  function renderMatches() {
    if (!active) return;
    var query = input.value.trim().slice(0, 500);
    list.replaceChildren();
    if (!query) {
      list.textContent = 'Enter a keyword to list matching lines.';
      return;
    }
    if (query !== indexedQuery) {
      list.textContent = 'Loading matching lines…';
      window.parent.postMessage({ type: 'agent-manager-match-query', q: query }, '*');
      return;
    }
    var summary = document.createElement('div');
    summary.className = 'agent-match-summary';
    summary.textContent = hits.length + (hits.length === 1 ? ' matching line' : ' matching lines');
    list.appendChild(summary);
    var fragment = document.createDocumentFragment();
    hits.forEach(function (hit) {
      var row = document.createElement('button');
      row.type = 'button';
      row.className = 'agent-match-row';
      var meta = document.createElement('span');
      meta.className = 'agent-match-meta';
      meta.textContent = '#' + hit.number + ':' + hit.line + ' · ' + hit.role;
      var text = document.createElement('span');
      text.className = 'agent-match-text';
      appendHighlightedLine(text, hit.text, query);
      row.append(meta, text);
      row.addEventListener('click', function () {
        if (hit.number > renderedEntryCount) {
          window.parent.postMessage({ type: 'agent-manager-open-match', id: hit.id, q: query }, '*');
          return;
        }
        var target = document.getElementById('entry-' + hit.id);
        if (target) { target.scrollIntoView({ block: 'center' }); return; }
        var node = Array.from(tree.querySelectorAll('.tree-node')).find(function (item) { return item.dataset.id === hit.id; });
        if (node) node.click();
        else window.parent.postMessage({ type: 'agent-manager-open-match', id: hit.id, q: query }, '*');
      });
      fragment.appendChild(row);
    });
    list.appendChild(fragment);
  }

  function showMatches() {
    active = true;
    filters.querySelectorAll('.filter-btn').forEach(function (item) { item.classList.remove('active'); });
    button.classList.add('active');
    tree.hidden = true;
    status.hidden = true;
    list.hidden = false;
    renderMatches();
  }

  button.addEventListener('click', showMatches);
  filters.addEventListener('click', function (event) {
    var selected = event.target.closest('.filter-btn');
    if (!selected || selected === button) return;
    active = false;
    list.hidden = true;
    tree.hidden = false;
    status.hidden = false;
    clearTimeout(renderTimer);
  });
  input.addEventListener('input', function () {
    if (!active) return;
    clearTimeout(renderTimer);
    renderTimer = setTimeout(renderMatches, 150);
  });
  if (new URLSearchParams(window.location.search).get('view') === 'matches') showMatches();
})();
` : "";
  // 宽表格在窄预览里会拖出整页横向滚动条；给每张表格包一层横向滚动容器，
  // 表格保持 Pi 原本的 100% 宽度，超宽时才在自己的容器里滚动。
  const previewTableJs = previewMode ? String.raw`
(function () {
  var messages = document.getElementById('messages');
  if (!messages) return;
  function wrapTables() {
    messages.querySelectorAll('table').forEach(function (table) {
      var parent = table.parentElement;
      if (parent && parent.classList.contains('agent-manager-table')) return;
      var box = document.createElement('div');
      box.className = 'agent-manager-table';
      table.parentNode.insertBefore(box, table);
      box.appendChild(table);
    });
  }
  new MutationObserver(wrapTables).observe(messages, { childList: true, subtree: true });
  wrapTables();
})();
` : "";
  const scrollbarCss = `
* { scrollbar-width: none !important; }
*::-webkit-scrollbar { display: none !important; width: 0; height: 0; }
` + (previewMode ? `
html, body { height: 100%; overflow: hidden; }
#app { height: 100%; min-height: 0; }
#content { min-height: 0; overflow-y: scroll; overflow-x: hidden; scrollbar-width: auto !important; scrollbar-color: #777782 #25252d; }
#content::-webkit-scrollbar { display: block !important; width: 14px !important; }
#content::-webkit-scrollbar-track { background: #25252d; }
#content::-webkit-scrollbar-thumb { background: #777782; border: 3px solid #25252d; border-radius: 999px; }
#content::-webkit-scrollbar-thumb:hover { background: #a0a0aa; }
/* 思考内容里有长路径/长 token，pre-wrap 不会断词，会撑出整页横向滚动条。 */
.thinking-text { overflow-wrap: anywhere; }
/* 宽 markdown 表格会把 #content 撑出整页横向滚动条；由 previewTableJs 包一层滚动容器，
   表格自己横向滚动，窄表格仍然占满宽度。 */
.agent-manager-table { max-width: 100%; overflow-x: auto; scrollbar-width: auto !important; scrollbar-color: #777782 #25252d; }
.agent-manager-table::-webkit-scrollbar { display: block !important; height: 10px !important; }
.agent-manager-table::-webkit-scrollbar-track { background: #25252d; }
.agent-manager-table::-webkit-scrollbar-thumb { background: #777782; border: 2px solid #25252d; border-radius: 999px; }
.agent-manager-table::-webkit-scrollbar-thumb:hover { background: #a0a0aa; }
mark.agent-manager-search-hit { background: #ffdb66 !important; color: #1d2430 !important; border-radius: 2px; padding: 0 1px; }
#agent-manager-match-list { flex: 1; min-height: 0; overflow: auto; padding: 4px 8px; color: var(--text); }
#agent-manager-match-list[hidden], #tree-container[hidden], #tree-status[hidden] { display: none !important; }
.agent-match-summary { position: sticky; top: 0; z-index: 1; padding: 6px 4px 8px; background: var(--container-bg); color: var(--muted); font-size: 11px; }
.agent-match-row { display: block; width: 100%; margin: 0 0 4px; padding: 7px 8px; border: 1px solid var(--dim); border-radius: 4px; background: transparent; color: var(--text); text-align: left; cursor: pointer; font: inherit; }
.agent-match-row:hover { background: var(--selectedBg); }
.agent-match-meta { display: block; margin-bottom: 3px; color: var(--muted); font-size: 10px; }
.agent-match-text { display: block; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.5; }
.agent-match-text mark { background: #ffdb66; color: #1d2430; border-radius: 2px; }
.preview-limit-note { display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 10px; margin: 0 0 12px; padding: 8px 12px; border-radius: 6px; background: #3c3728; color: #ffd9a0; font: 12px/1.6 -apple-system, system-ui, sans-serif; text-align: center; }
.preview-limit-note button { padding: 3px 10px; border: 1px solid #cda662; border-radius: 5px; background: #57452a; color: #fff0cf; cursor: pointer; font: inherit; }
.preview-limit-note button:hover { background: #705936; }
.preview-limit-note button:disabled { opacity: .65; cursor: wait; }
.download-json-btn { display: none !important; }
` : "");
  const html = assets.template
    .replace("<head>", () => '<head><meta http-equiv="Content-Security-Policy" content="' + policy + '">')
    .replace("{{CSS}}", () => assets.css + scrollbarCss)
    .replace("{{JS}}", () => assets.js + "\n" + downloadScript + previewSearchJs + previewMatchJs + previewTableJs)
    .replace("{{SESSION_DATA}}", () => payload)
    .replace("{{MARKED_JS}}", () => assets.marked)
    .replace("{{HIGHLIGHT_JS}}", () => assets.highlight) + banner;
  if (html.length <= 2 * 1024 * 1024) {
    // 只缓存小结果，避免大 HTML 长期占用内存；超限时丢弃最老的一条
    if (previewCache.size >= 4) previewCache.delete(previewCache.keys().next().value);
    previewCache.set(cacheKey, html);
  }
  return html;
}

// ---------------- HTTP ----------------
function send(res, status, body, type = "json", headers = {}) {
  const mime = type === "html" ? "text/html; charset=utf-8" : "application/json; charset=utf-8";
  res.writeHead(status, { "Content-Type": mime, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Content-Security-Policy": "frame-ancestors 'none'; base-uri 'none'; object-src 'none'", ...headers });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 32 * 1024 * 1024) {
        reject(new HttpError(413, "请求体过大"));
        req.destroy();
        return;
      }
      body += c;
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new HttpError(400, "请求体不是合法 JSON"));
      }
    });
    req.on("error", reject);
  });
}

const LOCAL_HOSTS = new Set(["localhost:" + PORT, "127.0.0.1:" + PORT, "[::1]:" + PORT]);
function validateRequest(req) {
  const host = req.headers.host;
  if (!LOCAL_HOSTS.has(host)) throw new HttpError(403, "仅允许本机访问");
  // 从别的网页点击链接打开本机首页，浏览器也会标记为 cross-site。
  // 只允许顶层页面导航；跨站 API 请求仍然拦截。
  const homeNavigation = req.method === "GET"
    && new URL(req.url, "http://" + host).pathname === "/"
    && req.headers["sec-fetch-mode"] === "navigate"
    && req.headers["sec-fetch-dest"] === "document";
  if (req.headers["sec-fetch-site"] === "cross-site" && !homeNavigation) throw new HttpError(403, "不允许跨站请求");
  const origin = req.headers.origin;
  if (origin && origin !== "http://" + host) throw new HttpError(403, "请求来源不匹配");
  if (req.method === "POST") {
    if (req.headers["x-agent-manager"] !== "1") throw new HttpError(403, "缺少本地管理请求标识");
    if (req.url !== "/api/refresh" && (req.headers["content-type"] || "").split(";")[0].trim().toLowerCase() !== "application/json") throw new HttpError(415, "请使用 application/json");
  }
}

const server = http.createServer(async (req, res) => {
  try {
    validateRequest(req);
    const url = new URL(req.url, "http://" + req.headers.host);
    const pathname = url.pathname;
    const method = req.method;
    if (pathname === "/" && method === "GET") return send(res, 200, HTML, "html");

    if (pathname === "/api/state" && method === "GET") return send(res, 200, state);

    if (pathname === "/api/refresh" && method === "POST") return send(res, 200, rescan());

    if (pathname === "/api/session/content" && method === "GET") {
      const raw = url.searchParams.get("path") || "";
      const p = safeResolve(raw);
      if (!p) return send(res, 403, { error: "路径越权" });
      if (!state.sessions.some((s) => s.filePath === p)) return send(res, 404, { error: "会话不存在" });
      if (!safeResolveReal(p)) return send(res, 403, { error: "文件真实路径越权" });
      const content = readText(p);
      if (content === null) return send(res, 404, { error: "文件读取失败" });
      return send(res, 200, { content });
    }

    if (pathname === "/api/session/stat" && method === "GET") {
      const p = safeResolve(url.searchParams.get("path") || "");
      if (!p) return send(res, 403, { error: "路径越权" });
      if (!state.sessions.some((s) => s.filePath === p)) return send(res, 404, { error: "会话不存在" });
      const st = statOf(p);
      if (!st) return send(res, 404, { error: "文件不存在" });
      return send(res, 200, { mtime: st.mtimeMs, size: st.size });
    }

    if (pathname === "/api/session/export" && method === "GET") {
      const p = safeResolve(url.searchParams.get("path") || "");
      const session = p && state.sessions.find((s) => s.filePath === p);
      if (!session) return send(res, 404, { error: "会话不存在" });
      if (!safeResolveReal(p)) return send(res, 403, { error: "文件真实路径越权" });
      const content = readText(p);
      if (content === null) return send(res, 404, { error: "会话读取失败" });
      // inline=1 默认走轻量预览，full=1 按需显示完整对话；不带 inline 则导出完整 HTML。
      const html = renderSessionPreview(session, content, url.searchParams.get("inline") === "1", url.searchParams.get("q") || "", url.searchParams.get("full") === "1");
      const filename = (session.agent + "-" + session.sessionId).replace(/[^a-zA-Z0-9_-]/g, "_") + ".html";
      return send(res, 200, html, "html", {
        "Content-Disposition": (url.searchParams.get("inline") === "1" ? "inline" : "attachment") + '; filename="' + filename + '"',
        "X-Frame-Options": "SAMEORIGIN",
        "Content-Security-Policy": "frame-ancestors 'self'; sandbox allow-scripts allow-downloads allow-popups; base-uri 'none'; object-src 'none'",
      });
    }

    // 全文搜索：每个命中都返回可读片段，说明是正文还是会话元信息命中。
    // 分块让出事件循环 + 限制单文件读取量，避免大目录搜索把预览等请求一起卡住
    // 结果按 q+agent 缓存；签名用磁盘真实 stat，文件增长后无需刷新即失效
    if (pathname === "/api/sessions/search" && method === "GET") {
      const q = (url.searchParams.get("q") || "").toLowerCase();
      const agentId = url.searchParams.get("agent") || "";
      if (!q) return send(res, 200, { paths: [], snippets: {} });
      const scope = state.sessions.filter((s) => !agentId || s.agent === agentId);
      const stats = new Map();
      for (const s of scope) stats.set(s.filePath, statOf(s.filePath));
      const sig = scope.map((s) => {
        const st = stats.get(s.filePath);
        return s.filePath + ":" + (st ? st.mtimeMs + ":" + st.size : 0);
      }).join("|");
      const cacheKey = q + "\u0000" + agentId;
      const cached = searchCache.get(cacheKey);
      if (cached && cached.sig === sig) return send(res, 200, { paths: cached.paths, snippets: cached.snippets });
      const SEARCH_READ_CAP = 4 * 1024 * 1024;
      const paths = [];
      const snippets = {};
      const candidates = await searchCandidateFiles(scope.filter((s) => stats.get(s.filePath)).map((s) => s.filePath), q);
      for (let i = 0; i < scope.length; i++) {
        const s = scope[i];
        if (!stats.get(s.filePath)) continue; // 文件已消失
        let snippet = metadataSnippet(s, q);
        if (!snippet && (candidates === null || candidates.has(s.filePath))) {
          const content = readTextHead(s.filePath, SEARCH_READ_CAP);
          if (content) {
            // q 已小写化：先按原样查（无分配），仅当存在大小写差异时才整体小写化
            let idx = content.indexOf(q);
            if (idx < 0) idx = content.toLowerCase().indexOf(q);
            if (idx >= 0) snippet = snippetFromContent(content, q);
          }
        }
        if (snippet) { paths.push(s.filePath); snippets[s.filePath] = snippet; }
        if ((i & 7) === 7) await new Promise((resolve) => setImmediate(resolve));
      }
      if (searchCache.size >= 50) searchCache.delete(searchCache.keys().next().value);
      searchCache.set(cacheKey, { sig, paths, snippets });
      return send(res, 200, { paths, snippets });
    }

    // 批量删除（勾选多选后删除所选）
    if (pathname === "/api/sessions/delete-batch" && method === "POST") {
      const body = await readBody(req);
      if (!body || !Array.isArray(body.paths) || body.paths.some((p) => typeof p !== "string")) throw new HttpError(400, "paths 必须为路径数组");
      return send(res, 200, deleteSessions(body.paths));
    }

    if (pathname === "/api/trash" && method === "GET") {
      const records = readTrashJournal().filter((r) => fs.existsSync(r.trashPath)).map((r) => ({ id: r.id, path: r.originalPath, agent: r.session.agent, deletedAt: r.deletedAt }));
      return send(res, 200, { records: records.reverse() });
    }

    if (pathname === "/api/sessions/restore" && method === "POST") {
      const body = await readBody(req);
      if (!body || !Array.isArray(body.ids) || body.ids.some((id) => typeof id !== "string")) throw new HttpError(400, "ids 必须为数组");
      return send(res, 200, restoreSessions(body.ids));
    }

    send(res, 404, { error: "not found" });
  } catch (err) {
    console.error(err);
    // 请求体超限等情况下 socket 可能已被销毁，写入要兜底，避免 uncaughtException
    try { send(res, err.status || 500, { error: String(err && err.message ? err.message : err) }); } catch {}
  }
});

server.on("error", (err) => console.error("HTTP 服务错误:", err && err.message ? err.message : err));

// ---------------- 前端 ----------------
const HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Agent 会话管理器</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%233b6ef6'/%3E%3Ctext x='32' y='45' text-anchor='middle' font-family='Arial,sans-serif' font-size='42' font-weight='700' fill='white'%3EA%3C/text%3E%3C/svg%3E">
<style>
  :root {
    color-scheme: light dark;
    --bg: #eef2f8; --card: #ffffff; --border: #dce3ee; --text: #172538; --muted: #5f6f85;
    --accent: #315fc6; --accent-soft: #ebf1fd; --danger: #b82634;
    --sb: #b9c5d5;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #101824; --card: #182333; --border: #304058; --text: #e8eef7; --muted: #adbbcc;
      --accent: #8aafff; --accent-soft: #243b5c; --danger: #ff7781;
      --sb: #465873;
    }
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body { margin: 0; display: flex; flex-direction: column; height: 100vh; overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; background: var(--bg); color: var(--text); font-size: 14px; }

  /* 自定义滚动条 */
  * { scrollbar-width: thin; scrollbar-color: var(--sb) transparent; }
  *::-webkit-scrollbar { width: 10px; height: 10px; }
  *::-webkit-scrollbar-track { background: transparent; }
  *::-webkit-scrollbar-thumb { background: var(--sb); border-radius: 999px; border: 2px solid transparent; background-clip: padding-box; }
  *::-webkit-scrollbar-thumb:hover { background: var(--muted); background-clip: padding-box; }

  header { flex: 0 0 auto; background: var(--card); border-bottom: 1px solid var(--border); padding: 10px 16px; }
  .bar { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
  .logo { font-weight: 700; font-size: 15px; margin-right: 2px; white-space: nowrap; display: inline-flex; align-items: center; gap: 9px; letter-spacing: -.01em; }
  .brand-icon { width: 28px; height: 28px; border-radius: 7px; display: inline-grid; place-items: center; background: #315fc6; color: #fff; font: 700 18px/1 Arial, sans-serif; }
  button { font: inherit; cursor: pointer; border-radius: 6px; border: 1px solid var(--border); background: var(--card); color: var(--text); padding: 5px 12px; font-size: 13px; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .header-action { border-color: transparent; color: var(--muted); }
  .header-action:hover { background: var(--accent-soft); color: var(--text); }
  button.danger { background: transparent; border-color: var(--danger); color: var(--danger); }
  button.danger:hover { background: var(--danger); color: #fff; }
  button:disabled { opacity: .5; cursor: default; }
  #agentTabs { display: inline-flex; align-items: stretch; min-width: 0; max-width: 100%; overflow-x: auto; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); }
  #agentTabs .agent-tab { display: inline-flex; flex: 0 0 auto; align-items: center; gap: 7px; min-height: 34px; padding: 6px 12px; border: 0; border-right: 1px solid var(--border); border-radius: 0; background: transparent; color: var(--muted); font-weight: 650; white-space: nowrap; }
  #agentTabs .agent-tab:last-child { border-right: 0; border-left: 2px solid var(--border); }
  #agentTabs .agent-tab:hover { background: var(--accent-soft); color: var(--text); }
  #agentTabs .agent-tab.active, #agentTabs .agent-tab.active:hover { background: var(--card); color: var(--accent); box-shadow: inset 0 -3px 0 var(--accent); }
  #agentTabs .agent-tab .count { font-size: 11px; font-variant-numeric: tabular-nums; color: var(--muted); }
  #agentTabs .agent-tab.active .count { color: var(--accent); }
  .empty .agent-tab { color: var(--accent); }
  .empty .agent-tab:hover { background: var(--accent-soft); }
  .scanned { color: var(--muted); font-size: 12px; margin-left: auto; }

  main { --list-width: 460px; flex: 1 1 auto; min-height: 0; display: grid; grid-template-columns: minmax(280px, var(--list-width)) 8px minmax(360px, 1fr); gap: 6px; padding: 12px 16px; overflow: hidden; }
  .main-resizer { cursor: col-resize; position: relative; touch-action: none; }
  .main-resizer::after { content: ''; position: absolute; top: 0; bottom: 0; left: 3px; width: 2px; border-radius: 2px; background: var(--border); transition: background .15s; }
  .main-resizer:hover::after, .main-resizer.dragging::after { background: var(--accent); }
  .panel { background: var(--card); border: 1px solid var(--border); border-radius: 8px; display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
  .panel-head { flex: 0 0 auto; padding: 11px 16px; border-bottom: 1px solid var(--border); font-weight: 650; font-size: 13px; display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .panel-head .sub { font-weight: 400; color: var(--muted); font-size: 12px; }
  .list-toolbar { flex: 0 0 auto; display: flex; flex-direction: column; gap: 7px; padding: 12px 14px; border-bottom: 1px solid var(--border); }
  .list-toolbar:empty { display: none; }
  .tb-row { display: flex; align-items: center; gap: 7px; }
  .search { flex: 1; min-width: 0; width: 100%; font: inherit; font-size: 13px; padding: 8px 11px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg); color: var(--text); }
  .search::placeholder { color: var(--muted); }
  .search:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); background: var(--card); }
  .list { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 0; }

  /* 自绘下拉框 */
  .dd { position: relative; flex: 1; min-width: 0; }
  .dd.fixed { flex: 1 1 0; width: 0; }
  .dd-btn { width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px; text-align: left; }
  .dd-btn .dd-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dd-btn .dd-arrow { flex: 0 0 auto; color: var(--muted); font-size: 14px; line-height: 1; transition: transform .15s; }
  .dd.open .dd-arrow { transform: rotate(180deg); }
  .dd-menu { display: none; position: absolute; top: calc(100% + 4px); left: 0; right: 0; background: var(--card); border: 1px solid var(--border); border-radius: 8px; box-shadow: 0 8px 24px rgba(0,0,0,.18); max-height: 320px; overflow: auto; z-index: 100; padding: 4px; }
  .dd.open .dd-menu { display: block; }
  .dd-opt { display: block; width: 100%; padding: 7px 10px; border: 0; border-radius: 4px; cursor: pointer; font-size: 13px; text-align: left; word-break: break-all; }
  .dd-opt:hover { background: var(--accent-soft); }
  .dd-opt.active { color: var(--accent); font-weight: 600; }
  button:focus-visible, .search:focus-visible, .item:focus-within, .main-resizer:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  @media (prefers-color-scheme: dark) { button.primary { color: #101824; } }

  .item { display: flex; align-items: center; gap: 9px; border-left: 3px solid transparent; border-bottom: 1px solid var(--border); padding: 11px 12px; cursor: pointer; }
  .item:hover { background: var(--bg); }
  .item.active { border-left-color: var(--accent); background: var(--accent-soft); }
  .item .sel { flex: 0 0 auto; margin: 0; accent-color: var(--accent); cursor: pointer; width: 14px; height: 14px; }
  .item .ibody { flex: 1; min-width: 0; }
  .item .t { font-weight: 650; font-size: 13px; display: flex; align-items: baseline; gap: 6px; white-space: nowrap; overflow: hidden; }
  .item .t .badge { flex: 0 0 auto; }
  .item .t .path { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: rtl; text-align: left; }
  .item .meta { color: var(--muted); font-size: 12px; margin-top: 4px; display: flex; gap: 10px; flex-wrap: wrap; }
  .item .sum { font-size: 12px; margin-top: 3px; color: var(--text); opacity: .82; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .item .sum.snip { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; font-size: 12px; opacity: 1; color: var(--muted); margin-top: 5px; white-space: normal; line-height: 1.5; word-break: break-word; }
  .item .sum.snip .snip-text { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; max-height: 3em; overflow: hidden; }
  .item .sum.snip .snip-match, .item .sum.snip .snip-secondary { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .item .sum.snip .snip-secondary { margin-top: 2px; color: var(--text); }
  .item .sum.snip .role { color: var(--accent); font-weight: 600; margin-right: 4px; opacity: .9; }
  .item .sum.snip.fuzzy { color: var(--muted); }
  mark { background: #ffe49a; color: #243247; padding: 0 2px; border-radius: 2px; font-weight: 700; }
  /* 表格式对齐：大小 / 消息数 固定列宽，时间靠右，基线对齐消除中英文高度差 */
  .item .meta.heat { display: grid; grid-template-columns: 84px 96px 1fr; gap: 8px; align-items: baseline; line-height: 1.5; font-weight: 600; font-variant-numeric: tabular-nums; }
  .item .meta.heat span { display: block; line-height: 1.5; }
  .item .meta.heat .time { color: var(--muted); font-weight: 400; text-align: right; }
  .item .del { flex: 0 0 auto; padding: 2px 8px; font-size: 12px; border-color: transparent; color: var(--danger); background: transparent; opacity: 0; pointer-events: none; transition: opacity .15s; }
  .item:hover .del, .item:focus-within .del { opacity: 1; pointer-events: auto; }
  .item .del:hover { background: var(--danger); color: #fff; }
  @media (hover: none) { .item .del { opacity: 1; pointer-events: auto; } }
  .badge { display: inline-block; font-size: 11px; padding: 1px 6px; border-radius: 4px; background: var(--accent-soft); color: var(--accent); }
  .empty { color: var(--muted); text-align: left; padding: 24px 16px; line-height: 1.6; }

  .detail-body { flex: 1 1 auto; min-height: 0; overflow: hidden; padding: 14px; display: flex; flex-direction: column; }
  .kv { flex: 0 0 auto; display: grid; grid-template-columns: 92px 1fr; gap: 6px 12px; font-size: 13px; margin-bottom: 12px; }
  .kv .k { color: var(--muted); }
  .kv .v { word-break: break-all; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
  .kv .v.cmd { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .kv .v.cmd code { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; background: var(--accent-soft); color: var(--accent); padding: 3px 8px; border-radius: 6px; }
  .kv .v.cmd .copy { flex: 0 0 auto; padding: 2px 10px; font-size: 12px; }
  .toast { position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%); background: var(--text); color: var(--bg); padding: 8px 16px; border-radius: 8px; font-size: 13px; opacity: 0; transition: opacity .25s; pointer-events: none; z-index: 200; }
  .toast.show { opacity: .95; }
  dialog { width: min(700px, calc(100vw - 32px)); max-height: 85vh; padding: 22px; border: 1px solid var(--border); border-radius: 12px; background: var(--card); color: var(--text); }
  dialog::backdrop { background: rgba(0,0,0,.5); }
  dialog h3 { margin: 0 0 12px; }
  dialog p { color: var(--muted); line-height: 1.6; }
  .operation-list { max-height: 42vh; overflow: auto; padding: 0; list-style: none; }
  .operation-list li { padding: 10px 0; border-bottom: 1px solid var(--border); overflow-wrap: anywhere; font-size: 12px; }
  .operation-list label { display: flex; align-items: flex-start; gap: 10px; }
  .operation-list small { display: block; margin-top: 4px; color: var(--muted); }
  .operation-errors { color: var(--danger); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 20vh; overflow: auto; }
  .dialog-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; }
  .session-meta { flex: 0 0 auto; padding: 10px 14px; border-bottom: 1px solid var(--border); }
  .session-meta summary { cursor: pointer; font-size: 12px; color: var(--muted); }
  .session-meta .kv { margin: 12px 0 0; }
  .panel-head-actions { margin-left: auto; display: flex; align-items: center; gap: 6px; }
  .panel-head-actions:empty { display: none; }
  .panel-head-actions button { padding: 3px 8px; border-color: transparent; background: transparent; color: var(--muted); font-size: 12px; }
  .panel-head-actions button:hover { border-color: var(--border); background: var(--accent-soft); color: var(--accent); }
  .detail-body.preview-mode { padding: 0; }
  .session-preview { flex: 1; min-height: 0; width: 100%; border: 0; background: #18181e; }
  .detail-body.preview-mode { position: relative; }
  .preview-loading { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: var(--muted); font-size: 13px; background: var(--bg); z-index: 1; pointer-events: none; }
  main.preview-wide { grid-template-columns: 1fr; }
  main.preview-wide > .panel:first-child, main.preview-wide > .main-resizer { display: none; }

  @media (max-width: 880px) {
    body { overflow: auto; }
    main { grid-template-columns: 1fr; overflow: visible; padding: 8px; gap: 8px; }
    .main-resizer { display: none; }
    .panel { height: auto; }
    .list { max-height: 50vh; }
    .detail-body { max-height: 70vh; }
    .detail-body.preview-mode { min-height: 65vh; }
  }
  @media (prefers-reduced-motion: reduce) { .main-resizer::after, .item .del, .dd-btn .dd-arrow { transition: none; } }
</style>
</head>
<body>
<header>
  <div class="bar">
    <span class="logo"><span class="brand-icon" aria-hidden="true">A</span>Agent 会话管理器</span>
    <span id="agentTabs" role="group" aria-label="选择 Agent"></span>
    <button id="refreshBtn" class="header-action">刷新</button>
    <button id="trashBtn" class="header-action">撤销删除</button>
    <span class="scanned" id="scannedAt"></span>
  </div>
</header>
<main>
  <section class="panel">
    <div class="panel-head"><span id="listTitle">对话记录</span><span class="sub" id="listStat"></span></div>
    <div class="list-toolbar" id="listToolbar"></div>
    <div class="list" id="list"></div>
  </section>
  <div class="main-resizer" id="mainResizer" role="separator" tabindex="0" aria-orientation="vertical" aria-label="调整会话列表宽度"></div>
  <section class="panel">
    <div class="panel-head"><span id="detailTitle">详情</span><span class="panel-head-actions" id="detailHeaderActions"></span></div>
    <div class="detail-body" id="detail"><div class="empty">点击左侧条目查看详情</div></div>
  </section>
</main>
<div class="toast" id="toast"></div>
<dialog id="operationDialog">
  <h3 id="operationTitle"></h3><p id="operationHint"></p>
  <ul class="operation-list" id="operationList"></ul>
  <div class="operation-errors" id="operationErrors" role="status"></div>
  <div class="dialog-actions"><button id="operationCancel">取消</button><button class="danger" id="operationConfirm">确认</button></div>
</dialog>

<script>
var S = { agents: [], sessions: [], sources: [], scannedAt: 0 };
var cur = { agent: null, project: '', q: '', days: 0, sort: 'mtime_desc', selSession: null };
var multiMode = false;      // 多选模式开关
var selected = {};          // filePath -> true（多选模式下的勾选）
var searchPaths = null;     // null = 未搜索；对象 = 命中的 filePath 集合
var searchSnippets = {};    // filePath -> 命中上下文片段
var searchTimer = null;
var searchVersion = 0;
var searchPending = false;
var deletingPaths = {};    // 防止双击造成同一会话重复提交

function $(id) { return document.getElementById(id); }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
function clip(t, n) { return t.length > n ? t.slice(0, n) + '…' : t; }
// 搜索结果片段：转义后高亮关键词
// 高亮命中词：先整体转义，再对转义后的文本做正则替换。
// 关键词同样要先转义再作为 pattern，否则含 & < 等字符会错位。
function hiSnippet(text, q) {
  var t = esc(text);
  if (!q) return t;
  var e = esc(q).replace(/[{}.*+?^$()|[\]\\]/g, '\\$&');
  try {
    return t.replace(new RegExp(e, 'gi'), '<mark>$&</mark>');
  } catch (_) {
    return t;
  }
}
// 搜索结果片段：带上角色前缀（user/assistant），高亮命中词。
// 服务端可能返回旧格式的纯字符串（缓存或旧版本），两种都要能渲染。
var ROLE_LABELS = { user: '你', assistant: 'AI', system: '系统', tool: '工具', toolResult: '工具', developer: '系统' };
function snipHtml(snippet, q) {
  if (typeof snippet === 'string') return '<div class="sum snip"><div class="snip-text">' + hiSnippet(snippet, q) + '</div></div>';
  var role = snippet.source || ROLE_LABELS[snippet.role] || '';
  var cls = 'sum snip' + (snippet.matched === false ? ' fuzzy' : '');
  var match = (role ? '<span class="role">' + esc(role) + '</span>' : '') + hiSnippet(snippet.text || '', q);
  return '<div class="' + cls + '">' + (snippet.secondary
    ? '<div class="snip-match">' + match + '</div><div class="snip-secondary">' + esc(snippet.secondary) + '</div>'
    : '<div class="snip-text">' + match + '</div>') + '</div>';
}
function fmtSize(n) { if (n < 1024) return n + ' B'; if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'; return (n / 1048576).toFixed(1) + ' MB'; }
function fmtTime(ms) { return ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '-'; }
function toast(msg) { var t = $('toast'); t.textContent = msg; t.classList.add('show'); setTimeout(function () { t.classList.remove('show'); }, 2000); }
function selCount() { return Object.keys(selected).length; }
function api(pathname, opts) {
  opts = Object.assign({}, opts || {});
  opts.headers = Object.assign({}, opts.headers || {}, { 'X-Agent-Manager': '1' });
  return fetch(pathname, opts).then(function (res) {
    if (!res.ok) return res.text().then(function (t) { throw new Error(t); });
    return res.json();
  });
}

function agentSessions() { return cur.agent === '__all__' ? S.sessions : S.sessions.filter(function (s) { return s.agent === cur.agent; }); }

function filteredSessions() {
  var cutoff = cur.days ? Date.now() - Math.abs(cur.days) * 86400000 : 0;
  var list = agentSessions().filter(function (s) {
    if (cur.project && s.projectPath !== cur.project) return false;
    if (cur.days > 0 && s.mtime < cutoff) return false;   // 最近 N 天
    if (cur.days < 0 && s.mtime >= cutoff) return false;  // N 天前（早于该时间）
    if (cur.q && searchPaths && !searchPaths[s.filePath]) return false;
    return true;
  });
  var key = cur.sort.split('_')[0];
  var dir = cur.sort.split('_')[1] === 'asc' ? 1 : -1;
  var f = key === 'size' ? function (s) { return s.size; }
    : key === 'msgs' ? function (s) { return s.messageCount; }
    : function (s) { return s.mtime; };
  return list.sort(function (a, b) { return (f(a) - f(b)) * dir; });
}

function renderAgentTabs() {
  var html = S.agents.map(function (a) {
    return '<button class="agent-tab' + (a.id === cur.agent ? ' active' : '') + '" aria-pressed="' + (a.id === cur.agent) + '" data-agent="' + esc(a.id) + '">' +
      esc(a.name) + (a.sessionCount > 0 ? '<span class="count">' + a.sessionCount + '</span>' : '') + '</button>';
  }).join('');
  html += '<button class="agent-tab' + (cur.agent === '__all__' ? ' active' : '') + '" aria-pressed="' + (cur.agent === '__all__') + '" data-agent="__all__">全部' +
    (S.sessions.length > 0 ? '<span class="count">' + S.sessions.length + '</span>' : '') + '</button>';
  $('agentTabs').innerHTML = html;
}

var DAY_OPTS = [
  [0, '全部时间'],
  [1, '最近 1 天'], [3, '最近 3 天'], [5, '最近 5 天'], [7, '最近 7 天'], [15, '最近 15 天'], [30, '最近 30 天'],
  [-7, '7 天前'], [-15, '15 天前'], [-30, '30 天前']
];
var SORT_OPTS = [
  ['mtime_desc', '时间 新→旧'], ['mtime_asc', '时间 旧→新'],
  ['size_desc', '大小 大→小'], ['size_asc', '大小 小→大'],
  ['msgs_desc', '消息 多→少'], ['msgs_asc', '消息 少→多'],
];

function ddHtml(id, label, opts, curV, fixed) {
  return '<div class="dd' + (fixed ? ' fixed' : '') + '" id="' + id + '">' +
    '<button type="button" class="dd-btn" aria-expanded="false"><span class="dd-label">' + esc(label) + '</span><span class="dd-arrow">&#9662;</span></button>' +
    '<div class="dd-menu">' + opts.map(function (o) {
      return '<button type="button" class="dd-opt' + (String(o[0]) === String(curV) ? ' active' : '') + '" data-v="' + esc(o[0]) + '">' + esc(o[1]) + '</button>';
    }).join('') + '</div></div>';
}

function wireDd(id, onSelect) {
  var dd = $(id);
  dd.querySelector('.dd-btn').addEventListener('click', function (e) {
    e.stopPropagation();
    var open = dd.classList.contains('open');
    document.querySelectorAll('.dd.open').forEach(function (x) { x.classList.remove('open'); x.querySelector('.dd-btn').setAttribute('aria-expanded', 'false'); });
    if (!open) { dd.classList.add('open'); this.setAttribute('aria-expanded', 'true'); }
  });
  dd.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    dd.classList.remove('open');
    dd.querySelector('.dd-btn').setAttribute('aria-expanded', 'false');
    dd.querySelector('.dd-btn').focus();
  });
  dd.addEventListener('click', function (e) {
    var opt = e.target.closest('.dd-opt');
    if (!opt) return;
    onSelect(opt.dataset.v);
  });
}

function renderListToolbar() {
  var box = $('listToolbar');
  var sessions = agentSessions();
  if (!sessions.length) { box.innerHTML = ''; return; }
  var projects = [];
  sessions.forEach(function (s) { if (projects.indexOf(s.projectPath) < 0) projects.push(s.projectPath); });
  projects.sort();
  var projOpts = [['', '全部项目 (' + sessions.length + ')']].concat(projects.map(function (p) {
    return [p, p + ' (' + sessions.filter(function (s) { return s.projectPath === p; }).length + ')'];
  }));
  var projLabel = cur.project ? cur.project : '全部项目 (' + sessions.length + ')';
  var dayLabel = DAY_OPTS.filter(function (o) { return o[0] === cur.days; })[0][1];
  var sortLabel = SORT_OPTS.filter(function (o) { return o[0] === cur.sort; })[0][1];
  var n = selCount();
  var visibleCount = searchPending ? 0 : filteredSessions().length;
  // 搜索占独立一行，筛选分两行；窄侧栏里也能完整看到关键词。
  box.innerHTML =
    '<div class="tb-row">' +
      '<input type="search" class="search" id="searchBox" title="匹配 Session ID / 项目路径 / 标题 / 正文（单文件最多检索前 4MB）" placeholder="搜索对话内容、项目或 Session ID" value="' + esc(cur.q) + '">' +
    '</div>' +
    '<div class="tb-row">' +
      ddHtml('projDd', projLabel, projOpts, cur.project) +
      '<button id="multiBtn"' + (multiMode ? ' class="primary"' : '') + '>' + (multiMode ? '退出多选' : '多选') + '</button>' +
    '</div>' +
    '<div class="tb-row">' +
      ddHtml('daysDd', dayLabel, DAY_OPTS, cur.days, true) +
      ddHtml('sortDd', sortLabel, SORT_OPTS, cur.sort, true) +
    '</div>' +
    (multiMode
      ? '<div class="tb-row">' +
          '<button id="selAllBtn"' + (searchPending ? ' disabled' : '') + '>全选当前结果 (' + visibleCount + ')</button>' +
          '<button class="danger" id="delSelBtn"' + (n && !searchPending ? '' : ' disabled') + '>删除所选 (' + n + ')</button>' +
        '</div>'
      : '');
  wireDd('projDd', function (v) {
    cur.project = v;
    cur.selSession = null;
    selected = {};
    renderListToolbar();
    renderList();
    renderDetail();
  });
  wireDd('daysDd', function (v) {
    cur.days = Number(v) || 0;
    cur.selSession = null;
    selected = {};
    renderListToolbar();
    renderList();
    renderDetail();
  });
  wireDd('sortDd', function (v) {
    cur.sort = v;
    renderListToolbar();
    renderList();
  });
  $('multiBtn').addEventListener('click', function () {
    multiMode = !multiMode;
    selected = {};
    renderListToolbar();
    renderList();
  });
  var selAll = $('selAllBtn');
  if (selAll) selAll.addEventListener('click', function () {
    if (searchPending) { toast('请等搜索完成后再全选'); return; }
    var list = filteredSessions();
    var all = list.length && list.every(function (s) { return selected[s.filePath]; });
    selected = {};
    if (!all) list.forEach(function (s) { selected[s.filePath] = true; });
    renderListToolbar();
    renderList({ keepScroll: true });
  });
  var delSel = $('delSelBtn');
  if (delSel) delSel.addEventListener('click', deleteSelected);
  $('searchBox').addEventListener('input', function () {
    cur.q = this.value.trim();
    selected = {};
    searchVersion++;
    searchPending = !!cur.q;
    searchPaths = null; // 输入新关键词后旧结果立即作废，避免列表按旧结果过滤
    searchSnippets = {};
    var delBtn = $('delSelBtn');
    if (delBtn) { delBtn.disabled = true; delBtn.textContent = '删除所选 (0)'; }
    var allBtn = $('selAllBtn');
    if (allBtn) { allBtn.disabled = true; allBtn.textContent = '搜索完成后可全选'; }
    clearTimeout(searchTimer);
    if (!cur.q) {
      searchPending = false;
      if (allBtn) { allBtn.disabled = false; allBtn.textContent = '全选当前结果 (' + filteredSessions().length + ')'; }
      renderList();
      return;
    }
    renderList(); // 立即进入“搜索中…”状态，列表不再显示旧内容
    searchTimer = setTimeout(doSearch, 300);
  });
  $('searchBox').addEventListener('keydown', function (e) {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    clearTimeout(searchTimer);
    doSearch(); // 回车跳过防抖立即搜索
  });
}

// 搜索返回时只更新多选按钮；重建整个工具栏会让正在输入的搜索框失焦。
function updateMultiControls() {
  var allBtn = $('selAllBtn');
  if (allBtn && allBtn.isConnected) {
    allBtn.disabled = searchPending;
    allBtn.textContent = searchPending ? '搜索完成后可全选' : '全选当前结果 (' + filteredSessions().length + ')';
  }
  var delBtn = $('delSelBtn');
  if (delBtn && delBtn.isConnected) {
    delBtn.disabled = searchPending || !selCount();
    delBtn.textContent = '删除所选 (' + selCount() + ')';
  }
}

function doSearch() {
  var q = cur.q;
  var agent = cur.agent;
  var version = ++searchVersion;
  if (!q) { searchPending = false; searchPaths = null; updateMultiControls(); renderList(); return; }
  searchPending = true;
  searchPaths = null;
  $('listStat').textContent = '搜索中...';
  var agentParam = cur.agent === '__all__' ? '' : cur.agent;
  api('/api/sessions/search?q=' + encodeURIComponent(q) + '&agent=' + encodeURIComponent(agentParam))
    .then(function (d) {
      if (cur.q !== q || cur.agent !== agent || version !== searchVersion) return;
      searchPending = false;
      searchPaths = {};
      searchSnippets = d.snippets || {};
      d.paths.forEach(function (p) { searchPaths[p] = true; });
      selected = {};
      updateMultiControls();
      renderList();
    })
    .catch(function (e) {
      if (version !== searchVersion || cur.agent !== agent) return;
      searchPending = false; searchPaths = null; searchSnippets = {}; selected = {}; updateMultiControls(); renderList(); toast('搜索失败: ' + e.message);
    });
}

document.addEventListener('click', function () {
  document.querySelectorAll('.dd.open').forEach(function (x) { x.classList.remove('open'); x.querySelector('.dd-btn').setAttribute('aria-expanded', 'false'); });
});

// 热度：大小与消息数各占 50% 权重，合成一个颜色（越大越红，越小越绿）
function heatT(v, lo, hi) {
  var t = (Math.log(Math.max(v, 1)) - Math.log(lo)) / (Math.log(hi) - Math.log(lo));
  return Math.max(0, Math.min(1, t));
}
function heatColor(s) {
  var t = 0.5 * heatT(s.size, 10240, 2097152) + 0.5 * heatT(s.messageCount, 5, 300);
  return 'hsl(' + Math.round(120 * (1 - t)) + ',65%,45%)';
}

function renderList(opts) {
  var listEl = $('list');
  var keepScroll = listEl.scrollTop;
  renderListBody(listEl);
  // 选中/勾选/自动刷新时保持滚动位置；切换筛选、搜索、删除时回到顶部
  listEl.scrollTop = opts && opts.keepScroll ? keepScroll : 0;
}

function renderListBody(listEl) {
  if (cur.q && searchPending) {
      $('listTitle').textContent = '对话记录';
      $('listStat').textContent = '搜索中...';
      listEl.innerHTML = '<div class="empty">正在搜索对话内容，请稍候…</div>';
      return;
  }
    var list = filteredSessions();
    var searching = cur.q && searchPaths;
    $('listTitle').textContent = '对话记录';
    var scopeName = cur.agent === '__all__' ? '' : ((S.agents.find(function (a) { return a.id === cur.agent; }) || {}).name || cur.agent);
    $('listStat').textContent = searching
      ? (list.length ? '命中 ' + list.length + ' 条' : '无结果') + (scopeName ? ' · 仅 ' + scopeName : '')
      : list.length + ' / ' + agentSessions().length + ' 条';
    if (!list.length) {
      // 搜索词已经在上方的搜索框里了，空态不再重复它（长关键词会把 UI 撑爆）。
      listEl.innerHTML = '<div class="empty">' + (searching
        ? (scopeName
          ? '<b>' + esc(scopeName) + '</b> 下无匹配结果<div style="margin-top:8px"><button class="agent-tab" id="searchAllAgents" data-agent="__all__" style="pointer-events:auto">在全部 Agent 中搜索</button></div>'
          : '无匹配结果')
        : '暂无对话记录') + '</div>';
      return;
    }
    listEl.innerHTML = list.map(function (s, i) {
      var active = cur.selSession && cur.selSession.filePath === s.filePath;
      var checked = !!selected[s.filePath];
      var snippet = searching && searchSnippets[s.filePath];
      return '<div class="item' + (active ? ' active' : '') + '" data-kind="session" data-idx="' + i + '">' +
        (multiMode ? '<input type="checkbox" class="sel"' + (checked ? ' checked' : '') + '>' : '') +
        '<div class="ibody" role="button" tabindex="0">' +
        '<div class="t">' + (cur.agent === '__all__' ? '<span class="badge">' + esc(s.agent) + '</span> ' : '') + ((S.sources || []).length > 1 ? '<span class="badge">' + esc(s.source) + '</span> ' : '') + '<span class="path">' + esc(s.projectPath) + '</span></div>' +
        (snippet
          ? snipHtml(snippet, cur.q)
          : (s.summary ? '<div class="sum">' + esc(clip(s.summary, 120)) + '</div>' : '')) +
        '<div class="meta heat" style="color:' + heatColor(s) + '">' +
        '<span>' + fmtSize(s.size) + '</span>' +
        '<span>' + s.messageCount + ' 条消息</span>' +
        '<span class="time">' + fmtTime(s.mtime) + '</span></div>' +
        '</div>' +
        '<button class="del">删除</button>' +
        '</div>';
    }).join('');
}

// 各 Agent 的会话恢复命令模板
var RESUME_CMDS = {
  qoder: 'qodercli --yolo --resume ',
  codex: 'codex --yolo resume ',
  claude: 'claude --resume ',
  pi: 'pi --session ',
};
function shellQuote(value) {
  var quote = String.fromCharCode(39);
  var escapedQuote = String.fromCharCode(39, 34, 39, 34, 39);
  return quote + String(value).split(quote).join(escapedQuote) + quote;
}
function resumeCmdOf(s) {
  var tpl = RESUME_CMDS[s.agent];
  if (!tpl) return null;
  var sid = s.agent === 'pi' ? s.filePath : s.sessionId;
  var resume = tpl + shellQuote(sid);
  // 部分 CLI 只能从原项目目录恢复会话；路径加引号以兼容空格等特殊字符。
  if (s.projectPath && s.projectPath !== 'unknown') {
    return 'cd ' + shellQuote(s.projectPath) + ' && ' + resume;
  }
  return resume;
}

function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(function () { toast('已复制'); }, function () { toast('复制失败'); });
    return;
  }
  var ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); toast('已复制'); } catch (e) { toast('复制失败'); }
  document.body.removeChild(ta);
}

function renderDetail() {
  var el = $('detail');
  el.classList.toggle('preview-mode', !!cur.selSession);
  if (!cur.selSession) document.querySelector('main').classList.remove('preview-wide');
  var headerActions = $('detailHeaderActions');
  if (headerActions) headerActions.innerHTML = '';
    var s = cur.selSession;
    if (!s) { $('detailTitle').textContent = '详情'; el.innerHTML = '<div class="empty">点击左侧对话查看详情</div>'; return; }
    $('detailTitle').textContent = '对话详情';
    var cmd = resumeCmdOf(s);
    var exportUrl = '/api/session/export?path=' + encodeURIComponent(s.filePath);
    var previewUrl = exportUrl + '&inline=1' + (cur.q ? '&q=' + encodeURIComponent(cur.q) : '');
    el.innerHTML =
      '<details class="session-meta"><summary>' + esc(s.agent) + ' · ' + esc(s.title || s.projectPath) + ' · 会话信息</summary><div class="kv">' +
      '<span class="k">Agent</span><span class="v">' + esc(s.agent) + '</span>' +
      '<span class="k">数据来源</span><span class="v">' + esc(s.source || '-') + '</span>' +
      '<span class="k">项目路径</span><span class="v">' + esc(s.projectPath) + '</span>' +
      (s.title ? '<span class="k">标题</span><span class="v">' + esc(s.title) + '</span>' : '') +
      '<span class="k">文件路径</span><span class="v">' + esc(s.filePath) + '</span>' +
      '<span class="k">Session ID</span><span class="v">' + esc(s.sessionId) + '</span>' +
      (cmd ? '<span class="k">恢复命令</span><span class="v cmd"><button class="copy" id="copyCmdBtn">复制</button><code title="' + esc(cmd) + '">' + esc(cmd) + '</code></span>' : '') +
      '<span class="k">大小 / 消息</span><span class="v">' + fmtSize(s.size) + ' / ' + s.messageCount + ' 条</span>' +
      '<span class="k">修改时间</span><span class="v">' + fmtTime(s.mtime) + '</span>' +
      '</div></details>' +
      '<iframe class="session-preview" title="对话预览" id="previewFrame" sandbox="allow-scripts allow-downloads allow-popups" src="' + esc(previewUrl) + '"></iframe>' +
      '<div class="preview-loading" id="previewLoading">正在加载对话预览…</div>';
    if (headerActions) {
      headerActions.innerHTML =
        '<button id="reloadPreviewBtn" hidden>↻ 内容已更新</button>' +
        '<button id="widePreviewBtn" title="切换列表与沉浸预览">' + (document.querySelector('main').classList.contains('preview-wide') ? '↩ 返回列表' : '⛶ 放大') + '</button>';
    }
    var copyBtn = $('copyCmdBtn');
    if (copyBtn) copyBtn.addEventListener('click', function () { copyText(cmd); });
    var frame = $('previewFrame');
    var loading = $('previewLoading');
    var loadingTimer = setTimeout(function () { if (loading && loading.parentNode) loading.parentNode.removeChild(loading); }, 15000);
    frame.addEventListener('load', function () {
      clearTimeout(loadingTimer);
      if (loading && loading.parentNode) loading.parentNode.removeChild(loading);
    });
    $('reloadPreviewBtn').addEventListener('click', function () { renderDetail(); });
    $('widePreviewBtn').addEventListener('click', function () {
      var wide = document.querySelector('main').classList.toggle('preview-wide');
      this.textContent = wide ? '↩ 返回列表' : '⛶ 放大';
    });
}

window.addEventListener('message', function (event) {
  var type = event.data && event.data.type;
  if (!['agent-manager-load-all', 'agent-manager-match-query', 'agent-manager-open-match'].includes(type) || !cur.selSession) return;
  var frame = $('previewFrame');
  if (!frame || event.source !== frame.contentWindow) return;
  var url = new URL(frame.src, window.location.href);
  var before = url.href;
  if (type === 'agent-manager-load-all') {
    url.searchParams.set('full', '1');
    if (event.data.view === 'matches') url.searchParams.set('view', 'matches');
  } else if (type === 'agent-manager-match-query') {
    url.searchParams.delete('full');
    url.searchParams.delete('targetId');
    url.searchParams.delete('leafId');
    url.searchParams.set('view', 'matches');
  } else {
    if (typeof event.data.id !== 'string' || !event.data.id || event.data.id.length > 500) return;
    url.searchParams.set('full', '1');
    url.searchParams.set('view', 'matches');
    url.searchParams.set('targetId', event.data.id);
    url.searchParams.set('leafId', event.data.id);
  }
  if (typeof event.data.q === 'string') url.searchParams.set('q', event.data.q.trim().slice(0, 500));
  if (url.href !== before) frame.src = url.pathname + url.search;
});

function renderAll() {
  renderAgentTabs();
  renderListToolbar();
  renderList();
  renderDetail();
  $('scannedAt').textContent = S.scannedAt ? '扫描于 ' + fmtTime(S.scannedAt) : '';
}

function removeFromState(paths) {
  var set = {};
  paths.forEach(function (p) { set[p] = true; delete selected[p]; });
  S.sessions = S.sessions.filter(function (x) { return !set[x.filePath]; });
  S.agents.forEach(function (a) {
    a.sessionCount = S.sessions.filter(function (x) { return x.agent === a.id; }).length;
  });
  if (cur.selSession && set[cur.selSession.filePath]) cur.selSession = null;
}

var operationBusy = false;
var operationAction = null;
var operationVersion = 0;

function openOperation(title, hint, listHtml, label, action) {
  if (operationBusy) return false;
  operationVersion++;
  $('operationTitle').textContent = title;
  $('operationHint').textContent = hint;
  $('operationList').innerHTML = listHtml;
  $('operationErrors').textContent = '';
  $('operationConfirm').textContent = label;
  $('operationConfirm').disabled = !action;
  $('operationCancel').disabled = false;
  $('operationCancel').textContent = '取消';
  operationAction = action;
  if (!$('operationDialog').open) $('operationDialog').showModal();
  return true;
}

function operationResult(message, failures) {
  $('operationHint').textContent = message;
  $('operationErrors').textContent = (failures || []).map(function (f) { return f.path + '\\n' + f.error; }).join('\\n\\n');
  $('operationConfirm').disabled = true;
  $('operationCancel').textContent = '关闭';
  operationAction = null;
}

function deleteSession(s) { return performDelete([s]); }

function deleteSelected() {
  // 以当前可见列表为边界，隐藏条目永远不会加入删除请求。
  return performDelete(filteredSessions().filter(function (s) { return selected[s.filePath]; }));
}

function performDelete(sessions) {
  if (searchPending) { toast('请等搜索完成后再删除'); return Promise.resolve(); }
  sessions = sessions.filter(function (s) { return !deletingPaths[s.filePath]; });
  if (!sessions.length) return Promise.resolve();
  var paths = sessions.map(function (s) { return s.filePath; });
  paths.forEach(function (p) { deletingPaths[p] = true; });
  return api('/api/sessions/delete-batch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paths: paths }) }).then(function (d) {
    removeFromState(d.deletedPaths);
    renderAgentTabs();
    renderListToolbar();
    renderList({ keepScroll: true }); // 删除后保持滚动位置，不跳回顶部
    renderDetail();
    toast('已移入废纸篓 ' + d.deletedPaths.length + ' 条' + (d.failed.length ? '，失败 ' + d.failed.length + ' 条' : '，可撤销'));
    return d;
  }).catch(function (e) {
    toast('删除失败: ' + e.message);
    throw e;
  }).finally(function () {
    paths.forEach(function (p) { delete deletingPaths[p]; });
  });
}

function showTrashDialog() {
  if (!openOperation('撤销删除', '正在读取删除记录...', '', '恢复所选', null)) return;
  var version = operationVersion;
  api('/api/trash').then(function (d) {
    if (version !== operationVersion || !$('operationDialog').open) return;
    $('operationHint').textContent = d.records.length ? '选择需要恢复的会话。原路径已有文件时会保留现有文件，并报告冲突。' : '暂无可恢复的删除记录。';
    $('operationList').innerHTML = (d.records.length ? '<li><label><input type="checkbox" id="trashAll"><span>全选</span></label></li>' : '') + d.records.map(function (r) {
      return '<li><label><input type="checkbox" name="restoreId" value="' + esc(r.id) + '"><span>' + esc(r.agent) + ' · ' + esc(r.path) + '<small>删除于 ' + fmtTime(r.deletedAt) + '</small></span></label></li>';
    }).join('');
    var trashAll = $('trashAll');
    if (trashAll) trashAll.addEventListener('change', function () {
      var on = trashAll.checked;
      $('operationList').querySelectorAll('input[name=restoreId]').forEach(function (i) { i.checked = on; });
    });
    $('operationConfirm').disabled = !d.records.length;
    operationAction = d.records.length ? function () {
      var ids = Array.from($('operationList').querySelectorAll('input:checked')).map(function (input) { return input.value; });
      if (!ids.length) { $('operationErrors').textContent = '请先选择要恢复的会话。'; return Promise.resolve(); }
      return api('/api/sessions/restore', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: ids }) }).then(function (result) {
        operationResult('已恢复 ' + result.restoredPaths.length + ' 条' + (result.failed.length ? '，失败 ' + result.failed.length + ' 条。' : '。'), result.failed);
        return loadState();
      });
    } : null;
  }).catch(function (e) { if (version === operationVersion) operationResult('无法读取删除记录。', [{ path: '', error: e.message }]); });
}

$('operationConfirm').addEventListener('click', function () {
  if (operationBusy || !operationAction) return;
  operationBusy = true;
  $('operationConfirm').disabled = true;
  $('operationCancel').disabled = true;
  Promise.resolve().then(operationAction).catch(function (e) {
    $('operationErrors').textContent = e.message;
  }).finally(function () {
    operationBusy = false;
    $('operationConfirm').disabled = !operationAction;
    $('operationCancel').disabled = false;
  });
});
$('operationCancel').addEventListener('click', function () { if (!operationBusy) { operationVersion++; $('operationDialog').close(); } });
$('operationDialog').addEventListener('cancel', function (e) { if (operationBusy) e.preventDefault(); else operationVersion++; });
$('trashBtn').addEventListener('click', showTrashDialog);

function adoptState(d) {
  S = d;
  if (!cur.agent || (cur.agent !== '__all__' && !S.agents.some(function (a) { return a.id === cur.agent; }))) {
    cur.agent = S.agents.length ? S.agents[0].id : null;
  }
  // 刷新/恢复后保留筛选与搜索状态，只清理指向已消失数据的部分
  if (cur.project && !agentSessions().some(function (s) { return s.projectPath === cur.project; })) cur.project = '';
  if (cur.selSession) cur.selSession = S.sessions.find(function (s) { return s.filePath === cur.selSession.filePath; }) || null;
  var keptSelected = {};
  Object.keys(selected).forEach(function (p) {
    if (S.sessions.some(function (s) { return s.filePath === p; })) keptSelected[p] = true;
  });
  selected = keptSelected;
  multiMode = multiMode && Object.keys(selected).length > 0;
  searchPaths = null;
  searchSnippets = {};
  searchPending = !!cur.q; // 保留搜索词时先进入搜索中状态，避免闪一下全量列表
  searchVersion++;
  clearTimeout(searchTimer);
  renderAll();
  if (cur.q) doSearch(); // 保留的搜索词重新查一遍（服务端有缓存，通常瞬间返回）
}

function loadState() {
  return api('/api/state').then(adoptState).catch(function (e) {
    showLoadError(e);
    return null;
  });
}

// 首次加载失败时给出可见提示和重试入口，避免白屏
function showLoadError(e) {
  $('list').innerHTML = '<div class="empty">加载失败：' + esc(e && e.message ? e.message : e) + '<br><br><button id="retryLoadBtn">重试</button></div>';
  var btn = $('retryLoadBtn');
  if (btn) btn.addEventListener('click', function () { loadState(); });
}

// 原子切换 Agent，避免先重绘、后补回搜索词造成“输入框有词但没有真正搜索”的竞态。
function switchAgent(agentId, preserveQuery) {
  var query = preserveQuery ? cur.q : '';
  cur.agent = agentId;
  cur.project = '';
  cur.q = query;
  if (!preserveQuery) cur.days = 0;
  searchPaths = null;
  searchSnippets = {};
  searchPending = !!query;
  searchVersion++;
  clearTimeout(searchTimer);
  cur.selSession = null;
  multiMode = false;
  selected = {};
  renderAll();
  if (query) doSearch();
}

$('agentTabs').addEventListener('click', function (e) {
  var btn = e.target.closest('.agent-tab');
  if (!btn) return;
  switchAgent(btn.dataset.agent, false);
});

$('list').addEventListener('click', function (e) {
  // 空结果里的「在全部 Agent 中搜索」按钮：切到全部并保留搜索词重搜。
  if (e.target.closest('#searchAllAgents')) {
    e.stopPropagation();
    switchAgent('__all__', true);
    return;
  }
  var item = e.target.closest('.item');
  if (!item) return;
  var idx = parseInt(item.dataset.idx, 10);
  var s = filteredSessions()[idx];
  if (!s) return;
  if (e.target.classList.contains('sel')) {
    if (selected[s.filePath]) delete selected[s.filePath]; else selected[s.filePath] = true;
    renderListToolbar();
    renderList({ keepScroll: true });
    return;
  }
  if (e.target.classList.contains('del')) {
    deleteSession(s);
    return;
  }
  cur.selSession = s;
  renderList({ keepScroll: true });
  renderDetail();
});

$('list').addEventListener('keydown', function (e) {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('ibody')) {
    e.preventDefault();
    e.target.click();
  }
});

$('refreshBtn').addEventListener('click', function () {
  var btn = $('refreshBtn');
  btn.disabled = true;
  btn.textContent = '扫描中...';
  api('/api/refresh', { method: 'POST' }).then(function (d) {
    adoptState(d);
    toast('扫描完成');
  }).catch(function (e) {
    toast('刷新失败: ' + e.message);
  }).finally(function () {
    btn.disabled = false;
    btn.textContent = '刷新';
  });
});

// 活跃会话自动刷新：每 10s 先轻量 stat 当前选中会话，只有文件真的变了才整场增量重扫
setInterval(function () {
  if (!cur.selSession || searchPending || operationBusy) return;
  if (document.hidden || Object.keys(deletingPaths).length) return;
  var watched = cur.selSession;
  api('/api/session/stat?path=' + encodeURIComponent(watched.filePath)).then(function (st) {
    if (!st || !cur.selSession || cur.selSession.filePath !== watched.filePath) return;
    if (st.mtime <= cur.selSession.mtime) return;
    return api('/api/refresh', { method: 'POST' }).then(function (d) {
      if (!d || !Array.isArray(d.sessions)) return;
      var prevPath = cur.selSession && cur.selSession.filePath;
      var prevMtime = cur.selSession ? cur.selSession.mtime : 0;
      // 整场替换，保证列表和 Agent 计数不过期
      S.agents = d.agents; S.sessions = d.sessions; S.sources = d.sources; S.scannedAt = d.scannedAt;
      cur.selSession = prevPath ? (S.sessions.find(function (s) { return s.filePath === prevPath; }) || null) : null;
      var keptSelected = {};
      Object.keys(selected).forEach(function (p) {
        if (S.sessions.some(function (s) { return s.filePath === p; })) keptSelected[p] = true;
      });
      selected = keptSelected;
      renderAgentTabs();
      renderList({ keepScroll: true });
      $('scannedAt').textContent = S.scannedAt ? '扫描于 ' + fmtTime(S.scannedAt) : '';
      var btn = $('reloadPreviewBtn');
      if (!cur.selSession) { renderDetail(); return; }
      if (btn && cur.selSession.mtime > prevMtime) btn.hidden = false;
    });
  }).catch(function () {});
}, 10000);

// 主界面左右分栏可拖动；宽度持久化。拖动时暂时禁用 iframe 命中，避免指针被预览吞掉。
(function initMainResizer() {
  var main = document.querySelector('main');
  var handle = $('mainResizer');
  if (!main || !handle) return;
  var key = 'agent-manager:list-width';
  try {
    var saved = parseInt(localStorage.getItem(key), 10);
    if (Number.isFinite(saved)) main.style.setProperty('--list-width', saved + 'px');
  } catch (_) {}
  handle.addEventListener('pointerdown', function (e) {
    if (window.matchMedia('(max-width: 880px)').matches) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add('dragging');
    document.body.style.userSelect = 'none';
    var frame = $('previewFrame');
    if (frame) frame.style.pointerEvents = 'none';
  });
  handle.addEventListener('pointermove', function (e) {
    if (!handle.hasPointerCapture(e.pointerId)) return;
    var rect = main.getBoundingClientRect();
    var width = Math.max(280, Math.min(e.clientX - rect.left, rect.width - 380));
    main.style.setProperty('--list-width', Math.round(width) + 'px');
  });
  handle.addEventListener('keydown', function (e) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    if (window.matchMedia('(max-width: 880px)').matches) return;
    e.preventDefault();
    var current = parseInt(getComputedStyle(main).getPropertyValue('--list-width'), 10) || 460;
    var width = Math.max(280, Math.min(current + (e.key === 'ArrowLeft' ? -24 : 24), main.getBoundingClientRect().width - 380));
    main.style.setProperty('--list-width', Math.round(width) + 'px');
    try { localStorage.setItem(key, Math.round(width)); } catch (_) {}
  });
  function finishResize(e) {
    if (!handle.hasPointerCapture(e.pointerId)) return;
    handle.releasePointerCapture(e.pointerId);
    handle.classList.remove('dragging');
    document.body.style.userSelect = '';
    var frame = $('previewFrame');
    if (frame) frame.style.pointerEvents = '';
    try { localStorage.setItem(key, parseInt(getComputedStyle(main).getPropertyValue('--list-width'), 10)); } catch (_) {}
  }
  handle.addEventListener('pointerup', finishResize);
  handle.addEventListener('pointercancel', finishResize);
})();

loadState();
</script>
</body>
</html>`;

if (require.main === module) {
  rescan();
  server.listen(PORT, BIND_HOST, () => {
    console.log("Agent 会话管理器已启动: http://localhost:" + PORT);
    console.log("已发现 Agent: " + state.agents.map((a) => a.id + "(" + a.sessionCount + "会话)").join(", "));
  });
}

module.exports = { server, rescan, parseJsonLines, scanQoderProjects, scanClaudeProjects, scanCodexSessions, scanPiSessions, deleteSessions, restoreSessions, readTrashJournal, sessionPreviewData, renderSessionPreview, previewCacheKey, loadPreviewAssets, templateFingerprint, snippetFromContent, validateRequest, HTML, getState: () => state };
