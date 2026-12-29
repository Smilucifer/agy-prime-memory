import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import {
  SessionIndexManager,
  decodeDshBucketName,
  decompressAllZstdFrames,
  isDshBucketExcluded,
  isWorkspaceExcluded,
  normalizeWorkspacePath,
} from '../src/session-index.mjs';
import { highlightEscaped } from '../ui/sessions-view.js';

function makeZstdFrames(lines) {
  return Buffer.concat(
    lines.map((line) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(line)}\n`, 'utf8'))),
  );
}

async function main() {
  // 1. Path normalization, Chinese bucket decoding & exclusion boundary checks
  assert.equal(normalizeWorkspacePath('file:///D%3A/Work/PrivateProj/'), 'd:/work/privateproj');
  assert.equal(normalizeWorkspacePath('D:\\Work\\PrivateProj'), 'd:/work/privateproj');
  assert.equal(
    decodeDshBucketName('--D-Work-Docs-~7B14~8BB0--'),
    'D:/Work/Docs/笔记',
  );
  assert.equal(isWorkspaceExcluded('D:\\Work\\PrivateProj', ['D:\\Work\\PrivateProj']), true);
  assert.equal(
    isWorkspaceExcluded('D:\\Work\\PrivateProj\\submod', ['D:\\Work\\PrivateProj']),
    true,
  );
  assert.equal(
    isWorkspaceExcluded('D:\\Work\\PrivateProj-Backup', ['D:\\Work\\PrivateProj']),
    false,
    'Prefix boundary must not false-exclude sibling folder',
  );
  console.log('1. Path normalization, bucket decoding & exclusion boundary OK');

  // 2. Multi-frame Zstd round-trip (RFC 8878 concatenated frames)
  const multiBuf = makeZstdFrames([
    { type: 'session', version: 4, id: 's1', cwd: 'D:\\Work' },
    { type: 'session/title', data: { title: '多帧测试', source: { kind: 'provider' } } },
  ]);
  const decoded = decompressAllZstdFrames(multiBuf);
  assert.equal(decoded.trim().split(/\r?\n/).length, 2, 'Must decode all concatenated Zstd frames');
  console.log('2. Multi-frame Zstd decoding OK');

  // 3. Build isolated synthetic AGY + DSH fixture tree
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pm-sess-test-'));
  const dbPath = path.join(tmpRoot, 'sessions-index.db');
  const brainDir = path.join(tmpRoot, 'brain');
  const summariesDbPath = path.join(tmpRoot, 'conversation_summaries.db');
  const dshDir = path.join(tmpRoot, 'dsh-sessions');

  try {
    // Prepare synthetic AGY summaries DB
    const sdb = new DatabaseSync(summariesDbPath);
    sdb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT,
        title TEXT,
        workspace_uris TEXT,
        last_modified_time TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER
      );
    `);
    const insSum = sdb.prepare(
      'INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)',
    );
    insSum.run(
      'agy-conv-main-1',
      '工作流从 DSH 迁移到 AGY',
      JSON.stringify(['file:///d%3A/Work']),
      '2026-12-28T03:00:00Z',
      '',
      0,
    );
    insSum.run(
      'agy-conv-sub-1',
      'Subagent Noise',
      JSON.stringify(['file:///d%3A/Work']),
      '2026-12-28T03:01:00Z',
      'agy-conv-main-1',
      1,
    );
    insSum.run(
      'agy-conv-excluded-1',
      '内部保密项目评审',
      JSON.stringify(['file:///d%3A/Work/PrivateProj']),
      '2026-12-28T03:02:00Z',
      '',
      0,
    );
    sdb.close();

    // AGY main transcript
    const writeTranscript = (cid, entries) => {
      const dir = path.join(brainDir, cid, '.system_generated', 'logs');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'transcript.jsonl'),
        entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
        'utf8',
      );
    };

    writeTranscript('agy-conv-main-1', [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-28T02:10:00Z',
        content: '<USER_REQUEST>\n我们把定时任务迁移到 AGY，紧凑排版记得保留。\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-28T02:11:00Z',
        content: '已完成联动迁移验证，sidecar.json 校验通过且 trigram 索引命中正常。',
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-28T02:12:00Z',
        content: '',
      },
    ]);
    writeTranscript('agy-conv-sub-1', [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-28T02:15:00Z',
        content: 'SUBAGENT_SECRET_MARKER_SHOULD_NOT_INDEX',
      },
    ]);
    writeTranscript('agy-conv-excluded-1', [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-28T02:20:00Z',
        content: 'EXCLUDED_SECRET_TOKEN_999999 定时任务评审',
      },
    ]);

    // DSH normal main session, subagent session, mnemon session, and excluded workspace session
    const writeDsh = (bucket, sid, lines) => {
      const dir = path.join(dshDir, bucket, sid);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), makeZstdFrames(lines));
    };

    writeDsh('--D-Work-Code-SampleApp--', 'session-dsh-main-1', [
      {
        type: 'session',
        version: 4,
        id: 'session-dsh-main-1',
        createdAt: 1797785056000,
        cwd: 'D:\\Work\\Code\\SampleApp',
        delegationDepth: 0,
      },
      {
        type: 'user/message',
        seq: 1,
        time: 1797785057000,
        data: { source: { kind: 'plugin:memory' }, content: [{ type: 'text', text: '<relevant-memories>SHOULD_SKIP_INJECTED</relevant-memories>' }] },
      },
      {
        type: 'user/message',
        seq: 2,
        time: 1797785058000,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我查一下 SampleApp 编码器回退与双通道发布规范 MITNC' }] },
      },
      {
        type: 'session/title',
        seq: 3,
        time: 1797785059000,
        data: { title: 'SampleApp 双通道发布与编码回退规范', source: { kind: 'provider' } },
      },
      {
        type: 'assistant/message',
        seq: 4,
        time: 1797785060000,
        data: {
          message: {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: 'INTERNAL_REASONING_SHOULD_SKIP' },
              { type: 'text', text: '已核对双通道发布与编码器映射，采用私有源码仓 + 公开 Release 仓。' },
            ],
          },
        },
      },
      {
        type: 'tool/result',
        seq: 5,
        time: 1797785061000,
        data: { message: { role: 'tool', content: [{ type: 'text', text: 'TOOL_NOISE_SHOULD_SKIP' }] } },
      },
    ]);

    writeDsh('--D-Work-Code-SampleApp--', 'session-dsh-sub-1', [
      {
        type: 'session',
        version: 4,
        id: 'session-dsh-sub-1',
        createdAt: 1797785056000,
        cwd: 'D:\\Work\\Code\\SampleApp',
        origin: 'subagent',
        delegationDepth: 1,
      },
      {
        type: 'user/message',
        seq: 1,
        time: 1797785057000,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'DSH_SUBAGENT_SHOULD_SKIP' }] },
      },
    ]);

    writeDsh('--D-Work-Code--', 'mnemon-review-owner-v1-123', [
      { type: 'session', version: 4, id: 'mnemon-review-owner-v1-123', cwd: 'D:\\Work\\Code' },
      {
        type: 'user/message',
        seq: 1,
        time: 1797785057000,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'MNEMON_NOISE_SHOULD_SKIP' }] },
      },
    ]);

    writeDsh('--D-Work-PrivateProj--', 'session-dsh-excluded-1', [
      { type: 'session', version: 4, id: 'session-dsh-excluded-1', cwd: 'D:\\Work\\PrivateProj' },
      {
        type: 'user/message',
        seq: 1,
        time: 1797785057000,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'DSH_EXCLUDED_SECRET_888888 定时任务' }] },
      },
    ]);

    let excluded = ['D:\\Work\\PrivateProj'];
    const mgr = new SessionIndexManager({
      dbPath,
      agyBrainDir: brainDir,
      agySummariesDb: summariesDbPath,
      dshSessionsDir: dshDir,
      includeDsh: true,
      getExcludedWorkspaces: () => excluded,
    });
    mgr.init();
    const st = await mgr.sync({ force: true });
    assert.equal(st.counts.activeSessions, 2, 'Only 2 non-excluded main sessions should be active');
    assert.equal(st.counts.agySessions, 1);
    assert.equal(st.counts.dshSessions, 1);
    assert.equal(st.counts.excludedSessions, 2, 'Both AGY and DSH excluded workspace sessions must be recorded excluded');
    console.log('3. Synthetic dual-source sync & subagent/mnemon/noise filtering OK');

    // 4. Verify trigram Chinese (>=3 chars), short Chinese (2 chars), mixed AND, and DSH search
    const rTrigram = await mgr.search({ query: '联动迁移', refreshAgy: false });
    assert.equal(rTrigram.strategy, 'trigram_fts5');
    assert.equal(rTrigram.items.length, 1);
    assert.equal(rTrigram.items[0].sessionId, 'agy-conv-main-1');
    assert.ok(rTrigram.items[0].link.includes('conversation://agy-conv-main-1'));

    const rShort = await mgr.search({ query: '紧凑', refreshAgy: false });
    assert.equal(rShort.strategy, 'like_short_fallback');
    assert.equal(rShort.items.length, 1, '2-char Chinese query must NOT miss');
    assert.equal(rShort.items[0].sessionId, 'agy-conv-main-1');

    const rDsh = await mgr.search({ query: '双通道发布 MITNC', source: 'dsh', refreshAgy: false });
    assert.equal(rDsh.items.length, 1);
    assert.equal(rDsh.items[0].sessionId, 'dsh:session-dsh-main-1');
    assert.equal(rDsh.items[0].title, 'SampleApp 双通道发布与编码回退规范');
    console.log('4. Chinese trigram + 2-char fallback + multi-term AND + DSH search OK');

    // 5. Verify noise & excluded workspace isolation (neither searchable nor readable)
    for (const forbidden of [
      'EXCLUDED_SECRET_TOKEN_999999',
      'DSH_EXCLUDED_SECRET_888888',
      'SUBAGENT_SECRET_MARKER_SHOULD_NOT_INDEX',
      'DSH_SUBAGENT_SHOULD_SKIP',
      'MNEMON_NOISE_SHOULD_SKIP',
      'INTERNAL_REASONING_SHOULD_SKIP',
      'TOOL_NOISE_SHOULD_SKIP',
      'SHOULD_SKIP_INJECTED',
    ]) {
      const res = await mgr.search({ query: forbidden, refreshAgy: false });
      assert.equal(res.items.length, 0, `Forbidden/noise content must not appear: ${forbidden}`);
    }
    assert.throws(() => mgr.read({ sessionId: 'agy-conv-excluded-1' }), /excluded workspace/i);
    assert.throws(() => mgr.read({ sessionId: 'dsh:session-dsh-excluded-1' }), /excluded workspace/i);

    // Dynamic exclusion check (newly added excluded workspace blocks immediately before reindex)
    excluded = ['D:\\Work\\PrivateProj', 'D:\\Work\\Code\\SampleApp'];
    const rDyn = await mgr.search({ query: '双通道发布', refreshAgy: false });
    assert.equal(rDyn.items.length, 0, 'Dynamic excludedWorkspaces must filter immediately at query time');
    assert.throws(() => mgr.read({ sessionId: 'dsh:session-dsh-main-1' }), /excluded workspace/i);
    excluded = ['D:\\Work\\PrivateProj'];
    console.log('5. Excluded & dynamic workspace isolation + noise exclusion OK');

    // 6. Verify session_read slice & citationBlock
    const rd = mgr.read({ sessionId: 'agy-conv-main-1', aroundTurn: 1, window: 1 });
    assert.equal(rd.turns.length, 2);
    assert.ok(rd.citationBlock.includes('conversation://agy-conv-main-1'));
    assert.equal(rd.source, 'agy');
    console.log('6. session_read windowing & citationBlock OK');

    // 7. Verify Stop-hook fast single-session upsert
    const mainTp = path.join(brainDir, 'agy-conv-main-1', '.system_generated', 'logs', 'transcript.jsonl');
    fs.appendFileSync(
      mainTp,
      JSON.stringify({
        step_index: 3,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-28T02:25:00Z',
        content: '<USER_REQUEST>\n增量追尾测试词_DELTA_XYZ\n</USER_REQUEST>',
      }) + '\n',
      'utf8',
    );
    const updated = mgr.indexAgyConversation('agy-conv-main-1', mainTp);
    assert.equal(updated, true);
    const rDelta = await mgr.search({ query: 'DELTA_XYZ', refreshAgy: false });
    assert.equal(rDelta.items.length, 1);
    console.log('7. Stop-hook incremental single-session upsert OK');

    // Helper to append rows into synthetic conversation_summaries.db
    const addSummaryRow = (cid, title, wsUri, updatedAt, parentId = '', depth = 0) => {
      const db = new DatabaseSync(summariesDbPath);
      try {
        db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)').run(
          cid,
          title,
          JSON.stringify(wsUri ? [wsUri] : []),
          updatedAt,
          parentId,
          depth,
        );
      } finally {
        db.close();
      }
    };

    // 8. P1-1: highlightEscaped safety (no tag corruption, no torn HTML entities, XSS escaped)
    assert.equal(
      highlightEscaped('define class for session', ['session', 'class']),
      'define <mark class="sess-hl">class</mark> for <mark class="sess-hl">session</mark>',
      'highlightEscaped must not corrupt injected <mark class=...> tags',
    );
    assert.equal(
      highlightEscaped('a & b < c > "d"', ['amp', 'lt', 'gt', 'quot']),
      'a &amp; b &lt; c &gt; &quot;d&quot;',
      'highlightEscaped must not tear HTML entities',
    );
    const xssHighlighted = highlightEscaped('<script>alert(1)</script>', ['script']);
    assert.ok(!xssHighlighted.includes('<script>'), 'Raw <script> tag must never appear');
    assert.ok(!xssHighlighted.includes('</script>'), 'Raw </script> tag must never appear');
    assert.equal(
      xssHighlighted,
      '&lt;<mark class="sess-hl">script</mark>&gt;alert(1)&lt;/<mark class="sess-hl">script</mark>&gt;',
      'Escaped script tokens must be cleanly wrapped in <mark class="sess-hl">',
    );
    console.log('8. P1-1 highlightEscaped XSS/entity/attribute safety OK');

    // 9. P0-1: applyExcludedWorkspaces purges newly excluded sessions & turns in DB
    addSummaryRow(
      'agy-conv-secret-purge',
      'Secret Project Notes',
      'file:///d%3A/TempWork/SecretProj',
      '2026-12-28T03:05:00Z',
    );
    writeTranscript('agy-conv-secret-purge', [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-28T03:05:00Z',
        content: '<USER_REQUEST>\n保密关键词 TEMPWORK_PURGE_TOKEN_777 校验\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-28T03:05:10Z',
        content: '收到，TEMPWORK_PURGE_TOKEN_777 已记录。',
      },
    ]);
    await mgr.sync({ force: true, sources: ['agy'] });
    const rBeforePurge = await mgr.search({ query: 'TEMPWORK_PURGE_TOKEN_777', refreshAgy: false });
    assert.equal(rBeforePurge.items.length, 1, 'Session must be searchable before exclusion purge');

    const purgeRes = mgr.applyExcludedWorkspaces(['D:\\TempWork\\SecretProj']);
    assert.ok(purgeRes.purgedSessions >= 1, `Expected purgedSessions >= 1, got ${purgeRes.purgedSessions}`);
    assert.ok(purgeRes.purgedTurns >= 1, `Expected purgedTurns >= 1, got ${purgeRes.purgedTurns}`);
    const rAfterPurge = await mgr.search({ query: 'TEMPWORK_PURGE_TOKEN_777', refreshAgy: false });
    assert.equal(rAfterPurge.items.length, 0, 'Purged session must return 0 search hits');
    assert.throws(
      () => mgr.read({ sessionId: 'agy-conv-secret-purge' }),
      /Access denied/i,
      'Purged session must throw Access denied on read',
    );
    const purgedTurnRow = mgr.db
      .prepare('SELECT COUNT(*) AS cnt FROM turns WHERE session_id = ?')
      .get('agy-conv-secret-purge');
    assert.equal(purgedTurnRow.cnt, 0, 'Purged session must have 0 turns remaining in DB');
    console.log('9. P0-1 applyExcludedWorkspaces DB purge OK');

    // 10. P0-2: Sparse AGY step_index contiguous pagination via offset/limitTurns
    const sparseSteps = [0, 1, 2, 30, 31, 71, 72, 177, 285, 286, 350, 420];
    addSummaryRow(
      'agy-conv-sparse-1',
      'Sparse Step Index Pagination',
      'file:///d%3A/Work',
      '2026-12-28T03:10:00Z',
    );
    writeTranscript(
      'agy-conv-sparse-1',
      sparseSteps.map((step, idx) => ({
        step_index: step,
        source: idx % 2 === 0 ? 'USER_EXPLICIT' : 'MODEL',
        type: idx % 2 === 0 ? 'USER_INPUT' : 'PLANNER_RESPONSE',
        created_at: `2026-12-28T03:10:${String(idx).padStart(2, '0')}Z`,
        content: idx % 2 === 0 ? `<USER_REQUEST>\nSparse user turn #${step}\n</USER_REQUEST>` : `Sparse assistant reply #${step}`,
      })),
    );
    const sparseTp = path.join(brainDir, 'agy-conv-sparse-1', '.system_generated', 'logs', 'transcript.jsonl');
    assert.equal(mgr.indexAgyConversation('agy-conv-sparse-1', sparseTp), true);

    const rAround = mgr.read({ sessionId: 'agy-conv-sparse-1', aroundTurn: 285, window: 2 });
    assert.equal(rAround.sliceStart, 6, 'aroundTurn=285 window=2 should start at dense index 6');
    assert.equal(rAround.sliceEnd, 11, 'aroundTurn=285 window=2 should end at dense index 11');
    assert.equal(rAround.hasBefore, true);
    assert.equal(rAround.hasAfter, true);

    let backCur = rAround;
    let backSteps = 0;
    while (backCur.hasBefore) {
      backSteps += 1;
      assert.ok(backSteps <= 20, 'Backward pagination must not deadlock');
      const prevStart = backCur.sliceStart;
      const nextOffset = Math.max(0, backCur.sliceStart - 5);
      backCur = mgr.read({ sessionId: 'agy-conv-sparse-1', offset: nextOffset, limitTurns: 5 });
      assert.ok(
        backCur.sliceStart < prevStart,
        `Backward sliceStart must strictly decrease (${backCur.sliceStart} < ${prevStart})`,
      );
    }
    assert.equal(backCur.sliceStart, 0, 'Backward pagination must reach sliceStart === 0');

    const visitedSparse = [];
    let fwdOffset = 0;
    let fwdSteps = 0;
    while (true) {
      fwdSteps += 1;
      assert.ok(fwdSteps <= 20, 'Forward pagination must not infinite-loop');
      const rFwd = mgr.read({ sessionId: 'agy-conv-sparse-1', offset: fwdOffset, limitTurns: 4 });
      assert.equal(rFwd.sliceStart, fwdOffset, 'Forward sliceStart must equal requested offset');
      assert.ok(rFwd.sliceEnd > rFwd.sliceStart, 'Forward pagination must advance sliceEnd');
      for (const t of rFwd.turns) visitedSparse.push(t.turnIndex);
      if (!rFwd.hasAfter) break;
      fwdOffset = rFwd.sliceEnd;
    }
    assert.deepEqual(
      visitedSparse,
      sparseSteps,
      'Forward pagination must visit every sparse turn contiguously with zero skips',
    );
    console.log('10. P0-2 Sparse AGY step_index contiguous offset/limitTurns pagination OK');

    // 11. P1-2: DSH sibling bucket NOT false-excluded + true nested subdir excluded via header peek
    assert.equal(
      isDshBucketExcluded('--D-Work-PrivateProj--', ['D:\\Work\\PrivateProj']),
      true,
      'Exact excluded DSH bucket must return true',
    );
    assert.equal(
      isDshBucketExcluded('--D-Work-PrivateProj-Tools--', ['D:\\Work\\PrivateProj']),
      false,
      'Sibling DSH bucket sharing hyphen prefix must NOT be false-excluded',
    );

    writeDsh('--D-Work-PrivateProj-Tools--', 'session-dsh-sibling-tools', [
      {
        type: 'session',
        version: 4,
        id: 'session-dsh-sibling-tools',
        createdAt: 1797786000000,
        cwd: 'D:\\Work\\PrivateProj-Tools',
        delegationDepth: 0,
      },
      {
        type: 'user/message',
        seq: 1,
        time: 1797786001000,
        data: {
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Sibling workspace tool check SiblingToolsToken99' }],
        },
      },
    ]);
    writeDsh('--D-Work-PrivateProj-submod--', 'session-dsh-nested-submod', [
      {
        type: 'session',
        version: 4,
        id: 'session-dsh-nested-submod',
        createdAt: 1797786002000,
        cwd: 'D:\\Work\\PrivateProj\\submod',
        delegationDepth: 0,
      },
      {
        type: 'user/message',
        seq: 1,
        time: 1797786003000,
        data: {
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Nested secret subdir check NestedSecretToken88' }],
        },
      },
    ]);

    excluded = ['D:\\Work\\PrivateProj'];
    await mgr.sync({ force: true, sources: ['dsh'] });
    const rSibling = await mgr.search({ query: 'SiblingToolsToken99', source: 'dsh', refreshAgy: false });
    assert.equal(rSibling.items.length, 1, 'Sibling DSH workspace must be indexed and searchable');
    assert.equal(rSibling.items[0].sessionId, 'dsh:session-dsh-sibling-tools');

    const rNested = await mgr.search({ query: 'NestedSecretToken88', source: 'dsh', refreshAgy: false });
    assert.equal(rNested.items.length, 0, 'True nested subdir under excluded workspace must be excluded');
    const nestedTurns = mgr.db
      .prepare('SELECT COUNT(*) AS cnt FROM turns WHERE session_id = ?')
      .get('dsh:session-dsh-nested-submod');
    assert.equal(nestedTurns.cnt, 0, 'Excluded nested DSH session must have 0 turns in DB');
    console.log('11. P1-2 DSH sibling bucket preservation & nested subdir header-peek exclusion OK');

    // 12. P1-3: Single-session hit flooding must NOT starve other matching sessions
    addSummaryRow(
      'agy-conv-flood-big',
      'Huge Multi-Turn Session',
      'file:///d%3A/Work',
      '2026-12-28T03:50:00Z',
    );
    writeTranscript(
      'agy-conv-flood-big',
      Array.from({ length: 45 }, (_, i) => ({
        step_index: i,
        source: i % 2 === 0 ? 'USER_EXPLICIT' : 'MODEL',
        type: i % 2 === 0 ? 'USER_INPUT' : 'PLANNER_RESPONSE',
        created_at: `2026-12-28T03:50:${String(i).padStart(2, '0')}Z`,
        content: `Turn ${i}: FloodTermXYZ 与 洪流 反复出现以测试单会话刷屏保护`,
      })),
    );
    for (let s = 1; s <= 4; s += 1) {
      const cid = `agy-conv-flood-s${s}`;
      addSummaryRow(
        cid,
        `Small Matching Session ${s}`,
        'file:///d%3A/Work',
        `2026-12-28T03:4${s}:00Z`,
      );
      writeTranscript(cid, [
        {
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          created_at: `2026-12-28T03:4${s}:00Z`,
          content: `<USER_REQUEST>\nSmall session ${s} mentions FloodTermXYZ and 洪流 once.\n</USER_REQUEST>`,
        },
      ]);
    }
    await mgr.sync({ force: true, sources: ['agy'] });

    const rFloodFts = await mgr.search({ query: 'FloodTermXYZ', limit: 5, refreshAgy: false });
    assert.equal(rFloodFts.items.length, 5, 'FTS5 search must return all 5 distinct sessions without starvation');
    assert.equal(new Set(rFloodFts.items.map((it) => it.sessionId)).size, 5);

    const rFloodShort = await mgr.search({ query: '洪流', limit: 5, refreshAgy: false });
    assert.equal(rFloodShort.items.length, 5, '2-char LIKE search must return all 5 distinct sessions without starvation');
    assert.equal(new Set(rFloodShort.items.map((it) => it.sessionId)).size, 5);
    console.log('12. P1-3 Anti-flooding per-session deduplication (FTS5 + short LIKE) OK');

    // 13. P2-1: Missing/unreadable source dir must NOT prune existing DB sessions
    const agyBeforeMissing = mgr.getStatus().counts.agySessions;
    assert.ok(agyBeforeMissing >= 6, `Expected >=6 active AGY sessions before missing-dir sync, got ${agyBeforeMissing}`);
    const origBrainDir = mgr.agyBrainDir;
    try {
      mgr.agyBrainDir = path.join(tmpRoot, 'non-existent-brain-dir');
      await mgr.sync({ force: true, sources: ['agy'] });
      assert.equal(
        mgr.getStatus().counts.agySessions,
        agyBeforeMissing,
        'Missing AGY source dir must NOT prune previously indexed sessions',
      );
      assert.equal(mgr.read({ sessionId: 'agy-conv-main-1' }).sessionId, 'agy-conv-main-1');
    } finally {
      mgr.agyBrainDir = origBrainDir;
    }
    console.log('13. P2-1 Missing source dir prune-safety guard OK');

    // 14. P2-2: Single-row AGY summary lookup in indexAgyConversation
    addSummaryRow(
      'agy-conv-summary-decoy',
      'Decoy Summary Row',
      'file:///d%3A/Work/Code/decoy-proj',
      '2026-12-28T03:55:00Z',
    );
    addSummaryRow(
      'agy-conv-summary-lookup',
      '单行摘要查询回归测试',
      'file:///d%3A/Work/Code/lookup-proj',
      '2026-12-28T03:56:00Z',
    );
    writeTranscript('agy-conv-summary-lookup', [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-28T03:56:00Z',
        content: '<USER_REQUEST>\nSingleRowSummaryLookupToken42 单行查询元数据核验\n</USER_REQUEST>',
      },
    ]);
    const lookupTp = path.join(brainDir, 'agy-conv-summary-lookup', '.system_generated', 'logs', 'transcript.jsonl');
    assert.equal(mgr.indexAgyConversation('agy-conv-summary-lookup', lookupTp), true);

    const rdLookup = mgr.read({ sessionId: 'agy-conv-summary-lookup' });
    assert.equal(rdLookup.title, '单行摘要查询回归测试');
    assert.equal(rdLookup.workspacePath, 'd:/work/code/lookup-proj');
    assert.equal(rdLookup.workspaceName, 'lookup-proj');
    const rLookup = await mgr.search({ query: 'SingleRowSummaryLookupToken42', refreshAgy: false });
    assert.equal(rLookup.items.length, 1);
    assert.equal(rLookup.items[0].title, '单行摘要查询回归测试');
    console.log('14. P2-2 Single-row AGY summary metadata lookup OK');

    mgr.close();
    console.log('\nALL SESSION INDEX VERIFICATION CHECKS PASSED!');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
