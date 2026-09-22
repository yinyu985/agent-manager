const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const source = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
const jsonl = (...records) => records.map(r => JSON.stringify(r)).join('\n');
const plain = value => JSON.parse(JSON.stringify(value));

function setup(t, overrides = {}, env = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-manager-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const load = () => {
    const module = { exports: {} };
    const processProxy = Object.create(process);
    processProxy.env = { ...process.env, ...env };
    const context = vm.createContext({
      module, console: { log() {}, error() {} }, Buffer, URL, process: processProxy,
      require(name) {
        if (name === 'os') return { homedir: () => home };
        if (name === 'fs') return { ...fs, ...overrides };
        if (name === 'http') return { createServer: handler => ({ handler, on() {} }) };
        return require(name);
      },
    });
    vm.runInContext(source, context);
    return module.exports;
  };
  const write = (relative, content) => {
    const file = path.join(home, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  return { home, load, app: load(), write };
}

function frontend(app) {
  const elements = new Map();
  const stubClassList = () => ({ add() {}, remove() {}, toggle() { return false; }, contains() { return false; } });
  const el = id => {
    if (!elements.has(id)) elements.set(id, {
      handlers: {}, innerHTML: '', textContent: '', disabled: false, open: false, hidden: false,
      dataset: {}, scrollTop: 0, classList: stubClassList(), isConnected: true,
      addEventListener(name, handler) { this.handlers[name] = handler; },
      showModal() { this.open = true; }, close() { this.open = false; },
      querySelector() { return { addEventListener() {}, classList: stubClassList() }; },
      querySelectorAll() { return []; },
      removeChild() {}, parentNode: null,
    });
    return elements.get(id);
  };
  const anyEl = { classList: stubClassList(), addEventListener() {}, querySelector: () => anyEl };
  const context = vm.createContext({
    document: { getElementById: el, addEventListener() {}, querySelector: () => anyEl, querySelectorAll: () => [], createElement: () => el('__created'), body: el('__body'), hidden: false },
    setTimeout() {}, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, navigator: {}, console,
  });
  const script = app.HTML.match(/<script>([\s\S]*?)<\/script>/)[1].replace(/loadState\(\);\s*$/, '');
  vm.runInContext(script, context);
  context.renderAll = () => {};
  context.toast = () => {};
  return { context, el };
}

test('JSONL scanners tolerate reordered keys, whitespace, null and incomplete tail', t => {
  const { app, write, home } = setup(t);
  const message = { uuid: 'u', cwd: '/project-with-hyphens', type: 'user', message: { role: 'user', content: '你好' } };
  const lines = 'null\n  ' + JSON.stringify(message).replaceAll(':', ': ') + '\n{"unfinished"';
  write('.claude/projects/-project-with-hyphens/session.jsonl', lines);
  write('.qoder/projects/project/session.jsonl', lines);
  for (const scan of [app.scanClaudeProjects, app.scanQoderProjects]) {
    const name = scan === app.scanClaudeProjects ? 'claude' : 'qoder';
    const result = scan(name, path.join(home, '.' + name, 'projects'))[0];
    assert.equal(result.messageCount, 1);
    assert.equal(result.projectPath, '/project-with-hyphens');
  }
  write('.codex/sessions/rollout-test.jsonl', jsonl(
    { payload: { id: 'codex-id', cwd: '/codex-project' }, type: 'session_meta' },
    { payload: { type: 'message', role: 'developer', content: [] }, type: 'response_item' },
    { payload: { type: 'message', role: 'user', content: [] }, type: 'response_item' },
  ).replaceAll(':', ': '));
  const codex = app.scanCodexSessions('codex', path.join(home, '.codex/sessions'))[0];
  assert.equal(codex.sessionId, 'codex-id');
  assert.equal(codex.messageCount, 1);
});

test('Pi replaces OpenCode, preserves title and branch parent IDs', t => {
  const { app, write, home } = setup(t);
  const content = jsonl(
    { type: 'session', version: 3, id: 'pi-id', cwd: '/pi-project', timestamp: '2026-09-09T00:00:00Z' },
    { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: '你好' } },
    { type: 'message', id: 'b', parentId: 'a', message: { role: 'assistant', content: [{ type: 'text', text: 'first branch' }] } },
    { type: 'message', id: 'c', parentId: 'a', message: { role: 'assistant', content: [{ type: 'text', text: 'second branch' }] } },
    { type: 'session_info', id: 'd', parentId: 'c', name: 'Pi 会话' },
  );
  write('.pi/agent/sessions/project/session.jsonl', content);
  write('.config/opencode/config.json', '{}');
  write('.local/share/opencode/old.json', '{}');
  write('.copilot/config.json', '{}');
  const state = app.rescan();
  assert.deepEqual(plain(state.agents.map(a => a.id)), ['pi']);
  const session = state.sessions[0];
  assert.equal(session.title, 'Pi 会话');
  assert.equal(session.messageCount, 3);
  assert.equal(session.summary, '你好');
  // 增量扫描：文件未变时二次扫描结果一致；文件变更后缓存失效、重新解析
  const again = app.rescan();
  assert.equal(again.sessions[0].messageCount, 3);
  fs.appendFileSync(path.join(home, '.pi/agent/sessions/project/session.jsonl'),
    '\n' + jsonl({ type: 'message', id: 'e', parentId: 'd', message: { role: 'user', content: '追加' } }) + '\n');
  const third = app.rescan();
  assert.equal(third.sessions[0].messageCount, 4);
  assert.equal(third.sessions[0].summary, '你好');
  const data = app.sessionPreviewData(session, content);
  assert.equal(data.entries.find(e => e.id === 'c').parentId, 'a');
  assert.equal(data.leafId, 'd');
  assert.equal(data.sourceJsonl, content);
});

test('scan combines the Fedora home and additional legacy homes', t => {
  const legacy = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-manager-legacy-'));
  t.after(() => fs.rmSync(legacy, { recursive: true, force: true }));
  const fixture = setup(t, {}, { AGENT_MANAGER_EXTRA_HOMES: legacy });
  fixture.write('.codex/sessions/rollout-local.jsonl', jsonl(
    { type: 'session_meta', payload: { id: 'local', cwd: '/workspace/local' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [] } },
  ));
  const legacyFile = path.join(legacy, '.codex/sessions/rollout-legacy.jsonl');
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
  fs.writeFileSync(legacyFile, jsonl(
    { type: 'session_meta', payload: { id: 'legacy', cwd: legacy } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [] } },
  ));
  const state = fixture.app.rescan();
  assert.deepEqual(plain(state.sessions.map(s => s.sessionId).sort()), ['legacy', 'local']);
  assert.equal(new Set(state.sessions.map(s => s.sourceHome)).size, 2);
  assert.equal(state.agents.find(a => a.id === 'codex').sessionCount, 2);
  const deleted = fixture.app.deleteSessions([legacyFile]);
  assert.equal(deleted.deleted, 1);
  assert.ok(!fs.existsSync(legacyFile));
  const restored = fixture.app.restoreSessions(deleted.undoIds);
  assert.deepEqual(plain(restored.restoredPaths), [legacyFile]);
  assert.ok(fs.existsSync(legacyFile));
});

