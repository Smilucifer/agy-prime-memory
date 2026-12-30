function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtSize(bytes) {
  const n = Number(bytes || 0);
  if (n <= 0) return '0 KB';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / 1024).toFixed(1)} KB`;
}

export function highlightEscaped(rawText, terms) {
  const raw = String(rawText ?? '');
  if (!raw || !Array.isArray(terms) || terms.length === 0) return esc(raw);
  const cleanTerms = [...new Set(terms.map((t) => String(t ?? '').trim()).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  );
  if (cleanTerms.length === 0) return esc(raw);
  const escapedTerms = cleanTerms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  let re;
  try {
    re = new RegExp(`(${escapedTerms.join('|')})`, 'gi');
  } catch {
    return esc(raw);
  }
  const parts = raw.split(re);
  return parts
    .map((part, idx) => (idx % 2 === 1 ? `<mark class="sess-hl">${esc(part)}</mark>` : esc(part)))
    .join('');
}

function sourceTag(source) {
  const label = source === 'agy' ? 'AGY' : source === 'dsh' ? 'DSH'
    : source === 'jarvis2' ? 'Jarvis 2' : source === 'jarvis' ? 'Jarvis' : source || '外部';
  const style = source === 'agy' || source === 'dsh' ? source : 'external';
  return `<span class="sess-src-tag ${style}">${esc(label)}</span>`;
}

export function renderSessionsTab(sess) {
  const st = sess.status;
  const counts = st?.counts || {
    activeSessions: 0,
    agySessions: 0,
    dshSessions: 0,
    excludedSessions: 0,
    totalTurns: 0,
  };
  const workspaces = Array.isArray(st?.workspaces) ? st.workspaces : [];
  const items = Array.isArray(sess.items) ? sess.items : [];
  const terms = Array.isArray(sess.terms) ? sess.terms : [];
  const reader = sess.reader;
  const readerTurns = Array.isArray(reader?.turns) ? reader.turns : [];
  const readerHasBefore =
    typeof reader?.hasBefore === 'boolean'
      ? reader.hasBefore
      : Number.isFinite(reader?.sliceStart) && reader.sliceStart > 0;
  const readerHasAfter =
    typeof reader?.hasAfter === 'boolean'
      ? reader.hasAfter
      : Number.isFinite(reader?.sliceEnd) &&
        Number.isFinite(reader?.totalTurns) &&
        reader.sliceEnd < reader.totalTurns;
  const readerRangeText =
    readerTurns.length === 0
      ? '当前显示 0 条'
      : Number.isFinite(reader?.sliceStart) && Number.isFinite(reader?.sliceEnd)
        ? `第 ${reader.sliceStart + 1}–${reader.sliceEnd} / ${reader.totalTurns ?? reader.sliceEnd} 条（#${readerTurns[0].turnIndex} – #${readerTurns[readerTurns.length - 1].turnIndex}）`
        : `当前显示 ${readerTurns.length} 条（#${readerTurns[0].turnIndex} – #${readerTurns[readerTurns.length - 1].turnIndex}）`;

  const strategyLabel =
    sess.strategy === 'trigram_fts5'
      ? 'FTS5 Trigram'
      : sess.strategy === 'trigram_fts5+like_short'
        ? 'Trigram + 短词回退'
        : sess.strategy === 'like_short_fallback'
          ? '短词全扫'
          : '最近会话';

  return `
    <section class="sess-wrap">
      <div class="sess-header card">
        <div class="sess-stats">
          <div class="sess-stat-title">跨会话原文检索 · L0 独立索引</div>
          <div class="sess-stat-meta">
            <span>已索引 <strong>${counts.activeSessions}</strong> 会话</span>
            <span>AGY ${counts.agySessions}</span>
            <span>DSH ${counts.dshSessions}</span>
            ${counts.externalSessions ? `<span>外部 ${esc(counts.externalSessions)}</span>` : ''}
            <span>人机正文 ${counts.totalTurns.toLocaleString()} 条</span>
            <span>隔离跳过 ${counts.excludedSessions}</span>
            <span>索引体积 ${fmtSize(st?.dbSizeBytes)}</span>
          </div>
        </div>
        <div class="sess-head-actions">
          <button class="btn" data-action="sess-sync" ${sess.syncing ? 'disabled' : ''}>
            ${sess.syncing ? '同步中…' : '增量同步'}
          </button>
          <button class="btn btn-ghost" data-action="sess-rebuild" ${sess.syncing ? 'disabled' : ''}>
            重建索引
          </button>
        </div>
      </div>

      <div class="sess-toolbar card">
        <div class="sess-search-row">
          <input
            id="session-search-input"
            class="input sess-search-input"
            type="text"
            value="${esc(sess.query)}"
            placeholder="搜历史提问或 AI 回复原话（中文任意子串 / 空格多词 AND / 英文报错，回车搜索）"
          />
          <button class="btn btn-primary" data-action="sess-search-run" ${sess.loading ? 'disabled' : ''}>
            ${sess.loading ? '检索中…' : '检索'}
          </button>
        </div>
        <div class="sess-filter-row">
          <div class="pill-group" role="group" aria-label="来源筛选">
            ${[
              ['all', '全部来源'],
              ['agy', 'AGY'],
              ['dsh', 'DSH 历史'],
              ['jarvis', 'Jarvis'],
            ]
              .map(
                ([val, label]) =>
                  `<button class="pill-btn ${sess.source === val ? 'active' : ''}" data-action="sess-source" data-val="${val}">${label}</button>`,
              )
              .join('')}
          </div>
          <select id="session-role-select" class="select sess-select" aria-label="角色筛选">
            <option value="all" ${sess.role === 'all' ? 'selected' : ''}>全部角色</option>
            <option value="user" ${sess.role === 'user' ? 'selected' : ''}>仅提问 (User)</option>
            <option value="assistant" ${sess.role === 'assistant' ? 'selected' : ''}>仅回复 (Assistant)</option>
          </select>
          <select id="session-ws-select" class="select sess-select" aria-label="工作区筛选">
            <option value="">全部工作区</option>
            ${workspaces
              .map(
                (w) =>
                  `<option value="${esc(w.path)}" ${sess.workspace === w.path ? 'selected' : ''}>${esc(w.name)} (${w.count})</option>`,
              )
              .join('')}
          </select>
          <span class="sess-strategy-badge">${esc(strategyLabel)} · ${items.length} 条结果</span>
        </div>
      </div>

      <div class="sess-split">
        <div class="sess-list card">
          ${
            sess.loading
              ? '<div class="empty">正在检索历史会话…</div>'
              : items.length === 0
                ? `<div class="empty">${
                    sess.query
                      ? '未找到匹配会话。可尝试缩短关键词、切换来源或点击「增量同步」。'
                      : '索引初始化中或暂无会话，点击右上角「增量同步」立即扫描。'
                  }</div>`
                : items
                    .map((item) => {
                      const active = sess.selectedId === item.sessionId;
                      const firstTurn = item.matches?.[0]?.turnIndex ?? 0;
                      return `
                        <div class="sess-item ${active ? 'active' : ''}" data-action="sess-open" data-id="${esc(item.sessionId)}" data-turn="${firstTurn}">
                          <div class="sess-item-head">
                            ${sourceTag(item.source)}
                            <span class="sess-ws-tag">${esc(item.workspaceName || 'Global')}</span>
                            <span class="sess-time">${esc(fmtTime(item.updatedAt))}</span>
                          </div>
                          <div class="sess-item-title">${highlightEscaped(item.title, terms)}</div>
                          <div class="sess-item-matches">
                            ${(item.matches || [])
                              .map(
                                (m) => `
                                  <div class="sess-snippet" data-action="sess-open" data-id="${esc(item.sessionId)}" data-turn="${m.turnIndex}">
                                    <span class="sess-role-dot ${m.role === 'user' ? 'user' : 'assistant'}">${m.role === 'user' ? '我' : 'AI'} #${m.turnIndex}</span>
                                    <span>${highlightEscaped(m.snippet, terms)}</span>
                                  </div>
                                `,
                              )
                              .join('')}
                          </div>
                        </div>
                      `;
                    })
                    .join('')
          }
        </div>

        <div class="sess-reader card">
          ${
            sess.reading
              ? '<div class="empty">正在加载会话片段…</div>'
              : !reader
                ? '<div class="empty">点击左侧任意命中会话或片段，在此预览上下文并一键复制引用。</div>'
                : `
                  <div class="sess-reader-head">
                    <div>
                      <div class="sess-reader-title">
                        ${sourceTag(reader.source)}
                        <span>${esc(reader.title)}</span>
                      </div>
                      <div class="sess-reader-sub">
                        工作区：<code>${esc(reader.workspacePath || reader.workspaceName)}</code> · 共 ${reader.totalTurns} 条正文 · 引用：<code>${esc(reader.link)}</code>
                      </div>
                    </div>
                    <div class="sess-reader-actions">
                      <button class="btn btn-primary" data-action="sess-copy-cite">复制引用块</button>
                      ${
                        reader.source === 'agy'
                          ? `<button class="btn btn-ghost" data-action="sess-copy-link">复制会话链接</button>`
                          : ''
                      }
                    </div>
                  </div>
                  <div class="sess-reader-nav">
                    <button class="btn btn-ghost" data-action="sess-page-prev" ${!readerHasBefore ? 'disabled' : ''}>↑ 更早轮次</button>
                    <span class="sess-reader-range">
                      ${readerRangeText}
                    </span>
                    <button class="btn btn-ghost" data-action="sess-page-next" ${!readerHasAfter ? 'disabled' : ''}>↓ 更晚轮次</button>
                  </div>
                  <div class="sess-turns">
                    ${(reader.turns || [])
                      .map(
                        (t) => `
                          <article class="sess-turn ${t.role === 'user' ? 'user' : 'assistant'} ${sess.selectedTurn === t.turnIndex ? 'focused' : ''}">
                            <div class="sess-turn-meta">
                              <span class="sess-role-dot ${t.role === 'user' ? 'user' : 'assistant'}">${t.role === 'user' ? 'User' : 'Assistant'} #${t.turnIndex}</span>
                              <span>${esc(fmtTime(t.timestamp))}</span>
                            </div>
                            <div class="sess-turn-body">${highlightEscaped(t.content, terms)}</div>
                          </article>
                        `,
                      )
                      .join('')}
                  </div>
                `
          }
        </div>
      </div>
    </section>
  `;
}
