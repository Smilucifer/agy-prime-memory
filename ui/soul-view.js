// Soul Persona Workbench Tab renderer (Stage, Character Cards, Community Market)

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sourceLabel(src) {
  if (src === 'excluded') return '已排除工作区';
  if (src === 'conversation') return '单对话覆盖';
  if (src === 'workspace') return '工作区覆盖';
  if (src === 'global') return '全局默认';
  return '无卡原版';
}

function normalizeWsKey(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let s = raw.trim();
  if (!s) return '';
  if (/^file:\/\//i.test(s)) {
    try {
      s = decodeURIComponent(s.replace(/^file:\/\/\/?/i, ''));
    } catch {
      s = s.replace(/^file:\/\/\/?/i, '');
    }
    if (/^\/[a-z]:/i.test(s)) s = s.slice(1);
  }
  s = s.replace(/\\/g, '/');
  if (s.startsWith('//')) {
    s = '//' + s.slice(2).replace(/\/+/g, '/');
  } else {
    s = s.replace(/\/+/g, '/');
  }
  if (s.length > 1 && !/^[a-z]:\/$/i.test(s)) {
    s = s.replace(/\/+$/, '');
  }
  if (/^[a-z]:(?:\/|$)/i.test(s) || s.startsWith('//')) {
    s = s.toLowerCase();
  }
  return s;
}

function lookupWsBinding(workspacesMap, rawWs) {
  if (!rawWs || !workspacesMap) return null;
  const wsKey = normalizeWsKey(rawWs);
  if (!wsKey) return null;
  if (Object.prototype.hasOwnProperty.call(workspacesMap, wsKey)) {
    return workspacesMap[wsKey];
  }
  const stripped = wsKey.replace(/\/+$/, '');
  if (stripped && Object.prototype.hasOwnProperty.call(workspacesMap, stripped)) {
    return workspacesMap[stripped];
  }
  for (const k of Object.keys(workspacesMap)) {
    if (normalizeWsKey(k) === wsKey) return workspacesMap[k];
  }
  return null;
}

function tokenBadgeClass(level) {
  if (level === 'orange') return 'danger';
  if (level === 'yellow') return 'warn';
  return 'ok';
}

function cardOptionsHtml(cards, selectedVal, { includeInherit = false } = {}) {
  const opts = [];
  if (includeInherit) {
    opts.push(`<option value="__inherit__" ${selectedVal === '__inherit__' ? 'selected' : ''}>↳ 继承上级</option>`);
  }
  opts.push(`<option value="__none__" ${selectedVal === null || selectedVal === '__none__' ? 'selected' : ''}>○ 无卡原版（默认助手）</option>`);
  for (const c of cards) {
    opts.push(`<option value="${esc(c.id)}" ${selectedVal === c.id ? 'selected' : ''}>${esc(c.name)} (${esc(c.id)})</option>`);
  }
  return opts.join('');
}

