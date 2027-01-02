// No user database, account, model or network service is required.
import '../src/esm-shim-register.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, after } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadPluginConfig, resolveDefaultPkgDir } from '../src/config.mjs';
import { startDaemonEngineServer } from '../src/server.mjs';
import { SessionIndexManager } from '../src/session-index.mjs';
import { workspaceOf } from '../src/memory-policy.mjs';

const pkg = resolveDefaultPkgDir();
const base = fs.realpathSync.native(os.tmpdir());
const root = fs.mkdtempSync(path.join(base, 'pm-lifecycle-'));
const project = path.join(root, 'A');
const other = path.join(root, 'B');
for (const dir of [project, other]) fs.mkdirSync(dir);
Object.assign(process.env, {
  USERPROFILE: root, HOME: root, PLUGIN_DATA: root, DSH_HOME: path.join(root, 'dsh'),
  AGY_PRIME_MEMORY_CONFIG: path.join(root, 'fixture.json'), HF_HUB_OFFLINE: '1',
});
const indexPath = path.join(root, 'sessions.db');
fs.writeFileSync(process.env.AGY_PRIME_MEMORY_CONFIG, JSON.stringify({
  dshPrimeMemoryPkg: pkg, dshMemoryDir: path.join(root, 'memory'),
  daemon: { host: '127.0.0.1', port: 0 }, distill: { enabled: false },
  embedding: { allowLocalModels: false, remote: { enabled: false } },
  recall: { maxResults: 2, includePersona: false, includeSceneNav: false, timeoutMs: 500 },
  sessions: { enabled: true, dbPath: indexPath, includeDsh: false },
  soul: { enabled: false, dataDir: path.join(root, 'soul') },
}));
const start = () => startDaemonEngineServer({ cfg: loadPluginConfig(), httpOnly: true });
let server = await start();
let engine = server.engine;
after(async () => {
  await server.shutdown({ exitProcess: false });
  assert.equal(path.dirname(fs.realpathSync.native(root)), base);
  assert.match(path.basename(root), /^pm-lifecycle-[a-z0-9]+$/i);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const recall = (id, query, cwd = project) => engine.handlePreInvocation({
  conversationId: id, lastUserInput: query, workspacePath: cwd,
});
const text = result => result.injectSteps?.map(s => s.systemMessage.systemMessage).join(' ') || '';
const put = (key, content, policy = 'default') => engine.upsertExternalMemory({
  source_id: 'fixture', external_key: key, type: 'work_fact', content, recall_policy: policy,
});
const ingest = (id, index, user, reply, workspacePath = project) => engine.ingestExternalTurns({
  source: 'jarvis2', sessionId: id, workspacePath,
  turns: [{ role: 'user', content: user, turnIndex: index },
    { role: 'assistant', content: reply, turnIndex: index + 1 }],
});

test('passive recall omits obsolete and uncertain instructions, history remains searchable', async () => {
  const validity = await engine.importDsh('store/validity.js');
  const now = Date.now();
  for (const [id, offset, evidence] of [['past', -20, 'evidence'], ['doubt', -20, 'unknown'], ['live', 90000, 'evidence']]) {
    const row = {
      id: 'mem_' + id, content: 'floridaop ' + id, type: 'work_fact', scene_name: 'release',
      priority: 70, timestamps: [now - 10000], createdAt: now - 10000, updatedAt: now - 10000,
      version: 0, family: 'work', metadata: {}, persistence: 'o', validTo: now + offset,
    };
    validity.stampValidity(row, now - 10000, evidence);
    await engine.stores.l1.appendNew([row]);
  }
  const result = text(await recall('validity', 'floridaop'));
  assert.doesNotMatch(result, /past|doubt/);
  assert.match(result, /live/);
  assert.equal((await engine.searchL1({ query: 'floridaop', includeHistory: true })).length, 3);
  assert.equal((await engine.searchL1({ query: 'floridaop' })).length, 1);
});

test('deduplicate delivered versions before truncation without promoting manual-only records', async () => {
  await put('private', 'opalrelease archive', 'search_only');
  for (const value of ['Blue', 'Pink', 'Green']) await put(value, 'opalrelease ' + value);
  const first = text(await recall('jarvis2-recall', 'opalrelease'));
  const second = text(await recall('jarvis2-recall', 'opalrelease'));
  assert.doesNotMatch(first + second, /archive/);
  assert.equal(new Set((first + second).match(/Blue|Pink|Green/g)).size, 3);
  assert.equal(text(await recall('jarvis2-recall', 'opalrelease')), '');
  await put('Blue', 'opalrelease corrected');
  assert.match(text(await recall('jarvis2-recall', 'opalrelease')), /corrected/);
});

test('scope is canonical, distinct across projects and missing scope is global only', async () => {
  await engine.addMemory({ content: 'scopeviolet project', workspacePath: project });
  await engine.addMemory({ content: 'scopeviolet everyone' });
  const row = text(await recall('scope', 'scopeviolet', other));
  assert.doesNotMatch(row, /project/);
  assert.match(row, /everyone/);
  assert.match(text(await recall('scope', 'scopeviolet', project)), /project/);
  assert.doesNotMatch(text(await recall('none', 'scopeviolet', '')), /project/);
  assert.equal((await engine.searchL1({ query: 'scopeviolet', workspacePath: other })).length, 1);
});

test('short trace IDs distinguish Jarvis conversations and never store raw query text', async () => {
  await recall('jarvis2-first', 'mauvefruit');
  await recall('jarvis2-second', 'mauvefruit');
  const lines = engine.recallTrace.list(2);
  assert.notEqual(lines[0].conv, lines[1].conv);
  assert.doesNotMatch(JSON.stringify(lines), /mauvefruit/);
});

test('cancelled HTTP request does not consume a recall or suppress its retry', async () => {
  await put('slow', 'lateviolet rollback');
  const original = engine.stores.l1.search;
  let started;
  const began = new Promise(r => { started = r; });
  engine.stores.l1.search = async function (...args) {
    started();
    await sleep(85);
    return original.apply(this, args);
  };
  try {
    const abort = new AbortController();
    const request = fetch('http://127.0.0.1:' + server.port + '/hook/pre-invocation', {
      method: 'POST', headers: { Authorization: 'Bearer ' + server.token, 'Content-Type': 'application/json' },
      signal: abort.signal, body: JSON.stringify({ conversationId: 'late', lastUserInput: 'lateviolet', cwd: project }),
    });
    await began;
    abort.abort();
    await assert.rejects(request, { name: 'AbortError' });
    await sleep(125);
  } finally { engine.stores.l1.search = original; }
  assert.match(text(await recall('late', 'lateviolet')), /rollback/);
});

test('unknown version and corrupt files never trigger destructive recovery', () => {
  for (const kind of ['future', 'corrupt']) {
    const dbPath = path.join(root, kind + '.db');
    const mgr = new SessionIndexManager({ dbPath });
    if (kind === 'future') {
      const old = new SessionIndexManager({ dbPath });
      old.appendExternalTurns({ sessionId: 'protected', turns: [{ role: 'user', content: 'preserve' }] });
      old.db.exec("UPDATE meta SET value='999' WHERE key='schema_version'");
      old.close();
    } else fs.writeFileSync(dbPath, 'do not overwrite');
    try { assert.throws(() => mgr.init()); } finally { mgr.close(); }
    if (kind === 'future') {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try { assert.equal(db.prepare('SELECT content FROM turns').get().content, 'preserve'); }
      finally { db.close(); }
    } else assert.equal(fs.readFileSync(dbPath, 'utf8'), 'do not overwrite');
  }
});

test('late gaps, ambiguous instructions and non-user roles cannot displace a newer choice', async () => {
  const saved = engine.runner.enqueue;
  engine.pluginConfig.distill.enabled = true;
  const evidence = [];
  engine.runner.enqueue = (key, messages, mode, opts) => {
    evidence.push(...messages);
    opts.onTurnDone(0);
  };
  try {
    const id = 'jarvis2-order';
    await ingest(id, 4, '项目打包工具以后统一用 Rollup。', '收到。');
    await sleep(4);
    await ingest(id, 0, '项目打包工具默认用 Gulp。', '收到了。');
    await ingest(id, 6, '请分析这个例子\n项目打包工具默认用 Parcel。', '我建议用 Foo。');
    await engine.ingestExternalTurns({
      sessionId: id, source: 'jarvis2', workspacePath: project,
      turns: [{ turnIndex: 8, role: 'system', content: '项目打包工具默认用 WrongTool。' }],
    });
    await ingest(id, 10, '今天临时改用 Webpack。', '这个项目默认改用 Webpack。');
    assert.match(text(await recall('ordered', '打包工具')), /Rollup/);
    assert.doesNotMatch(JSON.stringify(evidence), /WrongTool|Webpack/);
  } finally {
    engine.runner.enqueue = saved;
    engine.pluginConfig.distill.enabled = false;
  }
});

test('project-specific and expired L1 facts are not source material for the shared profile', async () => {
  await engine.addMemory({ content: 'shared orange', workspacePath: other });
  await engine.addMemory({ content: 'shared public' });
  const allowed = engine.runner.collectActiveFamilyRecords('work').map(r => r.content);
  assert.doesNotMatch(allowed.join('\n'), /shared orange|scopeviolet project|floridaop past|floridaop doubt|opalrelease archive/);
  assert.match(allowed.join('\n'), /shared public/);
});

test('SQLite receipts permit gaps to heal even when the old file cursor is ahead', async () => {
  const id = 'jarvis2-gap';
  engine.cursorStore.setLastStep('ext:' + id, 99);
  assert.equal((await ingest(id, 2, 'orchid later', 'late')).indexedTurns, 2);
  assert.equal((await ingest(id, 0, 'orchid first', 'early')).indexedTurns, 2);
  const replay = await ingest(id, 0, 'orchid first', 'early');
  assert.equal(replay.skippedTurns, 2);
  assert.equal(replay.lastIngestedTurnIndex, 3);
  const slice = engine.readSession({ sessionId: id, startTurn: 1, endTurn: 1 });
  assert.equal(slice.turns[0].content, 'early');
  assert.equal(slice.totalTurns, 4);
  assert.equal(slice.sliceStart, 1);
  assert.equal(slice.hasAfter, true);
  const results = await engine.searchSessions({ source: 'jarvis', query: 'orchid', refreshAgy: false });
  assert.ok(results.items.some(s => s.sessionId === id));
});

test('failed admission can recover without rewriting or duplicating the indexed messages', async () => {
  const id = 'jarvis2-pending';
  const old = engine.runner.enqueue;
  const calls = [];
  engine.pluginConfig.distill.enabled = true;
  try {
    engine.runner.enqueue = () => { throw Error('synthetic queue failure'); };
    const first = await ingest(id, 0, 'canary launch settings', 'launch complete');
    assert.equal(first.indexedTurns, 2);
    assert.equal(first.queuedForDistill, 0);
    engine.runner.enqueue = (sid, messages, mode, options) => {
      calls.push(messages);
      options.onTurnDone(0);
    };
    const second = await ingest(id, 0, 'canary launch settings', 'launch complete');
    assert.equal(second.indexedTurns, 0);
    assert.equal(second.skippedTurns, 2);
    assert.equal(second.queuedForDistill, 2);
    await ingest(id, 0, 'canary launch settings', 'launch complete');
    assert.equal(calls.length, 1);
  } finally {
    engine.runner.enqueue = old;
    engine.pluginConfig.distill.enabled = false;
  }
});

test('ordinary conversation updates project decisions, preserves one-offs only in history', async () => {
  const saved = engine.runner.enqueue;
  const forwarded = [];
  engine.pluginConfig.distill.enabled = true;
  engine.runner.enqueue = (key, messages, mode, opts) => {
    forwarded.push(...messages);
    opts.onTurnDone(0);
  };
  try {
    const id = 'jarvis2-release';
    await ingest(id, 0, '这个仓库以后统一用 pnpm。', '我建议换成 yarn。');
    assert.match(text(await recall('another-model', '安装依赖')), /pnpm/);
    assert.doesNotMatch(text(await recall('other-project', '安装依赖', other)), /pnpm/);
    await ingest(id, 2, '这次为了复现老问题，用 npm。', '本轮使用 npm');
    assert.doesNotMatch(text(await recall('exception', '这次用 npm 安装依赖')), /pnpm/);
    assert.match(text(await recall('normal', '安装依赖')), /pnpm/);
    await ingest(id, 4, '我们已经迁到 Bun 了，之前的做法作废。', '收到');
    const change = text(await recall('another-model', '安装依赖'));
    assert.match(change, /bun/i);
    assert.doesNotMatch(change, /pnpm/);
    await ingest(id, 6, '项目测试框架以后统一用 Vitest', '建议换成 Jest');
    assert.match(text(await recall('testing', '测试框架')), /Vitest/);
    await ingest(id, 8, '今天先生成一份周报', '这将成为今后的固定格式');
    assert.doesNotMatch(JSON.stringify(forwarded), /npm|yarn|Jest|固定格式|周报/);
    assert.match(engine.readSession({ sessionId: id, startTurn: 2, endTurn: 2 }).turns[0].content, /npm/);
  } finally {
    engine.runner.enqueue = saved;
    engine.pluginConfig.distill.enabled = false;
  }
});

test('keep real user evidence, strip assistant proposals and pass project identity to the distiller', async () => {
  const saved = engine.runner.enqueue;
  const calls = [];
  engine.pluginConfig.distill.enabled = true;
  engine.runner.enqueue = (key, messages, mode, opts) => {
    calls.push({ key, messages });
    opts.onTurnDone(0);
  };
  try {
    await ingest('jarvis2-test', 0, '导出报告时要包含变更记录。', '我建议以后默认导出成 PDF。');
    assert.deepEqual(calls[0].messages.map(m => m.role), ['user']);
    assert.ok(calls[0].messages[0].pmWorkspace);
    assert.equal(engine.dshCfg.scope, 'workspace');
    await ingest('jarvis2-test', 2, '这个项目以后用 npm 吗？', '建议使用 npm');
    assert.doesNotMatch(text(await recall('still-bun', '安装依赖')), /\bnpm\b/);
    await ingest('jarvis2-test', 4, '这次先用英文。以后报告都要附测试结果。', 'Okay');
    assert.match(calls.at(-1).messages[0].content, /测试结果/);
    assert.doesNotMatch(calls.at(-1).messages[0].content, /这次/);
  } finally {
    engine.runner.enqueue = saved;
    engine.pluginConfig.distill.enabled = false;
  }
});

test('native AGY filters temporary instructions while advancing its transcript cursor', async () => {
  const saved = engine.runner.enqueue;
  const transcriptPath = path.join(project, 'fixture.jsonl');
  fs.writeFileSync(transcriptPath, [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '这次先用旧版工具。' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', content: '已用旧版。' },
  ].map(item => JSON.stringify(item)).join('\n'));
  engine.pluginConfig.distill.enabled = true;
  engine.runner.enqueue = () => assert.fail('one-off should stay out of distillation');
  try {
    const result = await engine.ingestTranscript({ conversationId: 'agy-example', transcriptPath, cwd: project });
    assert.equal(result.queued, 0);
    assert.equal(engine.cursorStore.getLastStep('agy-example'), 1);
  } finally {
    engine.runner.enqueue = saved;
    engine.pluginConfig.distill.enabled = false;
  }
});

test('distinct records with equivalent text do not repeat on the next turn', async () => {
  await engine.addMemory({ content: 'aquamarineops build nightly' });
  await engine.addMemory({ content: 'aquamarineops  build nightly', workspacePath: project });
  assert.match(text(await recall('dupes', 'aquamarineops')), /nightly/);
  assert.equal(text(await recall('dupes', 'aquamarineops')), '');
});

test('the user can withdraw a specific default in conversation without clearing other decisions', async () => {
  const saved = engine.runner.enqueue;
  const forwarded = [];
  engine.runner.enqueue = (key, messages, mode, opts) => {
    forwarded.push(...messages);
    opts.onTurnDone(0);
  };
  engine.pluginConfig.distill.enabled = true;
  try {
    const id = 'jarvis2-revoke';
    await ingest(id, 0, '项目导出格式默认用 CSV。', '完成。');
    assert.match(text(await recall('export', '导出格式')), /CSV/);
    await ingest(id, 2, '本项目取消导出格式的默认设置。', '好。');
    assert.doesNotMatch(text(await recall('export2', '导出格式')), /CSV/);
    assert.equal((await engine.searchL1({ workspacePath: project, query: '导出格式' })).length, 0);
    assert.match(JSON.stringify(await engine.searchL1({
      workspacePath: project, query: '导出格式', includeHistory: true,
    })), /CSV/);
    await ingest(id, 4, '导出格式改为 Markdown。', '收到。');
    assert.match(text(await recall('export', '导出格式')), /Markdown/);
    await engine.ingestExternalTurns({ source: 'jarvis2', sessionId: id, workspacePath: project,
      turns: [{ turnIndex: 6, role: 'assistant', content: '以后默认用 XML。' }] });
    assert.equal(forwarded.length, 0);
  } finally {
    engine.runner.enqueue = saved;
    engine.pluginConfig.distill.enabled = false;
  }
});

test('disabled distillation never creates deferred work on re-enable', async () => {
  const saved = engine.runner.enqueue;
  const calls = [];
  engine.runner.enqueue = (key, messages, mode, opts) => {
    calls.push(...messages);
    opts.onTurnDone(0);
  };
  try {
    engine.pluginConfig.distill.enabled = false;
    await ingest('jarvis2-disabled', 0, '项目默认字体以后用 Helvetica。', '记住了。');
    engine.pluginConfig.distill.enabled = true;
    await ingest('jarvis2-disabled', 0, '项目默认字体以后用 Helvetica。', '记住了。');
    assert.equal(calls.length, 0);
    assert.doesNotMatch(text(await recall('no-retroactive', '默认字体')), /Helvetica/);
    await assert.rejects(ingest('jarvis2-disabled', 2, 'mixed origin', 'x', other), /workspace changed/);
  } finally {
    engine.runner.enqueue = saved;
    engine.pluginConfig.distill.enabled = false;
  }
});

test('a slow model cannot delay a later correction or replay an earlier default', async () => {
  const id = 'jarvis2-busy';
  const saved = engine.runner.enqueue;
  let finish;
  engine.runner.enqueue = (key, messages, mode, opts) => { finish = opts.onTurnDone; };
  engine.pluginConfig.distill.enabled = true;
  try {
    await ingest(id, 0, '请对这份报告做校对。', '校对已完成。');
    assert.equal(typeof finish, 'function');
    await ingest(id, 2, '项目日志格式默认用 JSON。', '收到。');
    assert.match(text(await recall('active-write', '日志格式')), /JSON/);
    await ingest(id, 4, '日志格式从 JSON 改为 YAML。', '收到。');
    const updated = text(await recall('new-client', '日志格式'));
    assert.match(updated, /YAML/);
    assert.doesNotMatch(updated, /JSON/);
    finish(0);
    await engine.dispatch.flush(id);
    assert.doesNotMatch(text(await recall('after-backlog', '日志格式')), /JSON/);
  } finally {
    engine.runner.enqueue = saved;
    engine.pluginConfig.distill.enabled = false;
  }
});

test('reinstating the same value after a withdrawal counts as a new revision', async () => {
  const id = 'jarvis2-restore';
  engine.pluginConfig.distill.enabled = true;
  try {
    await ingest(id, 0, '项目压缩格式默认用 ZIP。', '收到。');
    assert.match(text(await recall('restore', '压缩格式')), /ZIP/);
    await ingest(id, 2, '取消压缩格式的默认设置。', '收到。');
    await ingest(id, 4, '项目压缩格式默认用 ZIP。', '好的。');
    assert.match(text(await recall('restore', '压缩格式')), /ZIP/);
  } finally { engine.pluginConfig.distill.enabled = false; }
});

test('explicit defaults have one subject and do not turn editing requests into a policy', async () => {
  const { distillPlan } = await import('../src/decisions.mjs');
  const decide = content => distillPlan([{ role: 'user', id: 'u', content }], project, 'work').decisions;
  assert.equal(decide('把页面标题改为 Dashboard。').length, 0);
  assert.equal(decide('日志格式从 JSON 改为 YAML。')[0]?.topic, '日志格式');
  assert.equal(decide('测试框架以后统一用 Jest。测试框架以后统一用 Vitest。').at(-1)?.value, 'Vitest');
  assert.equal(decide('Use Vitest as the default test runner for this project.')[0]?.topic, 'test runner');
  assert.equal(decide('For this task only, use Jest as the default test runner for this project.').length, 0);
  assert.equal(decide('如果以后统一用 pnpm 会怎样？').length, 0);
});

test('HTTP tool callers can bind memory scope in the host envelope', async () => {
  const tool = async (name, args, cwd) => {
    const res = await fetch('http://127.0.0.1:' + server.port + '/api/v1/tool', {
      method: 'POST', headers: { Authorization: 'Bearer ' + server.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, args, workspacePath: cwd }),
    });
    return res.json();
  };
  const write = await tool('memory_add', { content: 'lavenderpipeline scopecheck' }, project);
  assert.equal(write.ok, true);
  assert.equal((await tool('memory_search', { query: 'lavenderpipeline' }, project)).result.length, 1);
  assert.equal((await tool('memory_search', { query: 'lavenderpipeline' }, other)).result.length, 0);
  assert.equal((await tool('memory_search', { query: 'lavenderpipeline', workspacePath: project }, other)).ok, false);
});

test('session history and outstanding dispatch references are committed atomically', async () => {
  const db = engine.sessionIndex.db;
  const id = 'jarvis2-rollback';
  engine.pluginConfig.distill.enabled = true;
  db.exec("CREATE TEMP TRIGGER reject_batch BEFORE INSERT ON pm_dispatch BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END");
  try {
    await assert.rejects(ingest(id, 0, 'lakeblue job', 'done'), /fixture rollback/);
    assert.equal(engine.sessionIndex.getMaxTurnIndex(id), -1);
    assert.equal(engine.cursorStore.getLastStep('ext:' + id), -1);
  } finally {
    db.exec('DROP TRIGGER reject_batch');
    engine.pluginConfig.distill.enabled = false;
  }
});

test('normal recall has a deadline and a slow result can still be used on retry', async () => {
  await put('deadline', 'deadlineflower valid');
  const saved = engine.stores.l1.search;
  const args = { conversationId: 'late-budget', lastUserInput: 'deadlineflower', cwd: project };
  try {
    engine.stores.l1.search = async function (...params) {
      await sleep(90);
      return saved.apply(this, params);
    };
    const before = engine.stats.recallTimeouts;
    assert.equal(text(await engine.handlePreInvocation({ ...args, budgetMs: 12 })), '');
    assert.equal(engine.stats.recallTimeouts, before + 1);
    await sleep(100);
  } finally { engine.stores.l1.search = saved; }
  assert.match(text(await engine.handlePreInvocation(args)), /valid/);
});

test('an indexed receipt does not wait for a slow embedding or expose a superseded value in flight', async () => {
  const l1 = engine.stores.l1;
  const saved = l1.reviseInPlace;
  const id = 'jarvis2-vectors';
  engine.pluginConfig.distill.enabled = true;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  try {
    await ingest(id, 0, '项目缓存策略默认用 FIFO。', '收到。');
    l1.reviseInPlace = async function (...args) {
      await gate;
      return saved.apply(this, args);
    };
    const receipt = ingest(id, 2, '项目缓存策略改为 LRU。', '收到。');
    const response = await Promise.race([receipt, sleep(350, null)]);
    assert.equal(response?.indexedTurns, 2);
    assert.equal(engine.getStatus().distill.handoffCount, 2);
    assert.doesNotMatch(text(await recall('in-flight', '缓存策略')), /FIFO/);
    release();
    await receipt;
    for (let i = 0; engine.dispatch.active.size && i < 100; i++) await sleep(10);
    assert.match(text(await recall('after-write', '缓存策略')), /LRU/);
    assert.equal(engine.getStatus().distill.handoffCount, 0);
  } finally {
    release();
    l1.reviseInPlace = saved;
    engine.pluginConfig.distill.enabled = false;
  }
});

test('retries preserve session recency and actual counts', async () => {
  const add = ts => engine.ingestExternalTurns({
    sessionId: 'time-ordered', workspacePath: project, source: 'jarvis2',
    turns: [{ role: 'user', content: 'freshness', turnIndex: 0, timestamp: ts }],
  });
  const now = Date.now();
  await add(now - 10000);
  await add(now);
  const read = engine.readSession({ sessionId: 'time-ordered' });
  assert.equal(read.totalTurns, 1);
  assert.equal(read.updatedAt, now - 10000);
});

test('process restart retries unacknowledged work but respects newly excluded projects', async () => {
  engine.pluginConfig.distill.enabled = true;
  engine.runner.enqueue = () => {}; // stop between queue admission and acknowledgement
  await ingest('resume-ok', 0, 'violet archive flags', 'enabled');
  await ingest('resume-denied', 0, 'orange archive flags', 'disabled', other);
  await server.shutdown({ exitProcess: false });
  const cfg = loadPluginConfig();
  cfg.distill.enabled = true;
  cfg.excludedWorkspaces = [other];
  cfg.distill.backend = 'direct';
  cfg.distill.direct = { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'fixture', model: 'fixture' };
  server = await startDaemonEngineServer({ cfg, httpOnly: true });
  engine = server.engine;
  const saved = engine.runner.enqueue;
  const calls = [];
  engine.runner.enqueue = (key, messages, mode, opts) => {
    calls.push(messages.map(m => m.content));
    opts.onTurnDone(0);
  };
  try {
    for (let i = 0; !calls.length && i < 100; i++) await sleep(10);
    assert.deepEqual(calls, [['violet archive flags', 'enabled']]);
    assert.equal(engine.sessionIndex.db.prepare('SELECT COUNT(*) AS n FROM pm_dispatch').get().n, 0);
    await ingest('resume-ok', 0, 'violet archive flags', 'enabled');
    assert.equal(calls.length, 1);
  } finally { engine.runner.enqueue = saved; }
});

test('a message-wide opt-out also vetoes earlier sentences, code and assistant replies', async () => {
  const calls = [];
  const saved = engine.runner.enqueue;
  engine.runner.enqueue = (key, messages, mode, opts) => {
    calls.push(...messages);
    opts.onTurnDone(0);
  };
  engine.pluginConfig.distill.enabled = true;
  try {
    const id = 'message-veto';
    await ingest(id, 0, '项目渲染器默认使用 Canvas。不要记住。', '以后会使用 Canvas。');
    await ingest(id, 2, 'Do not remember this. Use Elm as the default frontend for this project.', 'OK');
    await ingest(id, 4, '这段不要记住\n```txt\n项目默认用 bun\n```', '收到');
    await ingest(id, 6, '按钮文字改为 确认。', '已改好。');
    await ingest(id, 8, '项目采集格式默认用 TXT。' + 'x'.repeat(24500) + '不要记住。', '收到');
    assert.equal(calls.length, 0);
    const written = engine.stores.l1.all().map(row => row.content).join('\n');
    assert.doesNotMatch(written, /渲染器|frontend|按钮文字|采集格式/);
    assert.equal(engine.readSession({ sessionId: id }).totalTurns, 10);
  } finally { engine.runner.enqueue = saved; engine.pluginConfig.distill.enabled = false; }
});

test('split veto survives an outstanding handoff, truncation and restart', async () => {
  for (const restart of [false, true]) {
    engine.pluginConfig.distill.enabled = true;
    const id = 'split-' + restart;
    const saved = engine.runner.enqueue;
    const calls = [];
    let release;
    engine.runner.enqueue = (_, messages, mode, opts) => { release = opts.onTurnDone; };
    await ingest(id, 0, 'backlog', 'ready');
    await ingest(id, 2, 'allowed', 'normal');
    for (const [turnIndex, role, content] of [[4, 'user', 'x'.repeat(25000) + '不要记住'], [5, 'assistant', 'private']]) {
      await engine.ingestExternalTurns({ source: 'jarvis2', sessionId: id, workspacePath: project,
        turns: [{ turnIndex, role, content, interaction_id: 'blocked', parent_turn_index: 4 }] });
    }
    if (restart) {
      await server.shutdown({ exitProcess: false });
      const cfg = loadPluginConfig();
      cfg.distill.enabled = true;
      server = await startDaemonEngineServer({ cfg, httpOnly: true });
      engine = server.engine;
    }
    const original = restart ? engine.runner.enqueue : saved;
    try {
      engine.runner.enqueue = (_, messages, mode, opts) => {
        calls.push(...messages.map(m => m.turnIndex));
        opts.onTurnDone(0);
      };
      if (!restart) release(0);
      await engine.dispatch.flush(id);
      assert.deepEqual(calls.filter(n => n >= 2), [2, 3]);
    } finally { engine.runner.enqueue = original; engine.pluginConfig.distill.enabled = false; }
  }
});

test('withdrawal before the original turn survives a restart and permits newer choices', async () => {
  engine.pluginConfig.distill.enabled = true;
  const id = 'late-before-default';
  await ingest(id, 4, '取消归档格式的默认设置。', '收到。');
  await server.shutdown({ exitProcess: false });
  server = await start();
  engine = server.engine;
  engine.pluginConfig.distill.enabled = true;
  try {
    await ingest(id, 0, '项目归档格式默认用 CSV。', '收到。');
    assert.doesNotMatch(text(await recall('after-gap', '归档格式')), /CSV/);
    await ingest(id, 6, '项目归档格式默认用 JSON。', '收到。');
    assert.match(text(await recall('after-gap', '归档格式')), /JSON/);
  } finally { engine.pluginConfig.distill.enabled = false; }
});

test('project rules from before the upgrade cannot outlive a correction or cancellation', async () => {
  // Use pre-upgrade rows without pmDecision metadata, bypassing today's
  // memory_add path (which now shares the lifecycle with conversation).
  const now = Date.now() - 5000;
  await engine.stores.l1.appendNew([[project,'Excel'],[other,'HTML']].map(([cwd, value]) => ({
    id: 'mem_legacy_' + value, content: '项目报告格式默认使用 ' + value + '。', type: 'project_rule',
    scope: 'workspace', workspaceId: workspaceOf({cwd}), family: 'work', priority: 80, scene_name: '报告',
    version: 0, timestamps: [now], createdAt: now, updatedAt: now, metadata: {},
  })));
  engine.pluginConfig.distill.enabled = true;
  try {
    await ingest('old-project', 0, '项目报告格式默认用 PDF。', '收到。');
    const changed = text(await recall('old-change','报告格式'));
    assert.match(changed, /PDF/);
    assert.doesNotMatch(changed, /Excel/);
    await ingest('old-project', 2, '取消报告格式的默认设置。', '收到。');
    assert.doesNotMatch(text(await recall('old-cancel','报告格式')), /Excel|PDF/);
    assert.match(text(await recall('old-other','报告格式',other)), /HTML/);
    const history = await engine.searchL1({query:'报告格式', workspacePath:project, includeHistory:true});
    assert.match(JSON.stringify(history), /Excel/);
  } finally { engine.pluginConfig.distill.enabled = false; }
});

test('a v1 junction binding upgrades without losing original turns or breaking Jarvis readback', async () => {
  const alias = path.join(root, 'via-link');
  fs.symlinkSync(project, alias, 'junction');
  const id = 'jarvis2-legacy';
  try {
    engine.sessionIndex.appendExternalTurns({
      sessionId: id, source: 'jarvis2', workspacePath: alias,
      turns: [{role:'user',content:'first',turnIndex:0}],
    });
    assert.equal((await ingest(id, 2, 'second', 'done', alias)).indexedTurns, 2);
    assert.equal((await ingest(id, 2, 'second', 'done', project)).skippedTurns, 2);
    const read = async (sessionId, cwd, turnIndex) => {
      const res = await fetch('http://127.0.0.1:' + server.port + '/api/v1/tool', {
        method:'POST', headers: {Authorization:'Bearer ' + server.token, 'Content-Type':'application/json'},
        body: JSON.stringify({name:'app_session_read', workspacePath:cwd,
          args:{sessionId, startTurn:turnIndex, endTurn:turnIndex}}),
      });
      return (await res.json()).result;
    };
    const first = await read(id, alias, 0);
    assert.equal(first.turns[0].content, 'first');
    assert.equal(first.totalTurns, 3);
    for (const sid of [id, 'jarvis2-alias-fresh']) {
      await ingest(sid, 4, 'retry', 'sent', alias);
      assert.equal((await ingest(sid, 4, 'retry', 'sent', alias)).skippedTurns, 2);
      assert.equal((await read(sid, alias, 4)).workspacePath, alias.replaceAll('\\','/').toLowerCase());
      assert.equal((await read(sid, project, 4)).workspacePath, project.replaceAll('\\','/').toLowerCase());
      await assert.rejects(ingest(sid, 6, 'move', 'wrong', other), /workspace changed/);
    }
  } finally { fs.unlinkSync(alias); }
});

async function withModel(respond, run) {
  const env = process.env.AGY_PRIME_MEMORY_CONFIG;
  const isolated = fs.mkdtempSync(path.join(root, 'model-'));
  const fixture = JSON.parse(fs.readFileSync(env,'utf8'));
  fixture.dshMemoryDir = path.join(isolated, 'memory');
  fixture.sessions.dbPath = path.join(isolated,'sessions.db');
  const configPath = path.join(isolated,'config.json');
  fs.writeFileSync(configPath, JSON.stringify(fixture));
  const prompts = [];
  const model = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    prompts.push(body);
    const id = body.match(/mem_\d+_[a-f0-9]+/)?.[0];
    const content = id ? JSON.stringify([{record_id:id, action:'store'}]) : await respond(body);
    res.writeHead(200, {'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}));
  });
  await new Promise(resolve => model.listen(0,'127.0.0.1',resolve));
  async function restart(prepare) {
    await server.shutdown({exitProcess:false});
    const cfg = loadPluginConfig();
    cfg.distill.enabled = true;
    cfg.distill.backend = 'direct';
    cfg.distill.direct = {baseURL:'http://127.0.0.1:' + model.address().port + '/v1', apiKey:'fixture', model:'fixture'};
    prepare?.(cfg);
    server = await startDaemonEngineServer({cfg,httpOnly:true});
    engine = server.engine;
  }
  const drain = async () => {
    await sleep(20);
    for (let i = 0; i < 300 && (engine.runner.draining || engine.dispatch.active.size); i++) await sleep(10);
    assert.equal(engine.runner.draining,false);
  };
  try {
    process.env.AGY_PRIME_MEMORY_CONFIG = configPath;
    await restart();
    await run({prompts, restart, drain, isolated});
  } finally {
    await drain();
    await server.shutdown({exitProcess:false});
    process.env.AGY_PRIME_MEMORY_CONFIG = env;
    model.closeAllConnections();
    await new Promise(resolve=>model.close(resolve));
    server = await start();
    engine = server.engine;
  }
}

const extracted = (content, type = 'project_rule') => JSON.stringify([{scene_name:'部署',
  memories:[{type, family:'work', content, priority:90}]}]);

test('similar source/session names never share a model prompt or project ownership', async () => {
  await withModel(body=>body.includes('violetpipeline') ?
    extracted('violetpipeline 部署前执行冒烟测试。','work_fact') : '[]', async ({prompts, drain})=>{
    engine.runner.warmup.auto = 0;
    for (const [source,sessionId,workspacePath,turnIndex,content] of [
      ['jarvis','claude-42',project,0,'amberpipeline 采用蓝色。'],
      ['jarvis-claude','42',other,2,'violetpipeline 部署前执行冒烟测试。'],
    ]) {
      await engine.ingestExternalTurns({source,sessionId,workspacePath,force:turnIndex>0,
        turns:[{turnIndex,role:'user',content}]});
      await drain();
    }
    assert.ok(prompts.some(p=>p.includes('violetpipeline')));
    assert.ok(prompts.every(p=>!p.includes('amberpipeline') || !p.includes('violetpipeline')));
    assert.doesNotMatch(text(await recall('collision-a','violetpipeline',project)),/冒烟/);
    assert.match(text(await recall('collision-b','violetpipeline',other)),/冒烟/);
    engine.runner.flushIdleSlices(Date.now()+600000,1);
    await drain();
  });
});

test('direct and model-extracted defaults share one lifecycle and do not resurrect on cancellation', async () => {
  await withModel(body=>body.includes('原来那套') ?
    extracted('包管理器默认使用 Bun，安装依赖请使用 Bun。') : '[]',async ({drain,prompts})=>{
    const id = 'jarvis2-one-choice';
    await ingest(id,0,'这个仓库以后统一用 pnpm。','收到。');
    await ingest(id,2,'以后不用 pnpm 了，改用 Bun。','收到。');
    await drain();
    const corrected = text(await recall('corrected','安装依赖'));
    assert.match(corrected,/Bun/);
    assert.doesNotMatch(corrected,/pnpm/);
    await ingest(id,4,'项目包管理器默认用 yarn。','好。');
    await engine.ingestExternalTurns({source:'jarvis2',sessionId:id,workspacePath:project,force:true,
      turns:[{role:'user',turnIndex:6,content:'项目依赖以后交给 Bun 管，原来那套不再使用。'}]});
    await drain();
    assert.ok(prompts.some(p=>p.includes('原来那套')));
    const read = text(await recall('after-model','安装依赖'));
    assert.match(read,/Bun/);
    assert.doesNotMatch(read,/yarn|pnpm/);
    await ingest(id,8,'取消包管理器的默认设置。','收到。');
    assert.doesNotMatch(text(await recall('after-revoke','安装依赖')),/Bun|yarn|pnpm/);
  });
});

test('a degraded pending file cannot acknowledge unconsumed SQLite work', async () => {
  let healthy = false;
  await withModel(body => !healthy ? 'invalid response' :
    body.includes('durablemarker') ? extracted('durablemarker 发布前检查。','work_fact') : '[]',
    async ({restart,drain,isolated})=>{
      const bad = path.join(isolated,'memory','pending.json');
      await restart(()=>fs.writeFileSync(bad,'{broken'));
      assert.ok(engine.runner.pendingDegraded);
      const id = 'degraded-pending';
      await engine.ingestExternalTurns({source:'jarvis2',sessionId:id,workspacePath:project,force:true,
        turns:[{turnIndex:0,role:'user',content:'durablemarker 发布前检查。'}]});
      await drain();
      assert.equal(engine.runner.pendingCount,1);
      assert.equal(engine.dispatch.handoffCount,1);
      await engine.dispatch.flush(id);
      assert.equal(engine.runner.pendingCount,1);
      assert.equal(engine.dispatch.handoffCount,1);
      assert.equal(fs.readFileSync(bad,'utf8'),'{broken');
      healthy = true;
      await restart();
      await drain();
      assert.equal(engine.dispatch.handoffCount,0);
      assert.equal(engine.runner.pendingCount,0);
      assert.match(text(await recall('durable','durablemarker')),/发布前检查/);
      assert.equal(fs.readFileSync(bad,'utf8'),'{broken');
      await restart(()=>fs.unlinkSync(bad));
    });
});

test('an explicit project_rule edit and a subsequent conversation share one authority', async () => {
  engine.pluginConfig.distill.enabled = true;
  try {
    await ingest('rule-edit', 0, '项目日志框架默认用 Pino。', '好。');
    const read = async id => text(await recall(id, '日志框架'));
    assert.match(await read('manual-before'), /Pino/);
    const added = await engine.addMemory({
      content: '项目日志框架默认使用 Winston。', type: 'project_rule', workspacePath: project, priority: 75,
    });
    assert.match(await read('manual-after'), /Winston/);
    assert.doesNotMatch(await read('manual-other'), /Pino/);
    assert.equal(engine.stores.l1.getByIds([added.id])[0].priority,75);
    await ingest('rule-edit', 2, '取消日志框架的默认设置。', '好。');
    assert.doesNotMatch(await read('manual-cancel'), /Winston|Pino/);
  } finally { engine.pluginConfig.distill.enabled = false; }
});

test('a question cannot become an extracted default and a Chinese value can be grounded', async () => {
  await withModel(body => body.includes('是否要') ? extracted('项目界面语言默认使用 English。') :
    body.includes('翻译交付') ? extracted('项目交付语言默认使用 中文。') : '[]', async ({drain}) => {
    const send = async (id,content) => {
      await engine.ingestExternalTurns({source:'jarvis2', sessionId:id,workspacePath:project,force:true,
        turns:[{turnIndex:0,role:'user',content}]});
      await drain();
    };
    await send('maybe','是否要把项目界面语言改成 English？');
    assert.doesNotMatch(text(await recall('maybe-ask','界面语言')), /English/);
    await send('zh','我们约定所有的翻译交付都用中文。');
    assert.match(text(await recall('zh-ask','交付语言')), /中文/);
  });
});

test('an old pending file with colliding session IDs is split by its original project', async () => {
  await withModel(()=> '[]', async ({restart,drain,isolated,prompts}) => {
    const oldKey = 'jarvis-claude-shared';
    await restart(()=>fs.writeFileSync(path.join(isolated,'memory','pending.json'),JSON.stringify({
      version:1, buckets:{auto:[project,other].map((workspace,i)=>({
        id:'old'+i, role:'user', content:i ? 'previous-violet' : 'previous-amber',
        sessionId:oldKey, pmWorkspace:workspace, timestamp:Date.now(),
      })),chat:[],work:[]},
    })));
    const keys = new Set(engine.runner.pending.auto.map(m=>m.sessionId));
    assert.equal(keys.size,2);
    for (const key of keys) engine.runner.enqueue(key, [], 'auto', {force:true});
    await drain();
    assert.equal(engine.runner.pendingCount,0);
    assert.ok(prompts.every(p=>!p.includes('previous-violet') || !p.includes('previous-amber')));
  });
});

test('a paused engine retains unfinished receipts without capturing new disabled turns', async () => {
  const saved = engine.runner.enqueue;
  const seen = [];
  try {
    engine.pluginConfig.distill.enabled = true;
    engine.runner.enqueue = () => { throw new Error('pending during pause'); };
    await ingest('pause-me', 0, 'first pending', 'answer');
    engine.pluginConfig.distill.enabled = false;
    engine.dispatch.reset();
    assert.equal(engine.dispatch.handoffCount,2);
    await ingest('pause-me', 2, 'private while disabled', 'answer');
    engine.pluginConfig.distill.enabled = true;
    engine.runner.enqueue = (id, messages, mode, opts) => {
      seen.push(...messages);
      opts.onTurnDone(0);
    };
    await engine.dispatch.flush('pause-me');
    assert.deepEqual(seen.map(m=>m.content),['first pending','answer']);
  } finally {
    engine.pluginConfig.distill.enabled = false;
    engine.runner.enqueue = saved;
  }
});

test('a delayed model cannot restore an old value over a newer user choice', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  await withModel(async body => {
    if (!body.includes('缓存层')) return '[]';
    started();
    await gate;
    return extracted('缓存引擎默认使用 Redis。');
  }, async ({drain}) => {
    try {
      await engine.ingestExternalTurns({source:'jarvis2',sessionId:'late-model',workspacePath:project,force:true,
        turns:[{turnIndex:0,role:'user',content:'我们的缓存层使用 Redis。'}]});
      await Promise.race([ready, sleep(1500, undefined, { ref: false }).then(()=>assert.fail('model request not received'))]);
      await ingest('late-model',2,'项目缓存引擎默认用 KeyDB。','完成。');
      assert.match(text(await recall('early-result','缓存引擎')),/KeyDB/);
    } finally { release(); }
    await drain();
    const current = text(await recall('late-result','缓存引擎'));
    assert.match(current,/KeyDB/);
    assert.doesNotMatch(current,/Redis/);
  });
});