test('partial deletion only removes successes, persists undo and restores after restart', t => {
  let failPath;
  const fixture = setup(t, { renameSync(from, to) {
    if (from === failPath) throw Object.assign(new Error('simulated permission denial'), { code: 'EACCES' });
    fs.renameSync(from, to);
  } });
  const content = jsonl({ type: 'user', cwd: '/p', message: { role: 'user', content: 'original' } });
  const ok = fixture.write('.claude/projects/p/ok.jsonl', content);
  failPath = fixture.write('.claude/projects/p/fail.jsonl', content);
  fixture.app.rescan();
  const result = fixture.app.deleteSessions([ok, failPath, ok]);
  assert.deepEqual(plain(result.deletedPaths), [ok]);
  assert.equal(result.failed[0].path, failPath);
  assert.equal(fixture.app.getState().sessions.length, 1);
  assert.ok(fs.existsSync(failPath));
  assert.ok(!fs.existsSync(ok));
  const restarted = fixture.load();
  const restored = restarted.restoreSessions(result.undoIds);
  assert.deepEqual(plain(restored.restoredPaths), [ok]);
  assert.equal(fs.readFileSync(ok, 'utf8'), content);
  assert.equal(restarted.readTrashJournal().length, 0);
});

test('undo never overwrites a recreated session', t => {
  const { app, write } = setup(t);
  const relative = '.claude/projects/p/a.jsonl';
  const file = write(relative, jsonl({ type: 'user', message: { content: 'old' } }));
  app.rescan();
  const deleted = app.deleteSessions([file]);
  write(relative, 'new content');
  const restored = app.restoreSessions(deleted.undoIds);
  assert.equal(restored.failed.length, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), 'new content');
  assert.equal(app.readTrashJournal().length, 1);
});

