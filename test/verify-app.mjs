import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { redactLogText, readSafeTailLog } from '../src/log-tail.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BOOT_SCRIPT = path.join(ROOT, 'src', 'boot.mjs');

function seedIsolatedMemoryFixtures(memDir) {
  fs.mkdirSync(path.join(memDir, 'scenes', 'work'), { recursive: true });
  fs.mkdirSync(path.join(memDir, 'scenes', 'chat'), { recursive: true });

  fs.writeFileSync(
    path.join(memDir, 'persona-work.md'),
    [
      '# Engineering Team Doctrine',
      '',
      '- Verify changes in isolated sandboxes with repeatable integration checks.',
      '- Keep configuration persistence atomic and redact secrets in logs.',
    ].join('\n') + '\n',
    'utf8',
  );

  fs.writeFileSync(
    path.join(memDir, 'persona-chat.md'),
    [
      '# Personal Preferences',
      '',
      '- Values concise explanations, clean UI structure, and explicit error messages.',
    ].join('\n') + '\n',
    'utf8',
  );

  fs.writeFileSync(
    path.join(memDir, 'scenes', 'work', 'service-architecture.md'),
    [
      '-----META-START-----',
      'created: 2026-01-10',
      'updated: 2026-01-20',
      'summary: 分布式服务架构、限流熔断与可观测性设计实践',
      'heat: 4',
      '-----META-END-----',
      '',
      '# 服务架构实践',
      '',
      '- 入口网关执行令牌桶限流与链路追踪上下文透传。',
      '- 关键写操作采用幂等键与重试退避策略。',
    ].join('\n') + '\n',
    'utf8',
  );

  fs.writeFileSync(
    path.join(memDir, 'scenes', 'chat', 'personal-workflow.md'),
    [
      '-----META-START-----',
      'created: 2026-01-11',
      'updated: 2026-01-21',
      'summary: 日常知识整理与工具链效率习惯',
      'heat: 3',
      '-----META-END-----',
      '',
      '# 日常工作流',
      '',
      '- 偏好本地优先、离线可读的 Markdown 文档沉淀方式。',
    ].join('\n') + '\n',
    'utf8',
  );
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pm-app-test-'));
  const memDir = path.join(tmpRoot, 'memory');
  const tmpSoulDir = path.join(tmpRoot, 'souls');
  const tmpSessDb = path.join(tmpRoot, 'sessions-index.db');
  const tmpDaemonLog = path.join(tmpRoot, 'daemon.log');
  const tmpCfgPath = path.join(tmpRoot, 'config.json');
  const excludedDir = path.join(tmpRoot, 'excluded-project');

  fs.mkdirSync(tmpSoulDir, { recursive: true });
  fs.mkdirSync(excludedDir, { recursive: true });
  seedIsolatedMemoryFixtures(memDir);

  // Synthetic fixture secrets built via concatenation to avoid secret scanner false positives
  const fakeLogBearer = 'secret_' + 'token_1234560000';
  const fakeLogKey = 'sk-' + 'live1234560000abcdef';
  const fakeDirectKey = 'sk-' + 'testsecret9876543210';
  const fakeRemoteEmbedKey = 'sk-' + 'embedsecret43215678';

  // 1. Unit-test UTF-8 tail & secret redaction inside temp dir
  const tmpLog = path.join(tmpRoot, 'redaction-unit.log');
  const sample =
    '中文边界测试行\n'.repeat(200) +
    `Authorization: Bearer ${fakeLogBearer}\n` +
    `apiKey="${fakeLogKey}"\n` +
    'normal line ok\n';
  fs.writeFileSync(tmpLog, sample, 'utf8');
  const tail = readSafeTailLog(tmpLog, { maxBytes: 1024, maxLines: 20 });
  const joined = tail.lines.join('\n');
  assert.ok(!joined.includes(fakeLogBearer), 'Bearer token must be redacted');
  assert.ok(!joined.includes(fakeLogKey), 'sk- key must be redacted');
  assert.ok(!joined.includes('\uFFFD'), 'UTF-8 boundary must not produce replacement char');
  assert.equal(redactLogText(joined), joined, 'Redaction must be idempotent');
  console.log('1. Log tail UTF-8 & secret redaction OK');

  // 2. Write fully isolated config.json (zero dependency on real ~/.gemini or ~/.dsh/memory)
  const isolatedCfgObj = {
    dshMemoryDir: memDir,
    dshPrimeMemoryPkg: '',
    mode: 'auto',
    excludedWorkspaces: [excludedDir],
    daemon: {
      host: '127.0.0.1',
      port: 0,
      logFile: tmpDaemonLog,
    },
    recall: {
      enabled: true,
      includePersona: true,
      includeSceneNav: true,
      maxResults: 6,
      scoreThreshold: 0.2,
      maxCharsPerMemory: 600,
      maxTotalRecallChars: 4000,
      timeoutMs: 1400,
      decayHalfLifeDays: 30,
    },
    distill: {
      enabled: false,
      backend: 'agy-cli',
      minMessages: 4,
      idleSeconds: 180,
      maxInputChars: 48000,
      agyCli: {
        bin: '',
        model: 'gemini-4-hydrogen-low',
        effort: 'low',
        timeoutMs: 120000,
        autoCleanConversations: true,
      },
      direct: {
        baseURL: 'https://api.deepseek.com/v1',
        apiKey: fakeDirectKey,
        model: 'deepseek-chat',
        temperature: 0,
        timeoutMs: 120000,
      },
    },
    embedding: {
      mirror: 'https://hf-mirror.com',
      proxy: '',
      allowLocalModels: true,
      remote: {
        enabled: false,
        baseURL: '',
        apiKey: '',
        model: '',
        dimensions: 0,
        inputType: '',
      },
    },
    soul: {
      enabled: true,
      dataDir: tmpSoulDir,
      userName: '',
      applyToSubagents: false,
      periodicAnchorTurns: 12,
      reinjectOnCompact: true,
      temporalAwareness: true,
      reunionGapMinutes: 240,
      chatBadgeStyle: 'none',
    },
    sessions: {
      enabled: true,
      includeDsh: false,
      dbPath: tmpSessDb,
      syncIntervalMs: 35000,
    },
  };
  fs.writeFileSync(tmpCfgPath, JSON.stringify(isolatedCfgObj, null, 2), 'utf8');

  const server = spawn('node', [BOOT_SCRIPT], {
    env: {
      ...process.env,
      AGY_PRIME_MEMORY_CONFIG: tmpCfgPath,
      AGY_PRIME_MEMORY_STANDALONE: '1',
      AGY_PRIME_MEMORY_USE_DAEMON: '0',
      PLUGIN_DATA: tmpRoot,
      PLUGIN_ROOT: ROOT,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let serverStderr = '';
  server.stderr.on('data', (d) => {
    serverStderr += d.toString('utf8');
  });

  const rl = readline.createInterface({ input: server.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const res = pending.get(msg.id);
      pending.delete(msg.id);
      res(msg);
    }
  });

  let nextId = 1;
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 15000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    // Initialize & capabilities
    const init = await rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'verify-app', version: '1.0' },
    });
    assert.equal(init.result.serverInfo.version, '0.3.0');
    assert.ok(init.result.capabilities.resources, 'Server must declare resources capability');
    assert.ok(init.result.capabilities.tools, 'Server must declare tools capability');
    console.log('2. MCP initialize capabilities (tools + resources, v0.3.0) OK');

    // Resources list & read
    const resList = await rpc('resources/list');
    const appRes = resList.result.resources.find((r) => r.uri === 'ui://prime-memory/app.html');
    assert.ok(appRes, 'ui://prime-memory/app.html must be listed');
    assert.equal(appRes.mimeType, 'text/html;profile=mcp-app');

    const resRead = await rpc('resources/read', { uri: 'ui://prime-memory/app.html' });
    const htmlItem = resRead.result.contents[0];
    assert.equal(htmlItem.mimeType, 'text/html;profile=mcp-app');
    assert.ok(htmlItem.text.length > 5000 && htmlItem.text.length < 1024 * 1024);
    assert.ok(!/<script[^>]+src=/i.test(htmlItem.text), 'No external scripts allowed by CSP');
    assert.ok(!/<link[^>]+rel=["']stylesheet/i.test(htmlItem.text), 'No external stylesheets allowed by CSP');
    assert.ok(!/\bonclick=/i.test(htmlItem.text), 'No inline onclick handlers allowed');
    console.log(`3. MCP resources/read OK (${(htmlItem.text.length / 1024).toFixed(1)} KB single-file HTML)`);

    // Tools list metadata verification
    const tList = await rpc('tools/list');
    const dashTool = tList.result.tools.find((t) => t.name === 'memory_open_dashboard');
    assert.equal(dashTool._meta.ui.resourceUri, 'ui://prime-memory/app.html');
    const epTypes = dashTool._meta['com.google.antigravity/ui'].entrypoints.map((e) => e.type);
    assert.deepEqual(epTypes, ['aux_pane', 'global']);
    const appTools = tList.result.tools.filter((t) => t.name.startsWith('app_'));
    assert.ok(appTools.length >= 21, `Expected >=21 app-only tools, got ${appTools.length}`);
    assert.ok(
      appTools.some((t) => t.name === 'app_embedding_state'),
      'app_embedding_state must be listed as an app-only tool',
    );
    assert.ok(tList.result.tools.some((t) => t.name === 'session_search'), 'session_search must be model-visible');
    const sessReadTool = tList.result.tools.find((t) => t.name === 'session_read');
    const appSessReadTool = tList.result.tools.find((t) => t.name === 'app_session_read');
    assert.ok(sessReadTool, 'session_read must be model-visible');
    assert.ok(appSessReadTool, 'app_session_read must be listed');
    assert.ok(sessReadTool.inputSchema?.properties?.offset, 'session_read schema must include offset');
    assert.ok(sessReadTool.inputSchema?.properties?.limitTurns, 'session_read schema must include limitTurns');
    assert.ok(appSessReadTool.inputSchema?.properties?.offset, 'app_session_read schema must include offset');
    assert.ok(appSessReadTool.inputSchema?.properties?.limitTurns, 'app_session_read schema must include limitTurns');
    for (const t of appTools) {
      assert.deepEqual(t._meta.ui.visibility, ['app'], `${t.name} must be app-only`);
    }
    console.log(`4. MCP tools/list metadata OK (dashboard entrypoints + ${appTools.length} app-only tools)`);

    // Seed synthetic work & chat memories + verify app_add_record / app_retire_records / app_restore_records
    const seededWork1 = await rpc('tools/call', {
      name: 'memory_add',
      arguments: {
        content: '分布式限流网关采用令牌桶算法并按租户隔离配额，防止单租户突发流量打满后端。',
        type: 'work_method',
        scene_name: '服务架构',
        hall: 'work',
        priority: 90,
      },
    });
    assert.ok(!seededWork1.result.isError);

    const seededChat1 = await rpc('tools/call', {
      name: 'memory_add',
      arguments: {
        content: '偏好使用本地优先的 Markdown 笔记体系来沉淀开源组件源码研读记录。',
        type: 'persona',
        scene_name: '日常工作流',
        hall: 'learning',
        priority: 80,
      },
    });
    assert.ok(!seededChat1.result.isError);

    const seededToRetire = await rpc('tools/call', {
      name: 'memory_add',
      arguments: {
        content: '临时待归档条目：旧版轮询接口已迁移至事件驱动消费模式。',
        type: 'work_fact',
        scene_name: '服务架构',
        hall: 'work',
        priority: 60,
      },
    });
    const retireId = seededToRetire.result.structuredContent.id;

    const appAdded = await rpc('tools/call', {
      name: 'app_add_record',
      arguments: {
        content: '学习笔记：SQLite FTS5 trigram 分词器支持中英文任意子串匹配。',
        type: 'work_fact',
        scene_name: '存储索引',
        hall: 'learning',
        priority: 85,
      },
    });
    assert.ok(!appAdded.result.isError);
    const restoreCandidateId = appAdded.result.structuredContent.id;

    // Retire both, then restore one -> 1 permanently retired, 3 active
    const retireRes = await rpc('tools/call', {
      name: 'app_retire_records',
      arguments: { ids: [retireId, restoreCandidateId] },
    });
    assert.equal(retireRes.result.structuredContent.retired, 2);

    const restoreRes = await rpc('tools/call', {
      name: 'app_restore_records',
      arguments: { ids: [restoreCandidateId] },
    });
    const restoredRaw = restoreRes.result.structuredContent.restored;
    const restoredCount =
      typeof restoredRaw === 'object' && restoredRaw !== null ? restoredRaw.restored : restoredRaw;
    assert.equal(restoredCount, 1);
    console.log('5. Synthetic memory seeding + app_add_record / app_retire_records / app_restore_records OK');

    // Launch dashboard with empty args {} and call app_overview
    const dashRes = await rpc('tools/call', { name: 'memory_open_dashboard', arguments: {} });
    const dashPayloadSize = Buffer.byteLength(JSON.stringify(dashRes.result), 'utf8');
    assert.ok(dashPayloadSize < 200 * 1024, `Dashboard snapshot should be compact, got ${dashPayloadSize}B`);
    assert.ok(dashRes.result.structuredContent.status.counts.l1Active >= 3);
    assert.equal(dashRes.result.structuredContent.config.distill.direct.hasApiKey, true);
    assert.equal(dashRes.result.structuredContent.config.distill.direct.apiKeyMask, '****3210');
    assert.ok(
      !JSON.stringify(dashRes.result).includes(fakeDirectKey),
      'Raw API key must NEVER appear in tool output',
    );

    const overviewRes = await rpc('tools/call', { name: 'app_overview', arguments: {} });
    assert.ok(!overviewRes.result.isError);
    assert.ok(overviewRes.result.structuredContent.status.counts.l1Active >= 3);
    console.log(`6. memory_open_dashboard {} & app_overview OK (${(dashPayloadSize / 1024).toFixed(1)} KB, apiKey masked)`);

    // Paginated active, retired, hall filtering & app_get_record detail
    const activeRecs = await rpc('tools/call', {
      name: 'app_list_records',
      arguments: { tab: 'active', page: 1, pageSize: 10 },
    });
    assert.ok(activeRecs.result.structuredContent.total >= 3);
    const retiredRecs = await rpc('tools/call', {
      name: 'app_list_records',
      arguments: { tab: 'retired', page: 1, pageSize: 10 },
    });
    assert.equal(retiredRecs.result.structuredContent.total, 1);
    assert.equal(retiredRecs.result.structuredContent.items[0].id, retireId);

    const hallRecs = await rpc('tools/call', {
      name: 'app_list_records',
      arguments: { tab: 'active', hall: 'learning', page: 1, pageSize: 5 },
    });
    const hallData = hallRecs.result.structuredContent;
    assert.equal(hallData.total, 2, 'learning hall should have 2 active records');
    for (const it of hallData.items) {
      assert.equal(it.hall, 'learning', 'Every returned record must match hall=learning');
    }
    const recDetail = await rpc('tools/call', {
      name: 'app_get_record',
      arguments: { id: hallData.items[0].id },
    });
    assert.equal(recDetail.result.structuredContent.id, hallData.items[0].id);
    assert.ok(recDetail.result.structuredContent.content.length > 0);
    console.log(
      `7. app_list_records (active=${activeRecs.result.structuredContent.total}, retired=${retiredRecs.result.structuredContent.total}, learning=${hallData.total}) & app_get_record OK`,
    );

    // app_get_config + hot-reload app_save_config (apiKey mask/__UNCHANGED__, embedding, agyCli.bin)
    const getCfgRes = await rpc('tools/call', { name: 'app_get_config', arguments: {} });
    assert.ok(!getCfgRes.result.isError);
    assert.equal(getCfgRes.result.structuredContent.distill.direct.hasApiKey, true);
    assert.ok(!JSON.stringify(getCfgRes.result).includes(fakeDirectKey), 'app_get_config must never leak raw API key');

    const saveRes = await rpc('tools/call', {
      name: 'app_save_config',
      arguments: {
        patch: {
          mode: 'work',
          recall: { maxResults: 8 },
          distill: {
            enabled: true,
            backend: 'direct',
            agyCli: {
              bin: 'agy',
            },
            direct: {
              baseURL: 'https://api.deepseek.com/v1',
              model: 'deepseek-chat',
              apiKey: '__UNCHANGED__',
            },
          },
          embedding: {
            mirror: 'https://huggingface.co',
            proxy: 'http://127.0.0.1:10809',
            allowLocalModels: true,
            remote: {
              enabled: false,
              baseURL: 'https://api.example.com/v1',
              apiKey: fakeRemoteEmbedKey,
              model: 'text-embedding-3-small',
              dimensions: 1536,
              inputType: '',
            },
          },
        },
      },
    });
    assert.ok(!saveRes.result.isError, `app_save_config failed: ${JSON.stringify(saveRes.result)}`);
    assert.equal(saveRes.result.structuredContent.saved, true);
    assert.equal(saveRes.result.structuredContent.config.mode, 'work');
    assert.equal(saveRes.result.structuredContent.config.recall.maxResults, 8);
    assert.equal(saveRes.result.structuredContent.config.distill.backend, 'direct');
    assert.equal(saveRes.result.structuredContent.config.distill.agyCli.bin, 'agy');
    assert.equal(saveRes.result.structuredContent.config.embedding?.mirror, 'https://huggingface.co');
    assert.equal(saveRes.result.structuredContent.config.embedding?.proxy, 'http://127.0.0.1:10809');
    assert.equal(saveRes.result.structuredContent.config.embedding?.remote?.dimensions, 1536);
    assert.ok(
      !JSON.stringify(saveRes.result).includes(fakeDirectKey),
      'Saved config response must not leak direct API key',
    );
    assert.ok(
      !JSON.stringify(saveRes.result).includes(fakeRemoteEmbedKey),
      'Saved config response must not leak remote embedding API key',
    );
    assert.equal(saveRes.result.structuredContent.config.sessions?.enabled, true);
    assert.equal(saveRes.result.structuredContent.config.sessions?.includeDsh, false);
    assert.equal(saveRes.result.structuredContent.config.sessions?.syncIntervalMs, 35000);

    // Second save preserving remote embedding key via __UNCHANGED__ and clearing dimensions back to 0
    const saveRes2 = await rpc('tools/call', {
      name: 'app_save_config',
      arguments: {
        patch: {
          embedding: {
            remote: {
              apiKey: '__UNCHANGED__',
              dimensions: 0,
            },
          },
        },
      },
    });
    assert.ok(!saveRes2.result.isError, `Second app_save_config failed: ${JSON.stringify(saveRes2.result)}`);
    assert.equal(saveRes2.result.structuredContent.saved, true);
    assert.equal(
      saveRes2.result.structuredContent.config.embedding?.remote?.dimensions,
      0,
      'Explicitly setting embedding.remote.dimensions to 0 must clear previous 1536 value',
    );

    const persisted = JSON.parse(fs.readFileSync(tmpCfgPath, 'utf8'));
    assert.equal(persisted.distill.direct.apiKey, fakeDirectKey, 'Existing direct apiKey must be preserved');
    assert.equal(persisted.distill.agyCli.bin, 'agy', 'Persisted agyCli.bin must be updated');
    assert.equal(persisted.embedding?.mirror, 'https://huggingface.co', 'Persisted embedding.mirror must be updated');
    assert.equal(persisted.embedding?.proxy, 'http://127.0.0.1:10809', 'Persisted embedding.proxy must be updated');
    assert.equal(
      persisted.embedding?.remote?.dimensions,
      0,
      'Persisted embedding.remote.dimensions must be explicitly cleared to 0',
    );
    assert.equal(
      persisted.embedding?.remote?.apiKey,
      fakeRemoteEmbedKey,
      'Existing embedding.remote.apiKey must be preserved across __UNCHANGED__',
    );
    assert.equal(persisted.sessions?.enabled, true);
    assert.equal(persisted.sessions?.includeDsh, false);
    assert.equal(persisted.sessions?.syncIntervalMs, 35000);
    assert.deepEqual(persisted.excludedWorkspaces, [excludedDir]);
    assert.ok(persisted.daemon && typeof persisted.daemon === 'object');
    console.log('8. app_get_config + app_save_config hot-reload (apiKey, embedding, agyCli.bin, sessions) OK');

    // Fail-closed validation: direct backend with cleared apiKey, invalid embedding mirror/inputType, dangerous agyCli.bin
    const badSave = await rpc('tools/call', {
      name: 'app_save_config',
      arguments: {
        patch: {
          distill: {
            enabled: true,
            backend: 'direct',
            direct: { clearApiKey: true },
          },
        },
      },
    });
    assert.equal(badSave.result.isError, true, 'Missing apiKey for direct backend must be rejected');

    const badMirrorSave = await rpc('tools/call', {
      name: 'app_save_config',
      arguments: {
        patch: {
          embedding: {
            mirror: 'https://hf-mirror.com/invalid path',
          },
        },
      },
    });
    assert.equal(badMirrorSave.result.isError, true, 'Invalid embedding.mirror URL with spaces must be rejected');

    const badInputTypeSave = await rpc('tools/call', {
      name: 'app_save_config',
      arguments: {
        patch: {
          embedding: {
            remote: {
              inputType: 'passage',
            },
          },
        },
      },
    });
    assert.equal(badInputTypeSave.result.isError, true, 'Invalid embedding.remote.inputType must be rejected');

    const badAgyBinSave = await rpc('tools/call', {
      name: 'app_save_config',
      arguments: {
        patch: {
          distill: {
            agyCli: {
              bin: 'agy&calc.exe',
            },
          },
        },
      },
    });
    assert.equal(badAgyBinSave.result.isError, true, 'Dangerous distill.agyCli.bin with & metacharacter must be rejected');
    console.log('9. app_save_config fail-closed validation (direct key, mirror URL, inputType, agyCli.bin) OK');

    // app_embedding_state check
    const embedStateRes = await rpc('tools/call', { name: 'app_embedding_state', arguments: {} });
    assert.ok(!embedStateRes.result.isError, `app_embedding_state failed: ${JSON.stringify(embedStateRes.result)}`);
    assert.ok(
      embedStateRes.result.structuredContent && typeof embedStateRes.result.structuredContent === 'object',
      'app_embedding_state must return structured state object',
    );
    assert.ok(
      !JSON.stringify(embedStateRes.result).includes(fakeRemoteEmbedKey),
      'app_embedding_state must never leak raw remote embedding API key',
    );
    console.log('10. app_embedding_state OK');

    // Ruminate status + recall log + tail log
    const rumSt = await rpc('tools/call', { name: 'app_ruminate_status', arguments: {} });
    assert.equal(rumSt.result.structuredContent.supported, true);
    assert.equal(rumSt.result.structuredContent.running, false);
    const recLog = await rpc('tools/call', { name: 'app_recall_log', arguments: { limit: 10 } });
    assert.ok(Array.isArray(recLog.result.structuredContent.items));
    const tailLog = await rpc('tools/call', { name: 'app_tail_log', arguments: { maxBytes: 8192, maxLines: 30 } });
    assert.ok(Array.isArray(tailLog.result.structuredContent.lines));
    console.log('11. app_ruminate_status / app_recall_log / app_tail_log OK');

    // Scenes real-field regression check (must expose valid .md file names!)
    const scenesRes = await rpc('tools/call', { name: 'app_list_scenes', arguments: {} });
    const scenesData = scenesRes.result.structuredContent;
    assert.ok(Array.isArray(scenesData.work) && scenesData.work.length > 0, 'work scenes must be non-empty');
    assert.ok(Array.isArray(scenesData.chat) && scenesData.chat.length > 0, 'chat scenes must be non-empty');
    for (const s of [...scenesData.work, ...scenesData.chat]) {
      assert.ok(
        typeof s.file === 'string' && s.file.endsWith('.md'),
        `Scene file must end with .md, got ${JSON.stringify(s)}`,
      );
    }
    const readOneScene = await rpc('tools/call', {
      name: 'app_read_scene',
      arguments: { name: scenesData.work[0].file, family: 'work' },
    });
    assert.ok(readOneScene.result.structuredContent.content.length > 20, 'Reading first work scene must return content');
    const readPersona = await rpc('tools/call', {
      name: 'app_read_scene',
      arguments: { name: 'persona-work.md', family: 'work' },
    });
    assert.ok(readPersona.result.structuredContent.content.includes('Engineering Team Doctrine'));
    console.log(
      `12. app_list_scenes + app_read_scene OK (work=${scenesData.work.length}, chat=${scenesData.chat.length}, first=${scenesData.work[0].file})`,
    );

    // Knowledge Graph overview + Cognitive Hall 8-corner distribution
    const graphOv = await rpc('tools/call', {
      name: 'app_graph_overview',
      arguments: { limit: 160, type: 'all' },
    });
    const graphSize = Buffer.byteLength(JSON.stringify(graphOv.result), 'utf8');
    assert.ok(graphSize < 250 * 1024, `Graph overview payload must be <250KB, got ${graphSize}B`);
    const gd = graphOv.result.structuredContent;
    assert.ok(Array.isArray(gd.nodes), 'Graph overview should return nodes array');
    assert.ok(Array.isArray(gd.edges), 'Graph overview should return edges array');
    assert.equal(gd.hallDistribution.corners.length, 8, 'Cognitive Hall must have 8 corners');
    const learningCorner = gd.hallDistribution.corners.find((c) => c.id === 'learning');
    const workCorner = gd.hallDistribution.corners.find((c) => c.id === 'work');
    assert.equal(learningCorner?.count, 2);
    assert.ok((workCorner?.count ?? 0) >= 1);
    console.log(
      `13. app_graph_overview OK (${(graphSize / 1024).toFixed(1)} KB, corners=8, learning=${learningCorner.count}, work=${workCorner.count})`,
    );

    // 14. Soul MCP App & agent-tool E2E (isolated in tmpSoulDir)
    const bindTool = tList.result.tools.find((t) => t.name === 'app_soul_set_binding');
    assert.equal(bindTool.inputSchema.properties.characterId.type, 'string', 'characterId schema must be single-type string');

    const badCard = await rpc('tools/call', { name: 'app_soul_save_card', arguments: { name: '   ' } });
    assert.equal(badCard.result.isError, true, 'Blank card name must be rejected');

    const nullNumSave = await rpc('tools/call', {
      name: 'app_save_config',
      arguments: { patch: { soul: { periodicAnchorTurns: null, reunionGapMinutes: '' } } },
    });
    assert.equal(nullNumSave.result.structuredContent.saved, true);
    assert.equal(nullNumSave.result.structuredContent.config.soul.periodicAnchorTurns, 12);
    assert.equal(nullNumSave.result.structuredContent.config.soul.reunionGapMinutes, 240);

    const sSave = await rpc('tools/call', {
      name: 'app_soul_save_card',
      arguments: {
        id: 'e2e-char',
        name: 'E2E 搭档',
        tagline: '测试角色',
        body: '你是 {{char}}，与 {{user}} 配合完成端到端测试。',
        pairNote: '保持简洁。',
        isNew: true,
      },
    });
    assert.equal(sSave.result.structuredContent.created, true);

    const sDup = await rpc('tools/call', {
      name: 'app_soul_save_card',
      arguments: { id: 'e2e-char', name: 'E2E Dup', isNew: true },
    });
    assert.equal(sDup.result.isError, true, 'Duplicate card ID with isNew:true must be rejected');

    const sBind = await rpc('tools/call', {
      name: 'app_soul_set_binding',
      arguments: { scope: 'conversation', conversationId: 'e2e-conv', characterId: 'e2e-char' },
    });
    assert.equal(sBind.result.structuredContent.preview.active, true);
    assert.ok(sBind.result.structuredContent.preview.prompt.includes('Artifact Purity Shield'));

    await rpc('tools/call', {
      name: 'app_soul_set_binding',
      arguments: { scope: 'conversation', conversationId: 'e2e-conv', paused: true },
    });
    const sState = await rpc('tools/call', { name: 'app_soul_state', arguments: { conversationId: 'e2e-conv' } });
    assert.equal(sState.result.structuredContent.bindings.conversations['e2e-conv'].characterId, 'e2e-char');

    const sCtrl = await rpc('tools/call', {
      name: 'soul_control',
      arguments: { action: 'status', conversationId: 'e2e-conv' },
    });
    assert.equal(sCtrl.result.structuredContent.characterId, 'e2e-char');
    assert.equal(sCtrl.result.structuredContent.paused, true);
    assert.equal(sCtrl.result.structuredContent.prompt, undefined);

    const sDel = await rpc('tools/call', {
      name: 'app_soul_delete_card',
      arguments: { id: 'e2e-char' },
    });
    assert.equal(sDel.result.structuredContent.deleted, true);
    console.log('14. Soul MCP E2E (schema/overwrite/pause-preserve/null-num) OK');

    // 15. Active record with tags: ["superseded"] must NOT become a ghost record
    const daemonFile = path.join(memDir, 'agy-prime-memory-daemon.json');
    assert.ok(fs.existsSync(daemonFile), 'Isolated daemon descriptor should exist for HTTP upsert');
    const daemonInfo = JSON.parse(fs.readFileSync(daemonFile, 'utf8'));
    const statusBeforeTaggedRes = await rpc('tools/call', { name: 'memory_status', arguments: {} });
    const statusBeforeTagged = JSON.parse(statusBeforeTaggedRes.result.content[0].text);

    const taggedUpsertResp = await fetch(`http://127.0.0.1:${daemonInfo.port}/api/v1/memory/upsert`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${daemonInfo.token}`,
      },
      body: JSON.stringify({
        source_id: 'verify-app',
        external_key: 'superseded-tag-active-1',
        content: '活跃记忆：metadata.tags 包含 superseded 字样但并非 dsh_superseded 退场标记。',
        type: 'work_fact',
        hall: 'work',
        scene_name: '服务架构',
        priority: 75,
        tags: ['superseded'],
      }),
    });
    assert.equal(taggedUpsertResp.status, 200, `Expected HTTP 200 for tagged upsert, got ${taggedUpsertResp.status}`);
    const taggedUpsertJson = await taggedUpsertResp.json();
    const taggedRecordId = taggedUpsertJson.id;
    assert.ok(taggedRecordId, 'Tagged active record must return an id');

    const statusAfterTaggedRes = await rpc('tools/call', { name: 'memory_status', arguments: {} });
    const statusAfterTagged = JSON.parse(statusAfterTaggedRes.result.content[0].text);
    assert.equal(
      statusAfterTagged.counts.l1Active,
      statusBeforeTagged.counts.l1Active + 1,
      'memory_status l1Active must include active record with tags:["superseded"]',
    );
    assert.equal(
      statusAfterTagged.counts.l1Retired,
      statusBeforeTagged.counts.l1Retired,
      'Active record with tags:["superseded"] must not be miscounted as retired',
    );

    const activeAfterTaggedRes = await rpc('tools/call', {
      name: 'app_list_records',
      arguments: { tab: 'active', page: 1, pageSize: 50 },
    });
    const activeAfterTagged = activeAfterTaggedRes.result.structuredContent;
    assert.equal(
      activeAfterTagged.total,
      statusBeforeTagged.counts.l1Active + 1,
      'app_list_records(active) total must include record with tags:["superseded"]',
    );
    assert.ok(
      activeAfterTagged.items.some((it) => it.id === taggedRecordId),
      `app_list_records(active) must list active record ${taggedRecordId} with tags:["superseded"]`,
    );
    console.log('15. Active record with tags:["superseded"] ghost-record regression OK');

    // 16. app_embedding_switch({ source: 'off' }) must report dims === 0 and needsSetup === false
    const switchOffRes = await rpc('tools/call', {
      name: 'app_embedding_switch',
      arguments: { source: 'off' },
    });
    assert.ok(!switchOffRes.result.isError, `app_embedding_switch(off) failed: ${JSON.stringify(switchOffRes.result)}`);

    let offStatus = null;
    const switchDeadline = Date.now() + 5000;
    while (Date.now() < switchDeadline) {
      const embStResp = await rpc('tools/call', { name: 'app_embedding_state', arguments: {} });
      const embSt = embStResp.result.structuredContent || {};
      const stResp = await rpc('tools/call', { name: 'memory_status', arguments: {} });
      offStatus = JSON.parse(stResp.result.content[0].text);
      if (offStatus.embedding?.source === 'off' && !embSt.switching) {
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(offStatus?.embedding?.source, 'off', `Expected embedding.source === 'off', got ${JSON.stringify(offStatus?.embedding)}`);
    assert.equal(offStatus?.embedding?.dims, 0, `Expected embedding.dims === 0 when source='off', got ${JSON.stringify(offStatus?.embedding)}`);
    assert.equal(
      offStatus?.embedding?.needsSetup,
      false,
      `Expected embedding.needsSetup === false when source='off', got ${JSON.stringify(offStatus?.embedding)}`,
    );
    console.log('16. app_embedding_switch({ source: "off" }) dims=0 & needsSetup=false OK');

    // 17. Credentialed embedding.proxy redaction in app_get_config / app_embedding_state & safe verbatim re-save
    const fakeProxyCreds = 'demo' + ':' + 'pass';
    const fakeAuthProxy = 'http://' + fakeProxyCreds + '@127.0.0.1:8080';

    const saveAuthProxyRes = await rpc('tools/call', {
      name: 'app_save_config',
      arguments: { patch: { embedding: { proxy: fakeAuthProxy } } },
    });
    assert.ok(!saveAuthProxyRes.result.isError, `Saving credentialed embedding.proxy failed: ${JSON.stringify(saveAuthProxyRes.result)}`);
    assert.equal(saveAuthProxyRes.result.structuredContent.saved, true);
    assert.ok(
      !JSON.stringify(saveAuthProxyRes.result).includes(fakeProxyCreds),
      'app_save_config response must redact proxy credentials',
    );

    const cfgRedactedProxyRes = await rpc('tools/call', { name: 'app_get_config', arguments: {} });
    assert.ok(!cfgRedactedProxyRes.result.isError);
    const redactedProxyFromCfg = cfgRedactedProxyRes.result.structuredContent.embedding?.proxy || '';
    assert.ok(redactedProxyFromCfg.length > 0, 'app_get_config must return non-empty redacted proxy');
    assert.ok(!redactedProxyFromCfg.includes(fakeProxyCreds), 'app_get_config proxy must not contain raw credentials');
    assert.ok(!JSON.stringify(cfgRedactedProxyRes.result).includes(fakeProxyCreds), 'app_get_config payload must not leak proxy credentials');

    const stateRedactedProxyRes = await rpc('tools/call', { name: 'app_embedding_state', arguments: {} });
    assert.ok(!stateRedactedProxyRes.result.isError);
    const redactedProxyFromState = stateRedactedProxyRes.result.structuredContent.proxy || '';
    assert.ok(redactedProxyFromState.length > 0, 'app_embedding_state must return non-empty redacted proxy');
    assert.ok(!redactedProxyFromState.includes(fakeProxyCreds), 'app_embedding_state proxy must not contain raw credentials');
    assert.ok(!JSON.stringify(stateRedactedProxyRes.result).includes(fakeProxyCreds), 'app_embedding_state payload must not leak proxy credentials');

    const resaveRedactedProxyRes = await rpc('tools/call', {
      name: 'app_save_config',
      arguments: { patch: { embedding: { proxy: redactedProxyFromCfg } } },
    });
    assert.ok(
      !resaveRedactedProxyRes.result.isError,
      `Re-saving redacted proxy verbatim must succeed without error: ${JSON.stringify(resaveRedactedProxyRes.result)}`,
    );
    assert.equal(resaveRedactedProxyRes.result.structuredContent.saved, true);
    assert.ok(!JSON.stringify(resaveRedactedProxyRes.result).includes(fakeProxyCreds), 'Re-save response must remain redacted');
    const persistedAfterProxyResave = JSON.parse(fs.readFileSync(tmpCfgPath, 'utf8'));
    assert.equal(
      persistedAfterProxyResave.embedding?.proxy,
      fakeAuthProxy,
      'Re-saving redacted proxy verbatim must preserve original credentialed proxy in config.json',
    );

    const clearProxyRes = await rpc('tools/call', {
      name: 'app_save_config',
      arguments: { patch: { embedding: { proxy: '' } } },
    });
    assert.ok(!clearProxyRes.result.isError, `Clearing embedding.proxy failed: ${JSON.stringify(clearProxyRes.result)}`);
    assert.equal(clearProxyRes.result.structuredContent.config?.embedding?.proxy, '');
    const persistedAfterProxyClear = JSON.parse(fs.readFileSync(tmpCfgPath, 'utf8'));
    assert.equal(persistedAfterProxyClear.embedding?.proxy, '', 'embedding.proxy must be restored to empty string');
    console.log('17. Credentialed embedding.proxy redaction, verbatim re-save & restore OK');

    console.log('\nALL ISOLATED MCP APP VERIFICATIONS PASSED!');
  } finally {
    server.stdin.end();
    await new Promise((r) => {
      server.once('exit', r);
      setTimeout(() => {
        try {
          server.kill('SIGKILL');
        } catch {}
        r();
      }, 3000);
    });
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
    if (serverStderr.trim()) {
      console.log('Server stderr:\n', serverStderr.trim());
    }
  }
}

main().catch((err) => {
  console.error('APP VERIFICATION FAILED:', err);
  process.exit(1);
});