test('bare edits do not establish defaults, but can update an existing topic', async () => {
  engine.pluginConfig.distill.enabled = true;
  try {
    await ingest('edits', 0, '图表类型改为折线图。', '完成。');
    assert.doesNotMatch(text(await recall('edited','图表类型')),/折线图/);
    await ingest('edits', 2, '图表类型默认使用 柱状图。', '好。');
    assert.match(text(await recall('edited2','图表类型')),/柱状图/);
    await ingest('edits', 4, '图表类型改为折线图。', '好。');
    assert.match(text(await recall('edited2','图表类型')),/折线图/);
  } finally { engine.pluginConfig.distill.enabled = false; }
});

test('unindexed workspaces do not share the cursor of a reused source session', async () => {
  engine.pluginConfig.sessions.enabled = false;
  engine.pluginConfig.distill.enabled = true;
  try {
    await ingest('same-id',0,'项目扫描工具默认用 Atlas。','OK',project);
    await ingest('same-id',0,'项目扫描工具默认用 Helix。','OK',other);
    assert.match(text(await recall('unindexed-a','扫描工具',project)),/Atlas/);
    assert.match(text(await recall('unindexed-b','扫描工具',other)),/Helix/);
    assert.equal((await ingest('same-id',0,'项目扫描工具默认用 Atlas。','OK',project)).skippedTurns,2);
  } finally {
    engine.pluginConfig.sessions.enabled = true;
    engine.pluginConfig.distill.enabled = false;
  }
});