test('deletion rejects a session replaced with a symlink', t => {
  const { app, write } = setup(t);
  const file = write('.claude/projects/p/a.jsonl', '{}');
  const other = write('keep.jsonl', 'keep');
  app.rescan();
  fs.unlinkSync(file);
  fs.symlinkSync(other, file);
  assert.equal(app.deleteSessions([file]).failed.length, 1);
  assert.equal(fs.readFileSync(other, 'utf8'), 'keep');
});

test('local request guard rejects forged Host, cross-origin and unmarked writes', t => {
  const { app } = setup(t);
  const req = { method: 'POST', url: '/api/sessions/delete-batch', headers: { host: 'localhost:9876', origin: 'http://localhost:9876', 'x-agent-manager': '1', 'content-type': 'application/json' } };
  assert.doesNotThrow(() => app.validateRequest(req));
  const navigation = { method: 'GET', url: '/', headers: { host: 'localhost:9876', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } };
  assert.doesNotThrow(() => app.validateRequest(navigation));
  for (const change of [
    { url: '/api/state' },
    { headers: { ...navigation.headers, 'sec-fetch-mode': 'cors' } },
    { headers: { ...navigation.headers, 'sec-fetch-dest': 'iframe' } },
    { headers: { ...navigation.headers, origin: 'http://other.example' } },
  ]) assert.throws(() => app.validateRequest({ ...navigation, ...change }));
  for (const headers of [
    { ...req.headers, host: 'evil.example:9876' },
    { ...req.headers, origin: 'http://localhost:30141' },
    { ...req.headers, origin: 'null' },
    { ...req.headers, 'sec-fetch-site': 'cross-site' },
    { ...req.headers, 'x-agent-manager': undefined },
    { ...req.headers, 'content-type': 'text/plain' },
  ]) assert.throws(() => app.validateRequest({ ...req, headers }));
});

test('HTTP routes report partial deletion and validate malformed input without listening', async t => {
  const { app, write, home } = setup(t);
  const file = write('.claude/projects/p/a.jsonl', jsonl({ type: 'user', cwd: '/p', message: { role: 'user', content: 'valid session' } }));
  app.rescan();
  const request = async body => {
    const req = new EventEmitter();
    Object.assign(req, { method: 'POST', url: '/api/sessions/delete-batch', headers: { host: '127.0.0.1:9876', 'x-agent-manager': '1', 'content-type': 'application/json' } });
    let status, response;
    const pending = app.server.handler(req, { writeHead(s) { status = s; }, end(value) { response = JSON.parse(value); } });
    req.emit('data', Buffer.from(body)); req.emit('end'); await pending;
    return { status, response };
  };
  assert.equal((await request('null')).status, 400);
  const result = await request(JSON.stringify({ paths: [file, path.join(home, 'missing.jsonl')] }));
  assert.equal(result.status, 200);
  assert.equal(result.response.deletedPaths.length, 1);
  assert.equal(result.response.failed.length, 1);
});