function renderStageSubtab(soul) {
  const data = soul.data;
  const cards = data.cards || [];
  const bindings = data.bindings || {};
  const savedCfg = data.config || {};
  const cfg = soul.cfgDraft || savedCfg;
  const preview = soul.preview || data.preview || {};

  const globalId = bindings.global?.characterId ?? null;
  const wsEntries = Object.entries(bindings.workspaces || {});
  const recentWs = bindings.recentWorkspaces || [];
  const recentConvs = bindings.recentConversations || [];

  const selWs = soul.stageWorkspace || '';
  const selWsBinding = lookupWsBinding(bindings.workspaces, selWs);
  const selWsVal =
    selWsBinding && Object.prototype.hasOwnProperty.call(selWsBinding, 'characterId')
      ? selWsBinding.characterId
      : '__inherit__';

  const selConv = soul.stageConversation || '';
  const selConvBinding = selConv ? bindings.conversations?.[selConv] : null;
  const selConvVal =
    selConvBinding && Object.prototype.hasOwnProperty.call(selConvBinding, 'characterId')
      ? selConvBinding.characterId
      : '__inherit__';
  const selConvPaused = Boolean(selConvBinding?.paused);

  return `
    <div class="soul-stage-grid">
      <div class="card">
        <div class="section-head">
          <div>
            <h3 class="section-title">三层人设装配</h3>
            <p class="section-desc">优先级：单对话 &gt; 工作区 &gt; 全局默认；已排除工作区自动跳过</p>
          </div>
          <span class="pill ${savedCfg.enabled !== false ? 'ok' : 'warn'}">${savedCfg.enabled !== false ? '人设引擎开' : '人设引擎关'}</span>
        </div>

        <div class="soul-bind-block">
          <label class="field-label">1. 全局默认角色</label>
          <div class="row-gap">
            <select id="soul-global-select" class="input" style="flex:1">
              ${cardOptionsHtml(cards, globalId, { includeInherit: false })}
            </select>
            <button class="btn primary sm" data-action="soul-bind-global">应用</button>
          </div>
        </div>

        <div class="soul-bind-block">
          <label class="field-label">2. 工作区覆盖（按项目隔离）</label>
          <div class="row-gap" style="margin-bottom:6px;">
            <input id="soul-ws-input" class="input" style="flex:1" list="soul-ws-list" placeholder="选择或输入工作区路径（如 /path/to/workspace）" value="${esc(selWs)}" />
            <datalist id="soul-ws-list">
              ${recentWs.map((w) => `<option value="${esc(w.display || w.path)}"></option>`).join('')}
            </datalist>
          </div>
          <div class="row-gap">
            <select id="soul-ws-card-select" class="input" style="flex:1">
              ${cardOptionsHtml(cards, selWsVal, { includeInherit: true })}
            </select>
            <button class="btn sm" data-action="soul-bind-ws">保存覆盖</button>
          </div>
          ${
            wsEntries.length > 0
              ? `<div class="soul-chip-list">
                  ${wsEntries
                    .map(([k, v]) => {
                      const cName = v.characterId
                        ? cards.find((c) => c.id === v.characterId)?.name || v.characterId
                        : '无卡原版';
                      return `<span class="soul-chip">
                        <span class="mono" title="${esc(v.display || k)}">${esc((v.display || k).split(/[\\/]/).pop() || k)}</span>
                        <span>→ ${esc(cName)}</span>
                        <button class="soul-chip-x" data-action="soul-clear-ws" data-ws="${esc(k)}" title="恢复继承">×</button>
                      </span>`;
                    })
                    .join('')}
                </div>`
              : '<div class="kpi-meta" style="margin-top:6px;">暂无工作区覆盖（全部继承全局默认）</div>'
          }
        </div>

        <div class="soul-bind-block">
          <label class="field-label">3. 单对话控制（覆盖 / OOC 暂停 / 手动重锚）</label>
          <div class="row-gap" style="margin-bottom:6px;">
            <select id="soul-conv-select" class="input" style="flex:1">
              <option value="">— 选择最近对话 —</option>
              ${recentConvs
                .map((c) => {
                  const b = bindings.conversations?.[c.id];
                  const marks = [];
                  if (b && Object.prototype.hasOwnProperty.call(b, 'characterId')) {
                    if (b.characterId === null) marks.push('[原版]');
                    else if (typeof b.characterId === 'string' && b.characterId) marks.push(`[${b.characterId}]`);
                  }
                  if (b?.paused) marks.push('[已暂停]');
                  const mark = marks.length ? ` ${marks.join(' ')}` : '';
                  return `<option value="${esc(c.id)}" ${selConv === c.id ? 'selected' : ''}>${esc(c.id.slice(0, 12))}…${esc(mark)}</option>`;
                })
                .join('')}
            </select>
            <button class="btn sm" data-action="soul-refresh-preview">预览</button>
          </div>
          <div class="row-gap">
            <select id="soul-conv-card-select" class="input" style="flex:1" ${!selConv ? 'disabled' : ''}>
              ${cardOptionsHtml(cards, selConvVal, { includeInherit: true })}
            </select>
            <button class="btn sm" data-action="soul-bind-conv" ${!selConv ? 'disabled' : ''}>应用</button>
            <button class="btn sm ${selConvPaused ? 'primary' : ''}" data-action="soul-toggle-pause" data-paused="${selConvPaused ? '0' : '1'}" ${!selConv ? 'disabled' : ''}>
              ${selConvPaused ? '恢复人设' : '暂停 (OOC)'}
            </button>
            <button class="btn sm" data-action="soul-reanchor" ${!selConv ? 'disabled' : ''} title="下一条消息静默重新注入完整人设">重锚</button>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="section-head">
          <div>
            <h3 class="section-title">提示词预览与引擎策略</h3>
            <p class="section-desc">内置 Artifact Purity Shield：代码/注释/文档/提交说明保持专业，口吻仅用于对话与创作</p>
          </div>
          <span class="pill ${tokenBadgeClass(preview.tokenLevel)}">~${esc(preview.estimatedTokens || 0)} tok</span>
        </div>

        <div class="soul-status-row">
          ${preview.excluded ? '<span class="pill warn">已排除工作区</span>' : ''}
          <span class="pill info">生效来源：${sourceLabel(preview.source)}</span>
          <span class="pill ${preview.active ? 'ok' : ''}">${preview.excluded ? '已跳过注入' : preview.paused ? '已暂停 (OOC)' : preview.active ? `角色：${esc(preview.characterName)}` : '无卡原版'}</span>
          <span class="pill">技术产物护盾：开</span>
        </div>

        ${
          preview.excluded
            ? '<div class="empty" style="padding:14px;">当前工作区位于 <code>excludedWorkspaces</code> 排除列表中，系统会自动跳过记忆与灵魂人设（Soul）的全部钩子注入。</div>'
            : preview.prompt
              ? `<details id="soul-preview-details" class="soul-preview-box" ${soul.previewOpen ? 'open' : ''}>
                   <summary>查看编译后的完整 &lt;agy_soul&gt; 注入文本（${esc(preview.charCount || 0)} 字符）</summary>
                   <pre class="soul-preview-pre">${esc(preview.prompt)}</pre>
                 </details>`
              : '<div class="empty" style="padding:14px;">当前装配为无卡原版，不会向模型注入角色人设。可前往「角色卡库」或「社区集市」添加角色。</div>'
        }

        <div class="soul-cfg-divider"></div>
        <h4 class="soul-subhead">防漂移与注入设置</h4>
        <div class="soul-cfg-grid">
          <label class="toggle-row">
            <input type="checkbox" id="soul-cfg-enabled" ${cfg.enabled !== false ? 'checked' : ''} />
            <span>启用 AI 角色人设注入</span>
          </label>
          <label class="toggle-row">
            <input type="checkbox" id="soul-cfg-compact" ${cfg.reinjectOnCompact !== false ? 'checked' : ''} />
            <span>/compact 压缩后自动重注入</span>
          </label>
          <label class="toggle-row">
            <input type="checkbox" id="soul-cfg-temporal" ${cfg.temporalAwareness !== false ? 'checked' : ''} />
            <span>时间与久别重逢感知</span>
          </label>
          <label class="toggle-row">
            <input type="checkbox" id="soul-cfg-subagents" ${cfg.applyToSubagents === true ? 'checked' : ''} />
            <span>允许继承到子代理（默认关）</span>
          </label>
          <label class="toggle-row">
            <input type="checkbox" id="soul-cfg-badge" ${cfg.chatBadgeStyle === 'inline_badge' ? 'checked' : ''} />
            <span>聊天区显示行内轻徽章（需 Antigravity 2.41.1+）</span>
          </label>
          <div class="soul-inline-field">
            <label for="soul-cfg-username">{{user}} 称呼</label>
            <input id="soul-cfg-username" class="input sm-input" value="${esc(cfg.userName || '')}" placeholder="默认：用户" />
          </div>
          <div class="soul-inline-field">
            <label for="soul-cfg-anchor">防漂移锚点间隔（轮，0=关）</label>
            <input id="soul-cfg-anchor" type="number" min="0" max="100" class="input sm-input" value="${esc(cfg.periodicAnchorTurns ?? 12)}" />
          </div>
          <div class="soul-inline-field">
            <label for="soul-cfg-reunion">久别阈值（分钟）</label>
            <input id="soul-cfg-reunion" type="number" min="15" max="10080" class="input sm-input" value="${esc(cfg.reunionGapMinutes ?? 240)}" />
          </div>
        </div>
        <div class="row-gap" style="margin-top:12px; justify-content:flex-end;">
          <button class="btn primary sm" data-action="soul-save-cfg">保存引擎设置</button>
        </div>
      </div>
    </div>
  `;
}