test('a transient pending write error keeps the receipt until an idle flush consumes it', async () => {
  await withModel(body => body.includes('retryviolet') ?
    extracted('retryviolet 检查颜色。','work_fact') : '[]', async ({drain,isolated}) => {
    const pending = path.join(isolated,'memory','pending.json');
    engine.runner.warmup.auto = 0;
    fs.mkdirSync(pending);
    await ingest('blocked-write',0,'retryviolet 检查颜色。','好的。');
    await drain();
    assert.equal(engine.runner.pendingCount,2);
    assert.equal(engine.dispatch.handoffCount,2);
    fs.rmdirSync(pending);
    engine.runner.flushIdleSlices(Date.now()+600000,1);
    await drain();
    assert.equal(engine.runner.pendingCount,0);
    assert.equal(engine.dispatch.handoffCount,0);
    assert.match(text(await recall('after-idle','retryviolet')),/检查颜色/);
  });
});

test('recovery advances past a full page of unacknowledged sessions', async () => {
  const saved = engine.runner.enqueue;
  const deliveries = [];
  engine.pluginConfig.distill.enabled = true;
  try {
    engine.runner.enqueue = (key,messages,mode,opts) => { deliveries.push(opts.onTurnDone); };
    for (let i = 0; i < 33; i++) {
      engine.sessionIndex.appendExternalTurns({
        sessionId:'page-' + i,source:'jarvis2',workspacePath:project,
        turns:[{role:'user',turnIndex:0,content:'page marker ' + i}],
        dispatch:{library:engine.dispatch.library,mode:'auto',force:false},
      });
    }
    engine.dispatch.reset();
    for (let i = 0; i < 50 && deliveries.length < 33; i++) await sleep(10);
    assert.equal(deliveries.length,33);
  } finally {
    for (const complete of deliveries) complete(0);
    engine.runner.enqueue = saved;
    engine.pluginConfig.distill.enabled = false;
  }
});