test('session search matches content, filters by agent and returns hits', async t => {
  const { app, write, home } = setup(t);
  write('.claude/projects/p/a.jsonl', jsonl({ type: 'user', cwd: '/p', message: { role: 'user', content: 'hello unique-needle' } }));
  write('.codex/sessions/rollout-b.jsonl', jsonl(
    { type: 'session_meta', payload: { id: 'b', cwd: '/workspace/b' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'unique-needle too' }] } },
  ));
  write('.codex/sessions/rollout-c.jsonl', jsonl(
    { type: 'session_meta', payload: { id: 'c', cwd: '/workspace/c' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [] } },
  ));
  app.rescan();
  const request = async query => {
    const req = new EventEmitter();
    Object.assign(req, { method: 'GET', url: '/api/sessions/search?' + query, headers: { host: '127.0.0.1:9876' } });
    let status, response;
    const pending = app.server.handler(req, { writeHead(s) { status = s; }, end(value) { response = JSON.parse(value); } });
    req.emit('end'); await pending;
    return { status, response };
  };
  const hit = await request('q=unique-needle');
  assert.equal(hit.status, 200);
  assert.deepEqual(plain(hit.response.paths.sort()), [
    path.join(home, '.claude/projects/p/a.jsonl'),
    path.join(home, '.codex/sessions/rollout-b.jsonl'),
  ]);
  for (const file of hit.response.paths) assert.ok(hit.response.snippets[file]?.text, '每条结果都应有可读预览');
  // 命中内容的会话应带上下文片段（解析后的纯文本 + 角色）
  const snipA = hit.response.snippets[path.join(home, '.claude/projects/p/a.jsonl')];
  assert.equal(typeof snipA, 'object');
  assert.match(snipA.text, /unique-needle/);
  assert.equal(snipA.role, 'user');
  assert.equal(snipA.matched, true);
  // 重复搜索命中缓存（签名未变）
  const again = await request('q=unique-needle');
  assert.deepEqual(plain([...again.response.paths].sort()), plain([...hit.response.paths].sort()));
  assert.deepEqual(plain(again.response.snippets), plain(hit.response.snippets));
  const onlyCodex = await request('q=unique-needle&agent=codex');
  assert.deepEqual(plain(onlyCodex.response.paths), [path.join(home, '.codex/sessions/rollout-b.jsonl')]);
  const metadataHit = await request('q=workspace%2Fb');
  const metadataPath = path.join(home, '.codex/sessions/rollout-b.jsonl');
  assert.deepEqual(plain(metadataHit.response.paths), [metadataPath]);
  assert.equal(metadataHit.response.snippets[metadataPath].source, '项目路径');
  assert.match(metadataHit.response.snippets[metadataPath].text, /workspace\/b/);
  assert.match(metadataHit.response.snippets[metadataPath].secondary, /unique-needle too/);
  const noOpening = await request('q=workspace%2Fc');
  const noOpeningPath = path.join(home, '.codex/sessions/rollout-c.jsonl');
  assert.deepEqual(plain(noOpening.response.paths), [noOpeningPath]);
  assert.match(noOpening.response.snippets[noOpeningPath].text, /workspace\/c/);
  const none = await request('q=no-such-thing');
  assert.deepEqual(none.response.paths, []);
});

test('metadata search preview shows the matching field and the conversation opening', t => {
  const { app } = setup(t);
  const { context: ui } = frontend(app);
  const html = ui.snipHtml({ source: '项目路径', text: '/work/needle', secondary: '开头：讨论部署步骤', matched: true }, 'needle');
  assert.match(html, /项目路径/);
  assert.match(html, /<mark>needle<\/mark>/);
  assert.match(html, /snip-secondary[^>]*>开头：讨论部署步骤/);
});

test('preview conversion keeps tool calls/results and excludes developer instructions', t => {
  const { app } = setup(t);
  const content = jsonl(
    { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'hidden instructions' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } },
    { type: 'response_item', payload: { type: 'function_call', name: 'bash', call_id: 'tool-1', arguments: '{"command":"pwd"}' } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'tool-1', output: '/project' } },
  );
  const data = app.sessionPreviewData({ agent: 'codex', sessionId: 'id', mtime: 1 }, content);
  assert.equal(data.entries.length, 3);
  assert.equal(data.entries[1].message.content[0].id, 'tool-1');
  assert.equal(data.entries[2].message.toolCallId, 'tool-1');
  assert.ok(!JSON.stringify(data.entries).includes('hidden instructions'));
});

test('frontend deletes directly without a confirmation dialog, only submits visible records and retains failures', async t => {
  const { app } = setup(t);
  const { context: c, el } = frontend(app);
  c.cur.agent = 'claude'; c.cur.q = 'filter'; c.searchPaths = { '/b.jsonl': true, '/c.jsonl': true };
  c.S = { agents: [{ id: 'claude' }], sessions: ['a', 'b', 'c'].map(id => ({ agent: 'claude', sessionId: id, filePath: '/' + id + '.jsonl', projectPath: '/p', mtime: 1 })) };
  c.selected = { '/a.jsonl': true, '/b.jsonl': true, '/c.jsonl': true };
  let sent;
  c.api = (url, opts) => { sent = JSON.parse(opts.body); return Promise.resolve({ deletedPaths: ['/b.jsonl'], failed: [{ path: '/c.jsonl', error: 'failure' }] }); };
  await c.deleteSelected();
  assert.equal(el('operationDialog').open, false);
  assert.deepEqual(sent.paths, ['/b.jsonl', '/c.jsonl']);
  assert.deepEqual(plain(c.S.sessions.map(s => s.filePath)), ['/a.jsonl', '/c.jsonl']);
});