function renderCardsSubtab(soul) {
  const cards = soul.data?.cards || [];
  const globalId = soul.data?.bindings?.global?.characterId || null;
  const q = (soul.cardFilter || '').trim().toLowerCase();
  const filtered = q
    ? cards.filter(
        (c) =>
          c.name.toLowerCase().includes(q) ||
          c.id.toLowerCase().includes(q) ||
          (c.tagline || '').toLowerCase().includes(q) ||
          (c.tags || []).some((t) => t.toLowerCase().includes(q)),
      )
    : cards;

  const ed = soul.editor;

  return `
    <div class="soul-cards-layout">
      <div class="card soul-cards-list-panel">
        <div class="row-gap" style="margin-bottom:10px;">
          <input id="soul-card-filter" class="input" style="flex:1" placeholder="筛选角色卡..." value="${esc(soul.cardFilter || '')}" />
          <button class="btn primary sm" data-action="soul-new-card">+ 新建</button>
        </div>
        ${
          filtered.length === 0
            ? `<div class="empty" style="padding:20px 8px;">暂无角色卡，点击「+ 新建」或前往「社区集市」一键领养。</div>`
            : `<div class="soul-card-list">
                ${filtered
                  .map(
                    (c) => `
                    <div class="soul-card-row ${ed && !ed.isNew && ed.id === c.id ? 'active' : ''}" data-action="soul-select-card" data-id="${esc(c.id)}" role="button" tabindex="0">
                      <div class="soul-card-row-head">
                        <strong>${esc(c.name)}</strong>
                        <div class="row-gap" style="gap:4px;">
                          ${globalId === c.id ? '<span class="pill ok">全局</span>' : ''}
                          <span class="pill">${esc(c.category || 'assistant')}</span>
                        </div>
                      </div>
                      <div class="kpi-meta">${esc(c.tagline || c.id)}</div>
                    </div>`,
                  )
                  .join('')}
              </div>`
        }
      </div>

      <div class="card soul-card-editor-panel">
        ${
          !ed
            ? `<div class="empty" style="padding:40px 16px;">在左侧选择一张角色卡进行编辑，或点击「+ 新建」创建自定义角色。<br/>角色卡与 <code>agy-soul</code> 的 Markdown 格式完全兼容，支持 <code>{{char}}</code> 与 <code>{{user}}</code> 占位符。</div>`
            : `
              <div class="section-head">
                <div>
                  <h3 class="section-title">${ed.isNew ? '新建角色卡' : `编辑：${esc(ed.name || ed.id)}`}</h3>
                  <p class="section-desc">保存前自动备份旧版本；兼容 agy-soul YAML Frontmatter 格式</p>
                </div>
                <div class="row-gap">
                  ${
                    !ed.isNew
                      ? `<button class="btn sm" data-action="soul-set-card-global" data-id="${esc(ed.id)}">设为全局默认</button>
                         <button class="btn danger sm" data-action="open-delete-soul-confirm" data-id="${esc(ed.id)}" data-name="${esc(ed.name || ed.id)}">删除</button>`
                      : ''
                  }
                  <button class="btn primary sm" data-action="soul-save-card" ${soul.savingCard ? 'disabled' : ''}>${soul.savingCard ? '保存中...' : '保存卡片'}</button>
                </div>
              </div>

              <div class="soul-form-row">
                <div class="soul-field">
                  <label class="field-label">角色名称 *</label>
                  <input id="soul-ed-name" class="input" value="${esc(ed.name)}" placeholder="如：严谨架构师 / 轻松代码搭档" />
                </div>
                <div class="soul-field">
                  <label class="field-label">卡片 ID ${ed.isNew ? '（留空自动生成）' : '（不可更改）'}</label>
                  <input id="soul-ed-id" class="input mono" value="${esc(ed.id)}" ${ed.isNew ? '' : 'readonly'} placeholder="lowercase-id" />
                </div>
              </div>

              <div class="soul-form-row">
                <div class="soul-field" style="flex:2">
                  <label class="field-label">一句话简介（Tagline）</label>
                  <input id="soul-ed-tagline" class="input" value="${esc(ed.tagline)}" placeholder="简短描述角色气质与风格" />
                </div>
                <div class="soul-field" style="flex:1">
                  <label class="field-label">分类</label>
                  <select id="soul-ed-category" class="input">
                    <option value="assistant" ${ed.category === 'assistant' ? 'selected' : ''}>助手 (assistant)</option>
                    <option value="coding" ${ed.category === 'coding' ? 'selected' : ''}>编程 (coding)</option>
                    <option value="creative" ${ed.category === 'creative' ? 'selected' : ''}>创意 (creative)</option>
                  </select>
                </div>
              </div>

              <div class="soul-form-row">
                <div class="soul-field" style="flex:1">
                  <label class="field-label">防漂移短锚点（Anchor，可选，≤260 字）</label>
                  <input id="soul-ed-anchor" class="input" value="${esc(ed.anchor)}" placeholder="长对话每隔 N 轮注入的简短口吻提醒；留空自动截取正文" />
                </div>
                <div class="soul-field" style="flex:1">
                  <label class="field-label">标签（逗号分隔）</label>
                  <input id="soul-ed-tags" class="input" value="${esc((ed.tags || []).join(', '))}" placeholder="coding, warm, concise" />
                </div>
              </div>

              <div class="soul-field" style="margin-top:8px;">
                <label class="field-label">角色正文（Markdown，支持 {{char}} 与 {{user}}）</label>
                <textarea id="soul-ed-body" class="input soul-textarea" rows="11" placeholder="你是 {{char}}，与 {{user}} 协作...">${esc(ed.body)}</textarea>
              </div>

              <div class="soul-field" style="margin-top:8px;">
                <label class="field-label">专属关系备注（Relationship Notes，可选，独立于 DSH 用户画像）</label>
                <textarea id="soul-ed-pair" class="input soul-textarea" rows="3" placeholder="例如：我们约定每次修 Bug 后补回归测试；平时称呼偏好等...">${esc(ed.pairNote)}</textarea>
              </div>
            `
        }
      </div>
    </div>
  `;
}