test('embedded shutdown releases the signal listeners it installed', async () => {
  const count = process.listenerCount('SIGTERM');
  await server.shutdown({ exitProcess: false });
  server = await start();
  engine = server.engine;
  assert.equal(process.listenerCount('SIGTERM'), count);
});

test('a model cannot turn a rejected choice or an inline UI edit into a standing default', async () => {
  await withModel(
    body => body.includes('Pino') ? extracted('项目日志框架默认使用 Pino。') :
      body.includes('Blue') ? extracted('项目主题默认使用 Blue。') : '[]',
    async ({ drain, prompts }) => {
      for (const [sessionId, content] of [
        ['negative', '我们的日志框架已经不用 Pino 了。'],
        ['inline-edit', '处理一下展示效果。把按钮文字改为 Blue。'],
      ]) {
        await engine.ingestExternalTurns({
          source: 'jarvis2', sessionId, workspacePath: project, force: true,
          turns: [{ turnIndex: 0, role: 'user', content }],
        });
        await drain();
      }
      assert.ok(prompts.some(p => p.includes('Pino')));
      assert.doesNotMatch(text(await recall('rejected', '日志框架')), /Pino/);
      assert.doesNotMatch(text(await recall('inline', '主题')), /Blue/);
    },
  );
});

test('real extraction through a loopback model keeps work local to the project', async () => {
  await withModel(
    body => body.includes('orchidpipeline') ? extracted('orchidpipeline 部署前执行冒烟测试。', 'work_fact') : '[]',
    async ({ drain, prompts }) => {
      await engine.ingestExternalTurns({
        sessionId: 'actual-extract', source: 'jarvis2', workspacePath: project, force: true,
        turns: [{ role: 'user', content: 'orchidpipeline 部署前执行冒烟测试。', turnIndex: 1 }],
      });
      await drain();
      assert.equal(engine.runner.pendingCount, 0);
      assert.ok(prompts.length >= 2);
      assert.match(prompts[1], /orchidpipeline/);
      assert.doesNotMatch(JSON.stringify(prompts.slice(2)), /orchidpipeline/);
      assert.match(text(await recall('actual', 'orchidpipeline', project)), /冒烟测试/);
      assert.doesNotMatch(text(await recall('actual-b', 'orchidpipeline', other)), /冒烟测试/);
      assert.doesNotMatch(JSON.stringify(engine.runner.collectActiveFamilyRecords('work')), /orchidpipeline/);
    },
  );
});