test('frontend suppresses duplicate delete requests caused by a double click', async t => {
  const { app } = setup(t);
  const { context: c, el } = frontend(app);
  const session = { agent: 'pi', sessionId: 'a', filePath: '/a.jsonl', projectPath: '/p', mtime: 1 };
  c.S = { agents: [{ id: 'pi' }], sessions: [session] };
  let resolveRequest;
  let calls = 0;
  c.api = () => { calls++; return new Promise(resolve => { resolveRequest = resolve; }); };
  const first = c.deleteSession(session);
  const second = c.deleteSession(session);
  assert.equal(calls, 1);
  assert.equal(el('operationDialog').open, false);
  resolveRequest({ deletedPaths: ['/a.jsonl'], failed: [] });
  await Promise.all([first, second]);
  assert.equal(c.S.sessions.length, 0);
});

test('resume commands use correct subcommands and shell-quote paths and IDs', t => {
  const { app } = setup(t);
  const { context: c } = frontend(app);
  const base = { sessionId: 'id; echo unsafe', projectPath: '/path with spaces' };
  assert.equal(c.resumeCmdOf({ ...base, agent: 'codex' }), "cd '/path with spaces' && codex --yolo resume 'id; echo unsafe'");
  assert.equal(c.resumeCmdOf({ ...base, agent: 'claude' }), "cd '/path with spaces' && claude --resume 'id; echo unsafe'");
  assert.equal(c.resumeCmdOf({ ...base, agent: 'pi', filePath: '/pi/session.jsonl' }), "cd '/path with spaces' && pi --session '/pi/session.jsonl'");
});

test('config files are not scanned and the config editor endpoint is gone', async t => {
  const { app, write } = setup(t);
  const cfg = write('.claude/settings.json', '{"a":1}');
  const state = app.rescan();
  assert.deepEqual(plain(state.agents), []);
  assert.equal(Object.hasOwn(state, 'configs'), false);
  assert.equal(app.HTML.includes('Agent 配置'), false);
  assert.match(app.HTML, /data:image\/svg\+xml[^\n]*%3EA%3C/);
  const req = new EventEmitter();
  Object.assign(req, { method: 'POST', url: '/api/config/save', headers: { host: '127.0.0.1:9876', 'x-agent-manager': '1', 'content-type': 'application/json' } });
  let status;
  const pending = app.server.handler(req, { writeHead(s) { status = s; }, end() {} });
  req.emit('end');
  await pending;
  assert.equal(status, 404);
  assert.equal(fs.readFileSync(cfg, 'utf8'), '{"a":1}');
});

test('search and preview invalidate from real file stats even when the state snapshot is stale', async t => {
  const { app, write } = setup(t);
  const file = write('.claude/projects/p/a.jsonl', jsonl({ type: 'user', cwd: '/p', message: { role: 'user', content: 'alpha' } }));
  app.rescan();
  const stale = app.getState().sessions[0];
  const keyBefore = app.previewCacheKey(stale, true);
  const request = async query => {
    const req = new EventEmitter();
    Object.assign(req, { method: 'GET', url: '/api/sessions/search?' + query, headers: { host: '127.0.0.1:9876' } });
    let status, response;
    const pending = app.server.handler(req, { writeHead(s) { status = s; }, end(value) { response = JSON.parse(value); } });
    req.emit('end'); await pending;
    return { status, response };
  };
  assert.deepEqual((await request('q=beta')).response.paths, []); // 先入缓存
  fs.appendFileSync(file, '\n' + JSON.stringify({ type: 'user', cwd: '/p', message: { role: 'user', content: 'beta now' } }) + '\n');
  // 内存快照仍指向旧 mtime，但签名/缓存键要用磁盘真实 stat，因此应当命中新内容
  const after = await request('q=beta');
  assert.deepEqual(plain(after.response.paths), [file]);
  assert.notEqual(app.previewCacheKey(stale, true), keyBefore);
});