function renderMarketSubtab(soul) {
  const m = soul.market;
  const items = m.catalog?.items || [];

  return `
    <div class="card" style="margin-bottom:14px;">
      <div class="section-head">
        <div>
          <h3 class="section-title">社区角色集市 &amp; GitHub 导入</h3>
          <p class="section-desc">直接同步 <code>SparkBubble/agy-soul-cards</code> 社区卡库，或粘贴任意 GitHub Markdown 链接导入</p>
        </div>
        <div class="row-gap">
          <select id="soul-market-lang" class="input sm-input">
            <option value="zh-CN" ${m.lang === 'zh-CN' ? 'selected' : ''}>简体中文</option>
            <option value="en" ${m.lang === 'en' ? 'selected' : ''}>English</option>
            <option value="ja" ${m.lang === 'ja' ? 'selected' : ''}>日本語</option>
          </select>
          <button class="btn sm" data-action="soul-market-refresh" ${m.loading ? 'disabled' : ''}>${m.loading ? '拉取中...' : '刷新集市'}</button>
        </div>
      </div>

      <div class="row-gap" style="margin-top:8px;">
        <input id="soul-import-url" class="input" style="flex:1" placeholder="粘贴 GitHub .md 链接（如 https://github.com/.../blob/main/card.zh-CN.md）" value="${esc(m.importUrl || '')}" />
        <button class="btn sm" data-action="soul-import-url" ${m.adopting ? 'disabled' : ''}>从链接导入</button>
      </div>
      ${m.catalog?.warning ? `<div class="kpi-meta" style="margin-top:6px;color:var(--warn)">${esc(m.catalog.warning)}</div>` : ''}
      ${m.error ? `<div class="kpi-meta" style="margin-top:6px;color:var(--danger)">${esc(m.error)}</div>` : ''}
    </div>

    ${
      m.loading && items.length === 0
        ? '<div class="empty">正在从 SparkBubble/agy-soul-cards 拉取角色集市...</div>'
        : `<div class="soul-market-grid">
            ${items
              .map(
                (item) => `
                <div class="card soul-market-card">
                  <div class="soul-card-row-head">
                    <div>
                      <strong>${esc(item.name)}</strong>
                      <span class="record-id" style="margin-left:6px;">${esc(item.id)}</span>
                    </div>
                    <div class="row-gap" style="gap:4px;">
                      ${item.tier === 'official' ? '<span class="pill info">官方</span>' : '<span class="pill">社区</span>'}
                      ${item.installed ? '<span class="pill ok">已领养</span>' : ''}
                      ${item.estimatedTokens ? `<span class="pill ${tokenBadgeClass(item.budgetLevel)}">~${esc(item.estimatedTokens)} tok</span>` : ''}
                    </div>
                  </div>
                  <p class="soul-market-desc">${esc(item.summary || item.tagline)}</p>
                  <div class="soul-market-tags">
                    ${(item.tags || []).slice(0, 6).map((t) => `<span class="pill">${esc(t)}</span>`).join('')}
                  </div>
                  <div class="soul-market-foot">
                    <span class="kpi-meta">作者：${esc(item.author || '社区')} · ${esc(item.languages.join('/'))}</span>
                    <div class="row-gap">
                      <button class="btn sm" data-action="soul-market-preview" data-id="${esc(item.id)}">预览</button>
                      <button class="btn sm" data-action="soul-market-adopt" data-id="${esc(item.id)}" data-bind="" ${m.adopting ? 'disabled' : ''}>${item.installed ? '更新覆盖' : '领养'}</button>
                      <button class="btn primary sm" data-action="soul-market-adopt" data-id="${esc(item.id)}" data-bind="global" ${m.adopting ? 'disabled' : ''}>领养并设为全局</button>
                    </div>
                  </div>
                </div>`,
              )
              .join('')}
          </div>`
    }

    ${
      m.previewDetail
        ? `<div class="card" style="margin-top:14px;">
            <div class="section-head">
              <div>
                <h3 class="section-title">集市预览：${esc(m.previewDetail.entry?.name || '')} (${esc(m.previewDetail.lang)})</h3>
                <p class="section-desc soul-market-source">领养前请阅读角色指令正文（来源：<code>${esc(m.previewDetail.sourceUrl)}</code>）</p>
              </div>
              <div class="row-gap">
                <button class="btn primary sm" data-action="soul-market-adopt" data-id="${esc(m.previewDetail.entry?.id)}" data-bind="global" ${m.adopting ? 'disabled' : ''}>领养并设为全局</button>
                <button class="btn sm" data-action="soul-market-close-preview">关闭预览</button>
              </div>
            </div>
            <pre class="soul-preview-pre">${esc(m.previewDetail.body || m.previewDetail.rawMd || '')}</pre>
          </div>`
        : ''
    }
  `;
}

export function renderSoulTab(soul) {
  if (!soul.data) {
    return '<div class="empty">正在加载灵魂人设工作台...</div>';
  }

  const subtabs = [
    ['stage', '装配与策略'],
    ['cards', `角色卡库 (${(soul.data.cards || []).length})`],
    ['market', '社区集市'],
  ];

  let inner = '';
  if (soul.subtab === 'stage') inner = renderStageSubtab(soul);
  else if (soul.subtab === 'cards') inner = renderCardsSubtab(soul);
  else if (soul.subtab === 'market') inner = renderMarketSubtab(soul);

  return `
    <div class="soul-subnav">
      <div class="seg">
        ${subtabs
          .map(
            ([id, label]) =>
              `<button class="${soul.subtab === id ? 'active' : ''}" data-action="soul-subtab" data-val="${id}">${label}</button>`,
          )
          .join('')}
      </div>
      <div class="kpi-meta mono" title="${esc(soul.data.dataDir || '')}">数据目录：${esc(soul.data.dataDir || '')}</div>
    </div>
    ${inner}
  `;
}