test('session stat returns fresh file metadata and rejects unknown paths', async t => {
  const { app, write, home } = setup(t);
  const file = write('.claude/projects/p/a.jsonl', jsonl({ type: 'user', cwd: '/p', message: { role: 'user', content: 'hi' } }));
  app.rescan();
  const request = async url => {
    const req = new EventEmitter();
    Object.assign(req, { method: 'GET', url, headers: { host: '127.0.0.1:9876' } });
    let status, response;
    const pending = app.server.handler(req, { writeHead(s) { status = s; }, end(value) { response = JSON.parse(value); } });
    req.emit('end'); await pending;
    return { status, response };
  };
  const stat = await request('/api/session/stat?path=' + encodeURIComponent(file));
  assert.equal(stat.status, 200);
  assert.equal(stat.response.size, fs.statSync(file).size);
  const missing = await request('/api/session/stat?path=' + encodeURIComponent(path.join(home, 'nope.jsonl')));
  assert.equal(missing.status, 404);
  const outside = await request('/api/session/stat?path=' + encodeURIComponent('/etc/hosts'));
  assert.equal(outside.status, 403);
});

test('adoptState keeps filters/search/selection and drops vanished entries', t => {
  const { app } = setup(t);
  const { context: c } = frontend(app);
  const session = (id, mtime) => ({ agent: 'claude', sessionId: id, filePath: '/' + id + '.jsonl', projectPath: '/p', mtime });
  c.S = { agents: [{ id: 'claude' }], sessions: [session('a', 1), session('b', 2)] };
  c.cur.agent = 'claude'; c.cur.q = 'hello'; c.cur.days = 7; c.cur.sort = 'size_asc'; c.cur.project = '/p';
  c.cur.selSession = c.S.sessions[0];
  c.selected = { '/a.jsonl': true, '/gone.jsonl': true };
  c.multiMode = true;
  c.api = () => Promise.resolve({ paths: [], snippets: {} });
  c.adoptState({ agents: [{ id: 'claude' }], sessions: [session('a', 5)] });
  assert.equal(c.cur.q, 'hello');
  assert.equal(c.cur.days, 7);
  assert.equal(c.cur.sort, 'size_asc');
  assert.equal(c.cur.project, '/p');
  assert.equal(c.cur.selSession.mtime, 5);
  assert.deepEqual(plain(c.selected), { '/a.jsonl': true });
});

test('preview assets reload when the Pi template on disk changes', t => {
  const { home, load } = setup(t);
  // 造一个假 Pi 安装目录，绝不碰真实的 Pi 安装。
  const root = path.join(home, 'fake-pi');
  const dir = path.join(root, 'dist/core/export-html');
  const themeDir = path.join(root, 'dist/modes/interactive/theme');
  fs.mkdirSync(path.join(dir, 'vendor'), { recursive: true });
  fs.mkdirSync(themeDir, { recursive: true });
  const write = (rel, text) => { fs.writeFileSync(path.join(root, rel), text); return path.join(root, rel); };
  write('dist/core/export-html/template.html', '<html>{{CSS}}{{JS}}{{SESSION_DATA}}{{MARKED_JS}}{{HIGHLIGHT_JS}}</html>');
  write('dist/core/export-html/template.css', 'body{}');
  write('dist/core/export-html/template.js', 'var a=1;');
  write('dist/core/export-html/vendor/marked.min.js', '/*marked*/');
  write('dist/core/export-html/vendor/highlight.min.js', '/*hl*/');
  write('dist/modes/interactive/theme/dark.json', JSON.stringify({ colors: {}, vars: {}, export: {} }));

  const app = setup(t, {}, { PI_PACKAGE_DIR: root }).load();
  const first = app.loadPreviewAssets();
  assert.equal(first.root, root);
  assert.match(first.fingerprint, /template\.html:\d/);
  assert.equal(app.loadPreviewAssets(), first, 'unchanged template reuses cached assets');

  // 模拟 Pi 升级：模板内容变化后指纹必须改变并重读。
  write('dist/core/export-html/template.html', '<html>UPGRADED {{CSS}}{{JS}}{{SESSION_DATA}}{{MARKED_JS}}{{HIGHLIGHT_JS}}</html>');
  const second = app.loadPreviewAssets();
  assert.notEqual(second.fingerprint, first.fingerprint);
  assert.notEqual(second, first);
  assert.match(second.template, /UPGRADED/);
});

test('preview assets are found through PI_PACKAGE_DIR', t => {
  const { home } = setup(t);
  const root = path.join(home, 'env-pi');
  const dir = path.join(root, 'dist/core/export-html');
  fs.mkdirSync(path.join(dir, 'vendor'), { recursive: true });
  fs.mkdirSync(path.join(root, 'dist/modes/interactive/theme'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'template.html'), '<html>{{CSS}}</html>');
  fs.writeFileSync(path.join(dir, 'template.css'), 'body{}');
  fs.writeFileSync(path.join(dir, 'template.js'), 'var a=1;');
  fs.writeFileSync(path.join(dir, 'vendor/marked.min.js'), '/*m*/');
  fs.writeFileSync(path.join(dir, 'vendor/highlight.min.js'), '/*h*/');
  fs.writeFileSync(path.join(root, 'dist/modes/interactive/theme/dark.json'), JSON.stringify({ colors: {}, vars: {}, export: {} }));

  const { load } = setup(t, {}, { PI_PACKAGE_DIR: root });
  const app = load();
  assert.equal(app.loadPreviewAssets().root, root);
});

test('template fingerprint reports missing assets instead of throwing', t => {
  const { app } = setup(t);
  const fp = app.templateFingerprint('/tmp/definitely-not-a-pi-install');
  assert.match(fp, /template\.html:missing/);
  assert.match(fp, /dark\.json:missing/);
});

test('search snippets strip JSONL escaping and locate the hit message', t => {
  const { app, write, home } = setup(t);
  const needle = 'vPAAS-ENV-tianji-ECE-3186-odps';
  // 命中出现在一条带引号、内嵌转义和 URL 的 assistant 消息里。
  write('.codex/sessions/rollout-x.jsonl', jsonl(
    { type: 'session_meta', payload: { id: 'x', cwd: '/workspace/x' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '环境：`' + needle + '` 变更升级 job 正在运行' }] } },
  ));
  write('.pi/agent/sessions/p/y.jsonl', jsonl(
    { type: 'session', version: 3, id: 'y', cwd: '/p' },
    { type: 'message', id: 'm1', message: { role: 'assistant', content: [{ type: 'text', text: '链接 "' + needle + '" url="http://example.com/' + needle + '"' }] } },
  ));
  app.rescan();
  const app2 = app;
  const codex = app2.snippetFromContent(
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '环境：`' + needle + '` 变更升级 job 正在运行' }] } }),
    needle.toLowerCase(),
  );
  assert.equal(typeof codex, 'object');
  assert.equal(codex.matched, true);
  assert.equal(codex.role, 'assistant');
  assert.ok(codex.text.includes(needle), 'snippet 应包含关键词原文');
  // 关键回归：不得再出现 JSONL 的转义残留
  assert.ok(!codex.text.includes('\\"'), 'snippet 不应带 \\" 转义残留');
  assert.ok(!codex.text.includes('\\n'), 'snippet 不应带 \\n 转义残留');
  assert.ok(!codex.text.includes('response_item'), 'snippet 不应暴露原始 JSON 字段名');
});

test('search snippets fall back safely on partial JSONL lines', t => {
  const { app } = setup(t);
  const partial = '{"type":"message","message":{"role":"user","content":[{"type":"text","text":"半行写入中的内容 needle-here';
  const snip = app.snippetFromContent(partial, 'needle-here');
  assert.equal(typeof snip, 'object');
  assert.ok(snip.text.includes('needle-here'));
  assert.equal(app.snippetFromContent('no match at all', 'needle-here'), null);
});

test('search snippets read codex command output nested in payload.item', t => {
  const { app } = setup(t);
  const needle = 'needle-in-stdout';
  const record = {
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      item: { type: 'CommandExecution', cmd: 'rg x', stdout: 'prefix ' + needle + ' suffix', aggregated_output: 'prefix ' + needle + ' suffix' },
    },
  };
  const snip = app.snippetFromContent(JSON.stringify(record), needle);
  assert.equal(typeof snip, 'object');
  assert.equal(snip.matched, true);
  assert.match(snip.text, /needle-in-stdout/);
  assert.ok(!snip.text.includes('aggregated_output'), '不应暴露 JSON 字段名');
});

test('search snippets choose the field containing the keyword and ignore JSON keys', t => {
  const { app } = setup(t);
  const record = {
    type: 'response_item',
    payload: { type: 'message', role: 'assistant', content: [
      { type: 'text', text: 'unrelated introduction' },
      { type: 'text', text: 'the useful needle is here' },
    ] },
  };
  const snippet = app.snippetFromContent(JSON.stringify(record), 'needle');
  assert.match(snippet.text, /useful needle/);
  assert.equal(snippet.role, 'assistant');
  assert.equal(app.snippetFromContent(JSON.stringify({ type: 'message', id: 'needle' }), 'needle'), null);
});

test('search snippets never throw on unknown record shapes', t => {
  const { app } = setup(t);
  const cases = [
    '{}',
    '[]',
    'null',
    '{"type":"event_msg","payload":{"type":"item_completed","item":null}}',
    '{"type":"response_item","payload":{"type":"message","role":"user","content":123}}',
  ];
  for (const line of cases) {
    const snip = app.snippetFromContent(line + ' needle-x', 'needle-x');
    assert.equal(typeof snip, 'object', 'should return an object for ' + line);
    assert.equal(typeof snip.text, 'string');
  }
});

test('search snippets render literal backslash escapes as spaces', t => {
  const { app } = setup(t);
  const record = { type: 'user', message: { role: 'user', content: 'first\\nsecond happens\\tbefore needle-esc and after' } };
  const snip = app.snippetFromContent(JSON.stringify(record), 'needle-esc');
  assert.equal(snip.matched, true);
  assert.ok(snip.text.includes('needle-esc'));
  assert.ok(!snip.text.includes('\\n'), '字面 \\n 不应出现在展示文本里');
  assert.ok(!snip.text.includes('\\t'), '字面 \\t 不应出现在展示文本里');
  assert.match(snip.text, /second happens/);
});

test('truncation notice is in-flow, never a fixed overlay covering the sidebar', () => {
  const src = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  const at = src.indexOf('const banner = truncationNote');
  assert.ok(at > 0, '应能找到 banner 生成代码');
  const block = src.slice(at, at + 1400);
  assert.ok(!/position:fixed/.test(block), '提示条不得使用 fixed 浮层（会盖住左侧搜索框）');
  assert.ok(!/z-index:9999/.test(block), '提示条不得使用 9999 浮层');
  assert.ok(/header-container/.test(block), '提示条应插入内容区 header-container');
  assert.ok(/data-truncation-note/.test(block), '提示条应带可辨识标记');
});

test('scanners exclude zero-message session artifacts', t => {
  const { app, write, home } = setup(t);
  write('.qoder/projects/p/empty.jsonl', jsonl({ type: 'workspace-directories', directories: ['/p'] }));
  write('.qoder/projects/p/real.jsonl', jsonl(
    { type: 'workspace-directories', directories: ['/p'] },
    { type: 'user', message: { role: 'user', content: 'hello' } },
  ));
  write('.codex/sessions/rollout-empty.jsonl', jsonl({ type: 'session_meta', payload: { id: 'empty', cwd: '/p' } }));
  write('.codex/sessions/rollout-real.jsonl', jsonl(
    { type: 'session_meta', payload: { id: 'real', cwd: '/p' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] } },
  ));
  assert.deepEqual(plain(app.scanQoderProjects('qoder', path.join(home, '.qoder/projects')).map(s => s.sessionId)), ['real']);
  assert.deepEqual(plain(app.scanCodexSessions('codex', path.join(home, '.codex/sessions')).map(s => s.sessionId)), ['real']);
});

test('frontend supports older-than cleanup filters and atomic all-agent re-search', t => {
  const { app } = setup(t);
  assert.match(app.HTML, /\[-7, '7 天前'\]/);
  assert.match(app.HTML, /\[-15, '15 天前'\]/);
  assert.match(app.HTML, /\[-30, '30 天前'\]/);
  assert.match(app.HTML, /cur\.days < 0 && s\.mtime >= cutoff/);
  assert.match(app.HTML, /function switchAgent\(agentId, preserveQuery\)/);
  assert.match(app.HTML, /switchAgent\('__all__', true\)/);
});
