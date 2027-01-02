import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import {
  ENTITY_META,
  HALL_LABELS,
  createGraphController,
  entityColor,
  entityLabel,
  renderCognitiveHallSvg,
} from './graph-canvas.js';
import { renderSoulTab } from './soul-view.js';
import { renderSessionsTab } from './sessions-view.js';

// ── State ──────────────────────────────────────────────────────────────────

const state = {
  tab: 'overview',
  overview: null,
  graph: {
    data: null, // { stats, typeCounts, hallDistribution, nodes, edges }
    layout: 'galaxy', // 'galaxy' | 'corona' | 'tree'
    typeFilter: 'all',
    query: '',
    loading: false,
    selectedNodeId: null,
    selectedDetail: null, // result of app_graph_expand
    expanding: false,
  },
  records: {
    subtab: 'active',
    family: 'all',
    hall: '',
    query: '',
    page: 1,
    pageSize: 30,
    total: 0,
    items: [],
    loading: false,
  },
  scenes: {
    list: null,
    filter: '',
    selected: 'persona-work.md',
    selectedFamily: 'work',
    content: '',
    loading: false,
  },
  sessions: {
    status: null,
    query: '',
    terms: [],
    strategy: 'recent',
    source: 'all',
    workspace: '',
    role: 'all',
    items: [],
    loading: false,
    syncing: false,
    selectedId: '',
    selectedTurn: null,
    reader: null,
    reading: false,
  },
  recalls: {
    items: [],
    totals: { turns: 0, hits: 0, timeouts: 0 },
    loading: false,
  },
  settings: {
    draft: null,
    apiKeyInput: '',
    saving: false,
    log: { lines: [], truncated: false, bytesRead: 0, totalBytes: 0 },
    embedding: null,
    embedApiKeyInput: '',
    embedBusyAction: false,
    embedTimer: null,
    embedPollErrors: 0,
    embedAdvancedOpen: false,
  },
  soul: {
    subtab: 'stage',
    data: null,
    preview: null,
    previewOpen: false,
    stageInitialized: false,
    stageWorkspace: '',
    stageConversation: '',
    cfgDraft: null,
    savingCard: false,
    cardFilter: '',
    editor: null,
    market: {
      lang: 'zh-CN',
      catalog: null,
      loading: false,
      adopting: false,
      error: '',
      importUrl: '',
      previewDetail: null,
    },
  },
  modal: null, // null | { kind: 'confirm-ruminate' | 'confirm-distill' | 'confirm-delete-soul' | 'add-record' | 'record-detail', record?, loading?, cardId?, cardName? }
  toast: null,
  ruminateTimer: null,
};

let app = null;
let mockDriver = null;
let graphCtrl = null;

// ── Bridge Helper ──────────────────────────────────────────────────────────

async function callServer(name, args = {}) {
  if (mockDriver) {
    return mockDriver(name, args);
  }
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.isError) {
    const errText = res.content?.[0]?.text || `Tool ${name} failed`;
    throw new Error(errText);
  }
  if (res?.structuredContent !== undefined) return res.structuredContent;
  const txt = res?.content?.[0]?.text || '{}';
  try {
    return JSON.parse(txt);
  } catch {
    return txt;
  }
}

function showToast(msg, isError = false) {
  state.toast = { msg, isError };
  renderToast();
  setTimeout(() => {
    if (state.toast?.msg === msg) {
      state.toast = null;
      renderToast();
    }
  }, 3200);
}

// ── Formatting Helpers ─────────────────────────────────────────────────────

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtElapsed(ms) {
  if (!ms || ms < 0) return '0s';
  const sec = Math.floor(ms / 1000);
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}分${s}秒` : `${s}秒`;
}

function fmtBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtSpeed(bps) {
  const n = Number(bps);
  if (!Number.isFinite(n) || n <= 0) return '';
  return `${fmtBytes(n)}/s`;
}

function normalizeSettingsDraft(cfg) {
  const d = structuredClone(cfg || {});
  d.recall = d.recall || {};
  d.distill = d.distill || {};
  d.distill.agyCli = { bin: '', model: '', effort: 'low', ...(d.distill.agyCli || {}) };
  d.distill.direct = {
    baseURL: '',
    model: '',
    temperature: 0.2,
    hasApiKey: false,
    apiKeyMask: '',
    ...(d.distill.direct || {}),
  };
  const rawEmb = d.embedding || {};
  const rawRem = rawEmb.remote || {};
  d.embedding = {
    mirror: rawEmb.mirror ?? 'https://hf-mirror.com',
    proxy: rawEmb.proxy ?? '',
    allowLocalModels: rawEmb.allowLocalModels !== false,
    remote: {
      enabled: Boolean(rawRem.enabled),
      baseURL: rawRem.baseURL ?? '',
      model: rawRem.model ?? '',
      dimensions: rawRem.dimensions > 0 ? rawRem.dimensions : '',
      inputType: rawRem.inputType ?? '',
      hasApiKey: Boolean(rawRem.hasApiKey),
      apiKeyMask: rawRem.apiKeyMask ?? '',
    },
  };
  return d;
}

function isDownloadActive(dl) {
  if (!dl || dl.error) return false;
  const phase = String(dl.phase || '').toLowerCase();
  return !['done', 'completed', 'error', 'failed', 'cancelled', 'canceled', 'idle'].includes(phase);
}

function isRejectedResult(res) {
  return res?.ok === false || res?.accepted === false;
}

function getEmbeddingModeFlags(emb) {
  const effectiveRemote = emb?.source === 'remote' && Boolean(emb?.ceilings?.remote);
  const effectiveLocal = emb?.source === 'local' && Boolean(emb?.activeModel);
  const isUnconfigured = emb?.source === 'remote' && !emb?.ceilings?.remote;
  return { effectiveRemote, effectiveLocal, isUnconfigured };
}

function isEmbeddingBusy(emb) {
  if (!emb) return false;
  return Boolean(
    isDownloadActive(emb.download) ||
      emb.apply?.busy ||
      emb.reindex?.running ||
      emb.runtime?.phase === 'installing' ||
      emb.local?.state === 'loading',
  );
}

function syncEmbedAdvancedButtons(emb = state.settings.embedding) {
  const { effectiveRemote } = getEmbeddingModeFlags(emb);
  const disabled = Boolean(
    state.settings.saving ||
      state.settings.embedBusyAction ||
      emb?.apply?.busy ||
      emb?.runtime?.phase === 'installing',
  );
  const saveBtn = document.getElementById('btn-save-embed-cfg');
  if (saveBtn) {
    saveBtn.disabled = disabled;
    saveBtn.textContent = state.settings.saving ? '保存中...' : '保存向量配置';
  }
  const switchBtn = document.getElementById('btn-switch-embed-remote');
  if (switchBtn) {
    switchBtn.disabled = disabled;
    switchBtn.textContent = effectiveRemote ? '应用并保持远程向量' : '保存并切换为远程向量';
  }
}

function stopEmbeddingPolling() {
  if (state.settings.embedTimer) {
    clearInterval(state.settings.embedTimer);
    state.settings.embedTimer = null;
  }
}

function syncEmbeddingPolling() {
  if (state.tab === 'settings' && isEmbeddingBusy(state.settings.embedding)) {
    if (!state.settings.embedTimer) {
      let inFlight = false;
      state.settings.embedPollErrors = 0;
      state.settings.embedTimer = setInterval(async () => {
        if (state.tab !== 'settings') {
          stopEmbeddingPolling();
          return;
        }
        if (inFlight) return;
        inFlight = true;
        try {
          await refreshEmbeddingState({ partial: true, silent: true });
        } finally {
          inFlight = false;
        }
      }, 1500);
    }
  } else {
    stopEmbeddingPolling();
  }
}

async function refreshEmbeddingState({ partial = false, silent = false } = {}) {
  try {
    const emb = await callServer('app_embedding_state');
    state.settings.embedPollErrors = 0;
    state.settings.embedding = emb;
    syncEmbeddingPolling();
    const slot = partial ? document.getElementById('embed-live-slot') : null;
    if (slot && state.tab === 'settings') {
      slot.innerHTML = renderEmbeddingLiveHtml(emb);
      syncEmbedAdvancedButtons(emb);
    } else if (state.tab === 'settings') {
      syncSettingsFromDom();
      render();
    }
    return emb;
  } catch (err) {
    state.settings.embedPollErrors = (state.settings.embedPollErrors || 0) + 1;
    if (state.settings.embedPollErrors >= 3) {
      stopEmbeddingPolling();
    }
    if (!silent) {
      showToast(`刷新向量状态失败: ${err.message}`, true);
    }
    return null;
  }
}

function hallLabel(id) {
  return HALL_LABELS[id] || id || '';
}

function isDarkTheme() {
  return document.documentElement.getAttribute('data-theme') === 'dark';
}

function renderMarkdown(md) {
  if (!md) return '<div class="empty">暂无内容</div>';
  const lines = String(md).split(/\r?\n/);
  const out = [];
  let inCode = false;
  let inList = false;

  const inline = (s) =>
    esc(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      if (inList) {
        out.push('</ul>');
        inList = false;
      }
      if (!inCode) {
        out.push('<pre>');
        inCode = true;
      } else {
        out.push('</pre>');
        inCode = false;
      }
      continue;
    }
    if (inCode) {
      out.push(`${esc(line)}\n`);
      continue;
    }
    if (line.startsWith('-----META-')) continue;
    if (/^#{1,3}\s+/.test(line)) {
      if (inList) {
        out.push('</ul>');
        inList = false;
      }
      const lvl = line.match(/^(#{1,3})/)[1].length;
      out.push(`<h${lvl}>${inline(line.slice(lvl + 1))}</h${lvl}>`);
    } else if (/^\s*[-*]\s+/.test(line)) {
      if (!inList) {
        out.push('<ul>');
        inList = true;
      }
      out.push(`<li>${inline(line.replace(/^\s*[-*]\s+/, ''))}</li>`);
    } else if (line.startsWith('> ')) {
      if (inList) {
        out.push('</ul>');
        inList = false;
      }
      out.push(`<blockquote>${inline(line.slice(2))}</blockquote>`);
    } else if (!line.trim()) {
      if (inList) {
        out.push('</ul>');
        inList = false;
      }
    } else {
      if (inList) {
        out.push('</ul>');
        inList = false;
      }
      out.push(`<p>${inline(line)}</p>`);
    }
  }
  if (inList) out.push('</ul>');
  if (inCode) out.push('</pre>');
  return `<div class="md">${out.join('')}</div>`;
}

// ── Graph Canvas Lifecycle ─────────────────────────────────────────────────

function destroyGraph() {
  if (graphCtrl) {
    graphCtrl.destroy();
    graphCtrl = null;
  }
}

function mountGraphCanvas() {
  const canvas = document.getElementById('graph-canvas');
  if (!canvas) return;
  destroyGraph();
  graphCtrl = createGraphController(canvas, {
    onSelectNode: (node) => {
      if (!node) {
        state.graph.selectedNodeId = null;
        state.graph.selectedDetail = null;
        state.graph.expanding = false;
        updateGraphInspector();
      } else {
        void selectAndExpandNode(node.id, false);
      }
    },
    onHoverNode: (node, sx, sy) => {
      const tip = document.getElementById('graph-tooltip');
      if (!tip) return;
      if (!node) {
        tip.classList.remove('show');
        return;
      }
      tip.innerHTML = `
        <div style="font-weight:600;margin-bottom:2px;">${esc(node.name)}</div>
        <div style="color:var(--text-muted);font-size:11px;">
          ${esc(entityLabel(node.type))} · 关联 ${node._deg ?? node.degree ?? 0} 边${node.sourceCount ? ` · 溯源 ${node.sourceCount} 条 L1` : ''}
        </div>
      `;
      tip.classList.add('show');
      const stage = canvas.parentElement;
      const maxX = (stage?.clientWidth || 600) - 220;
      const maxY = (stage?.clientHeight || 400) - 64;
      tip.style.left = `${Math.min(Math.max(10, sx + 14), Math.max(10, maxX))}px`;
      tip.style.top = `${Math.min(Math.max(10, sy + 14), Math.max(10, maxY))}px`;
    },
  });

  if (state.graph.data) {
    graphCtrl.setData(state.graph.data.nodes, state.graph.data.edges, {
      layout: state.graph.layout,
      query: state.graph.query,
    });
    if (state.graph.selectedNodeId) {
      graphCtrl.setSelected(state.graph.selectedNodeId);
    }
  }
}

function updateGraphInspector() {
  const panel = document.getElementById('graph-inspector');
  if (panel) {
    panel.innerHTML = renderGraphInspectorInner();
  }
}

function updateGraphToolbar() {
  document.querySelectorAll('[data-action="graph-layout"]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.val === state.graph.layout);
  });
  const sel = document.getElementById('graph-type-select');
  if (sel) {
    const typeCounts = state.graph.data?.typeCounts || {};
    sel.innerHTML =
      `<option value="all">全部实体类型</option>` +
      Object.entries(ENTITY_META)
        .filter(([k]) => k !== 'other')
        .map(
          ([k, m]) =>
            `<option value="${k}">${m.label}${typeCounts[k] ? ` (${typeCounts[k]})` : ''}</option>`,
        )
        .join('');
    sel.value = state.graph.typeFilter;
  }
  const hint = document.getElementById('graph-hud-hint');
  if (hint && state.graph.data) {
    const n = state.graph.data.nodes?.length || 0;
    const e = state.graph.data.edges?.length || 0;
    hint.textContent = `已渲染核心 ${n} 节点 · ${e} 边 · 点击任意节点展开 1-hop 邻域`;
  }
}

// ── Data Loaders ───────────────────────────────────────────────────────────

async function loadOverview() {
  try {
    state.overview = await callServer('app_overview');
    if (!state.settings.draft && state.overview?.config) {
      state.settings.draft = normalizeSettingsDraft(state.overview.config);
    }
    syncRuminatePolling();
    render();
  } catch (err) {
    showToast(`加载概览失败: ${err.message}`, true);
  }
}

async function loadGraph() {
  state.graph.loading = true;
  if (!document.getElementById('graph-canvas')) {
    render();
  } else {
    updateGraphInspector();
  }
  try {
    const res = await callServer('app_graph_overview', {
      limit: 160,
      type: state.graph.typeFilter,
      query: state.graph.query,
    });
    state.graph.data = res;
    if (
      state.graph.selectedNodeId &&
      !(res.nodes || []).some((n) => n.id === state.graph.selectedNodeId)
    ) {
      state.graph.selectedNodeId = null;
      state.graph.selectedDetail = null;
    }
  } catch (err) {
    showToast(`加载知识图谱失败: ${err.message}`, true);
  } finally {
    state.graph.loading = false;
    if (state.tab === 'graph') {
      if (!document.getElementById('graph-canvas')) {
        render();
      } else {
        if (!graphCtrl) mountGraphCanvas();
        else if (state.graph.data) {
          graphCtrl.setData(state.graph.data.nodes, state.graph.data.edges, {
            layout: state.graph.layout,
            query: state.graph.query,
          });
        }
        updateGraphToolbar();
        updateGraphInspector();
      }
    }
  }
}

async function selectAndExpandNode(nodeId, focus = true) {
  if (!nodeId) return;
  state.graph.selectedNodeId = nodeId;
  state.graph.expanding = true;
  graphCtrl?.setSelected(nodeId);
  if (focus) graphCtrl?.focusNode(nodeId);
  updateGraphInspector();

  try {
    const detail = await callServer('app_graph_expand', { nodeId });
    if (state.graph.selectedNodeId !== nodeId) return;
    state.graph.selectedDetail = detail;
    if (graphCtrl && detail) {
      graphCtrl.mergeSubgraph(detail.neighbors || [], detail.edges || [], nodeId);
      if (focus) graphCtrl.focusNode(nodeId);
    }
  } catch (err) {
    showToast(`展开节点详情失败: ${err.message}`, true);
  } finally {
    if (state.graph.selectedNodeId === nodeId) {
      state.graph.expanding = false;
      updateGraphInspector();
    }
  }
}

async function loadRecords() {
  state.records.loading = true;
  render();
  try {
    const res = await callServer('app_list_records', {
      tab: state.records.subtab,
      family: state.records.family,
      hall: state.records.hall || undefined,
      query: state.records.query,
      page: state.records.page,
      pageSize: state.records.pageSize,
    });
    state.records.items = res.items || [];
    state.records.total = res.total || 0;
  } catch (err) {
    showToast(`加载记忆库失败: ${err.message}`, true);
  } finally {
    state.records.loading = false;
    render();
  }
}

async function openRecordDetail(id) {
  if (!id) return;
  state.modal = { kind: 'record-detail', loading: true, record: null };
  renderModalSlot();
  try {
    const rec = await callServer('app_get_record', { id });
    state.modal = { kind: 'record-detail', loading: false, record: rec };
    renderModalSlot();
  } catch (err) {
    state.modal = null;
    renderModalSlot();
    showToast(`读取记忆详情失败: ${err.message}`, true);
  }
}

async function loadScenesList() {
  try {
    state.scenes.list = await callServer('app_list_scenes');
    if (state.scenes.selected && !state.scenes.content) {
      await loadSceneContent(state.scenes.selected, state.scenes.selectedFamily);
    } else {
      render();
    }
  } catch (err) {
    showToast(`加载场景目录失败: ${err.message}`, true);
  }
}

async function loadSceneContent(name, family) {
  state.scenes.selected = name;
  state.scenes.selectedFamily = family;
  state.scenes.loading = true;
  render();
  try {
    const res = await callServer('app_read_scene', { name, family });
    state.scenes.content = typeof res === 'string' ? res : res.content || '';
  } catch (err) {
    state.scenes.content = `读取失败: ${err.message}`;
  } finally {
    state.scenes.loading = false;
    render();
  }
}

function recallSummary(entry) {
  if (Number.isInteger(entry.queryLength)) return `查询长度 ${entry.queryLength} · 未记录原文`;
  return entry.queryPreview || '无查询摘要';
}

async function loadRecalls() {
  state.recalls.loading = true;
  render();
  try {
    const res = await callServer('app_recall_log', { limit: 60 });
    state.recalls.items = res.items || [];
    state.recalls.totals = res.totals || { turns: 0, hits: 0, timeouts: 0 };
  } catch (err) {
    showToast(`加载召回追踪失败: ${err.message}`, true);
  } finally {
    state.recalls.loading = false;
    render();
  }
}

async function loadSettingsAndLog() {
  try {
    const [cfg, log, emb] = await Promise.all([
      callServer('app_get_config'),
      callServer('app_tail_log', { maxBytes: 32768, maxLines: 120 }),
      callServer('app_embedding_state').catch(() => null),
    ]);
    state.settings.draft = normalizeSettingsDraft(cfg);
    state.settings.apiKeyInput = '';
    state.settings.embedApiKeyInput = '';
    state.settings.log = log;
    if (emb) state.settings.embedding = emb;
    syncEmbeddingPolling();
    render();
  } catch (err) {
    showToast(`加载设置失败: ${err.message}`, true);
  }
}

async function loadSoulState({ resetCfgDraft = false } = {}) {
  try {
    const res = await callServer('app_soul_state', {
      conversationId: state.soul.stageConversation || '',
      workspacePath: state.soul.stageWorkspace || '',
    });
    const prevSaved = state.soul.data?.config;
    const isCfgDirty =
      state.soul.cfgDraft &&
      prevSaved &&
      JSON.stringify(state.soul.cfgDraft) !== JSON.stringify(prevSaved);
    state.soul.data = res;
    state.soul.preview = res.preview;
    if (resetCfgDraft || !state.soul.cfgDraft || !isCfgDirty) {
      state.soul.cfgDraft = structuredClone(res.config || {});
    }

    let autoPopulated = false;
    if (!state.soul.stageInitialized) {
      state.soul.stageInitialized = true;
      if (!state.soul.stageWorkspace && res.bindings?.recentWorkspaces?.[0]?.display) {
        state.soul.stageWorkspace = res.bindings.recentWorkspaces[0].display;
        autoPopulated = true;
      }
      if (!state.soul.stageConversation && res.bindings?.recentConversations?.[0]?.id) {
        state.soul.stageConversation = res.bindings.recentConversations[0].id;
        autoPopulated = true;
      }
    }

    if (autoPopulated) {
      try {
        state.soul.preview = await callServer('app_soul_preview', {
          conversationId: state.soul.stageConversation || '',
          workspacePath: state.soul.stageWorkspace || '',
        });
      } catch {
        // Keep initial preview fallback if secondary preview call fails
      }
    }

    render();
  } catch (err) {
    showToast(`加载灵魂人设失败: ${err.message}`, true);
  }
}

async function loadSoulPreview() {
  try {
    state.soul.preview = await callServer('app_soul_preview', {
      conversationId: state.soul.stageConversation || '',
      workspacePath: state.soul.stageWorkspace || '',
    });
    render();
  } catch (err) {
    showToast(`预览失败: ${err.message}`, true);
  }
}

async function loadSoulCard(id) {
  try {
    const res = await callServer('app_soul_get_card', { id });
    state.soul.editor = {
      isNew: false,
      id: res.card.id,
      name: res.card.name,
      tagline: res.card.tagline || '',
      anchor: res.card.anchor || '',
      category: res.card.category || 'assistant',
      tags: res.card.tags || [],
      body: res.card.body || '',
      pairNote: res.pairNote || '',
    };
    render();
  } catch (err) {
    showToast(`读取角色卡失败: ${err.message}`, true);
  }
}

async function loadSoulMarket(forceRefresh = false) {
  state.soul.market.loading = true;
  state.soul.market.error = '';
  render();
  try {
    state.soul.market.catalog = await callServer('app_soul_market_catalog', {
      lang: state.soul.market.lang,
      forceRefresh,
    });
  } catch (err) {
    state.soul.market.error = err.message;
  } finally {
    state.soul.market.loading = false;
    render();
  }
}

function syncRuminatePolling() {
  const rum = state.overview?.status?.ruminate;
  if (rum?.running) {
    if (!state.ruminateTimer) {
      state.ruminateTimer = setInterval(async () => {
        try {
          const st = await callServer('app_ruminate_status');
          if (state.overview?.status) state.overview.status.ruminate = st;
          if (!st.running) {
            clearInterval(state.ruminateTimer);
            state.ruminateTimer = null;
            await loadOverview();
          } else if (state.tab === 'overview') {
            render();
          }
        } catch {
          clearInterval(state.ruminateTimer);
          state.ruminateTimer = null;
        }
      }, 2000);
    }
  } else if (state.ruminateTimer) {
    clearInterval(state.ruminateTimer);
    state.ruminateTimer = null;
  }
}

async function loadSessionsTab() {
  state.sessions.loading = true;
  render();
  try {
    const [status, res] = await Promise.all([
      callServer('app_session_status'),
      callServer('app_session_search', {
        query: state.sessions.query,
        source: state.sessions.source,
        workspace: state.sessions.workspace,
        role: state.sessions.role,
        limit: 20,
      }),
    ]);
    state.sessions.status = status;
    state.sessions.items = res.items || [];
    state.sessions.terms = res.terms || [];
    state.sessions.strategy = res.strategy || 'recent';
  } catch (err) {
    showToast(`加载会话索引失败: ${err.message}`, true);
  } finally {
    state.sessions.loading = false;
    render();
  }
}

async function searchSessionsUi() {
  state.sessions.loading = true;
  render();
  try {
    const res = await callServer('app_session_search', {
      query: state.sessions.query,
      source: state.sessions.source,
      workspace: state.sessions.workspace,
      role: state.sessions.role,
      limit: 20,
    });
    state.sessions.items = res.items || [];
    state.sessions.terms = res.terms || [];
    state.sessions.strategy = res.strategy || 'recent';
  } catch (err) {
    showToast(`会话检索失败: ${err.message}`, true);
  } finally {
    state.sessions.loading = false;
    render();
  }
}

async function openSessionReader(sessionId, aroundTurnOrOpts) {
  const isOpts = Boolean(aroundTurnOrOpts && typeof aroundTurnOrOpts === 'object');
  state.sessions.selectedId = sessionId;
  state.sessions.selectedTurn = !isOpts && Number.isFinite(aroundTurnOrOpts) ? aroundTurnOrOpts : null;
  state.sessions.reading = true;
  render();
  try {
    const args = isOpts
      ? {
          sessionId,
          offset: Number.isFinite(aroundTurnOrOpts.offset) ? Math.max(0, aroundTurnOrOpts.offset) : 0,
          limitTurns: aroundTurnOrOpts.limitTurns || 7,
          maxChars: 16000,
        }
      : { sessionId, window: 3, maxChars: 16000 };
    if (!isOpts && Number.isFinite(aroundTurnOrOpts)) args.aroundTurn = aroundTurnOrOpts;
    state.sessions.reader = await callServer('app_session_read', args);
  } catch (err) {
    state.sessions.reader = null;
    showToast(`读取会话失败: ${err.message}`, true);
  } finally {
    state.sessions.reading = false;
    render();
  }
}

async function triggerSessionsReindex(force = false) {
  state.sessions.syncing = true;
  render();
  try {
    state.sessions.status = await callServer('app_session_reindex', { force });
    showToast(force ? '已完成全量会话索引重建' : '已完成增量会话同步');
    await searchSessionsUi();
  } catch (err) {
    showToast(`索引同步失败: ${err.message}`, true);
  } finally {
    state.sessions.syncing = false;
    render();
  }
}

async function switchTab(tab) {
  if (state.tab === 'graph' && tab !== 'graph') {
    destroyGraph();
  }
  if (state.tab === 'settings' && tab !== 'settings') {
    stopEmbeddingPolling();
  }
  state.tab = tab;
  render();
  if (tab === 'overview') await loadOverview();
  else if (tab === 'soul') {
    await loadSoulState();
    if (state.soul.subtab === 'market' && !state.soul.market.catalog) {
      await loadSoulMarket(false);
    }
  }
  else if (tab === 'graph') await loadGraph();
  else if (tab === 'sessions') await loadSessionsTab();
  else if (tab === 'records') await loadRecords();
  else if (tab === 'scenes') await loadScenesList();
  else if (tab === 'recalls') await loadRecalls();
  else if (tab === 'settings') await loadSettingsAndLog();
}

// ── Tab Views ──────────────────────────────────────────────────────────────

function renderOverviewTab() {
  const ov = state.overview;
  if (!ov) return '<div class="empty">正在连接 Prime Memory 引擎...</div>';
  const st = ov.status;
  const c = st.counts;
  const rum = st.ruminate || {};
  const dsh = ov.dshRunning || { running: false, processes: [] };
  const pct = rum.total > 0 ? Math.min(100, Math.round(((rum.done || 0) / rum.total) * 100)) : 0;

  return `
    ${
      dsh.running
        ? `<div class="banner warn">
             <span class="banner-dot"></span>
             <div>
               <strong>检测到 DSH 正在运行</strong>（${esc(dsh.processes.join(', '))}）。只读召回与浏览完全安全；若需执行后台蒸馏或反刍刷新，建议避开与 DSH 同时写入同一记忆库。
             </div>
           </div>`
        : ''
    }

    ${
      st.vectorsReady === false && st.embedding?.needsSetup
        ? `<div class="banner info">
             <span class="banner-dot"></span>
             <div style="flex:1;">
               <strong>当前为纯关键词检索（FTS5）</strong>：尚未配置向量模型，可前往「设置与日志」一键下载内置本地模型（或配置远程 Embedding API）以开启语义混合召回。
             </div>
             <button class="btn sm primary" data-action="goto-settings">前往配置模型</button>
           </div>`
        : ''
    }

    <div class="kpi-grid">
      <div class="card clickable" data-action="goto-records-active" role="button" tabindex="0">
        <div class="kpi-head">
          <div class="kpi-label">L1 活跃记忆</div>
          <span class="kpi-arrow">↗</span>
        </div>
        <div class="kpi-value">${c.l1Active.toLocaleString()}</div>
        <div class="kpi-meta">工作 ${c.workActive} · 个人 ${c.chatActive} · 总计 ${c.l1Total}</div>
      </div>
      <div class="card clickable" data-action="goto-records-retired" role="button" tabindex="0">
        <div class="kpi-head">
          <div class="kpi-label">退场回收站</div>
          <span class="kpi-arrow">↗</span>
        </div>
        <div class="kpi-value">${c.l1Retired.toLocaleString()}</div>
        <div class="kpi-meta">软删 / 被取代记录，点击进入一键恢复</div>
      </div>
      <div class="card clickable" data-action="goto-scenes" role="button" tabindex="0">
        <div class="kpi-head">
          <div class="kpi-label">L2 场景与 L3 画像</div>
          <span class="kpi-arrow">↗</span>
        </div>
        <div class="kpi-value">${c.workScenes + c.chatScenes}</div>
        <div class="kpi-meta">工作 ${c.workScenes} · 个人 ${c.chatScenes} · L3 ${c.hasPersonaWork && c.hasPersonaChat ? '双域就绪' : '部分就绪'}</div>
      </div>
      <div class="card clickable" data-action="goto-recalls" role="button" tabindex="0">
        <div class="kpi-head">
          <div class="kpi-label">本地向量 & 本进程召回</div>
          <span class="kpi-arrow">↗</span>
        </div>
        <div class="kpi-value">${
          st.vectorsReady
            ? `${st.embedding?.dims > 0 ? `${esc(String(st.embedding.dims))}d ` : ''}向量就绪`
            : st.embedding?.source === 'off'
              ? '仅关键词（已关闭）'
              : st.embedding?.needsSetup
                ? '仅关键词（待配置）'
                : '预热中'
        }</div>
        <div class="kpi-meta">已召回 ${st.stats.recallTurns} 轮 / 注入 ${st.stats.recallHits} 条 / 超时 ${st.stats.recallTimeouts}</div>
      </div>
    </div>

    <div class="card" style="margin-bottom: 16px;">
      <div class="section-head">
        <div>
          <h3 class="section-title">后台蒸馏与反刍控制</h3>
          <p class="section-desc">
            当前后端：<span class="pill info">${esc(st.distill.backend)}</span>
            <span class="pill">${esc(st.distill.model)}</span>
            <span class="pill ${st.distill.enabled ? 'ok' : 'warn'}">${st.distill.enabled ? '自动蒸馏开' : '只读模式（蒸馏关）'}</span>
            <span class="pill">待蒸馏切片: ${st.distill.pendingCount}</span>
          </p>
        </div>
        <div class="row-gap">
          <button class="btn" data-action="goto-soul">✦ 灵魂人设${st.soul?.globalCharacterName ? ` · ${esc(st.soul.globalCharacterName)}` : ''}</button>
          <button class="btn" data-action="goto-graph">✦ 探索图谱星海</button>
          <button class="btn" data-action="open-distill-confirm" ${!st.distill.enabled ? 'disabled' : ''}>立即蒸馏</button>
          ${
            rum.running
              ? `<button class="btn danger" data-action="ruminate-cancel">取消反刍</button>`
              : `<button class="btn primary" data-action="open-ruminate-confirm" ${!st.distill.enabled ? 'disabled' : ''}>L2/L3 反刍刷新</button>`
          }
          <button class="btn" data-action="refresh-overview">刷新</button>
        </div>
      </div>

      ${
        rum.running
          ? `<div style="margin-top: 10px;">
               <div class="row-gap" style="justify-content: space-between; font-size: 12px;">
                 <span><strong>运行中</strong> · 阶段: ${esc(rum.phase || 'working')} · ${esc(rum.detail || '处理中...')}</span>
                 <span>${rum.done || 0}/${rum.total || 0} (${pct}%) · 已用 ${fmtElapsed(Date.now() - (rum.startedAt || Date.now()))}</span>
               </div>
               <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
             </div>`
          : rum.finishedAt
            ? `<div class="kpi-meta" style="margin-top:8px;">最近反刍完成于 ${fmtTime(rum.finishedAt)}（新增 L1 ${rum.producedL1 || 0} 条，阶段 ${esc(rum.phase || 'done')}）</div>`
            : `<div class="kpi-meta" style="margin-top:8px;">当前空闲。提示：为防误删数据，本面板不提供清空 pending 缓冲操作。</div>`
      }
    </div>

    <div class="card">
      <div class="section-head">
        <div>
          <h3 class="section-title">最近自动召回</h3>
          <p class="section-desc">PreInvocation Hook 实时命中记录（点击卡片可跳转完整流水）</p>
        </div>
        <button class="btn sm" data-action="goto-recalls">查看全部</button>
      </div>
      ${
        (ov.recentRecalls || []).length === 0
          ? '<div class="empty">本进程暂无自动召回记录，在新对话中发消息即可实时显示。</div>'
          : (ov.recentRecalls || [])
              .slice(0, 5)
              .map(
                (r) => `
                <div class="recall-card clickable" data-action="goto-recalls" role="button" tabindex="0">
                  <div class="record-meta">
                    <div class="record-tags">
                      <span class="pill ${r.outcome === 'injected' ? 'ok' : r.outcome === 'timeout' ? 'danger' : ''}">${esc(r.outcome)}</span>
                      <span class="pill">${r.durationMs}ms</span>
                      <span class="pill ${r.vectorsReady ? 'info' : ''}">${r.vectorsReady ? '向量+FTS' : '纯FTS'}</span>
                      <span class="record-id">conv:${esc(r.conv || '—')}</span>
                    </div>
                    <span class="record-id">${fmtTime(r.ts)}</span>
                  </div>
                  <div class="recall-query">${esc(recallSummary(r))}</div>
                  <div class="kpi-meta">注入 ${(r.items || []).length} 条${r.suppressedCount ? ` · 去重压制 ${r.suppressedCount} 条` : ''}</div>
                </div>`,
              )
              .join('')
      }
    </div>
  `;
}

function renderGraphInspectorInner() {
  const g = state.graph;
  if (g.loading && !g.data) {
    return '<div class="empty">正在构建知识图谱星海...</div>';
  }
  const data = g.data;
  if (!data) {
    return '<div class="empty">暂无知识图谱数据</div>';
  }

  // Node Detail Mode
  if (g.selectedNodeId) {
    if (g.expanding && (!g.selectedDetail || g.selectedDetail.node?.id !== g.selectedNodeId)) {
      return '<div class="empty">正在展开 1-hop 邻域与 L1 溯源...</div>';
    }
    const det = g.selectedDetail;
    const node = det?.node;
    if (!node) {
      return '<div class="empty">未找到实体详情</div>';
    }
    const edges = det.edges || [];
    const sources = det.sourceRecords || [];
    const dark = isDarkTheme();
    const dotCol = entityColor(node.type, dark);

    return `
      <div class="section-head" style="margin-bottom:0;">
        <div class="row-gap" style="gap:6px;">
          <span class="legend-dot" style="background:${dotCol};width:10px;height:10px;"></span>
          <h3 class="section-title" style="font-size:14px;">${esc(node.name)}</h3>
        </div>
        <button class="btn sm" data-action="graph-clear-selection">返回总览</button>
      </div>

      <div class="record-tags">
        <span class="pill info">${esc(entityLabel(node.type))}</span>
        <span class="pill">置信度 ${Math.round((node.confidence ?? 0.8) * 100)}%</span>
        <span class="pill">${edges.length} 条邻边</span>
        <span class="pill ok">${sources.length} 条 L1 溯源</span>
      </div>

      ${
        (node.aliases || []).length > 0
          ? `<div>
               <div class="inspector-section-title">别名</div>
               <div class="record-tags">${node.aliases.map((a) => `<span class="pill">${esc(a)}</span>`).join('')}</div>
             </div>`
          : ''
      }

      ${
        node.currentState
          ? `<div>
               <div class="inspector-section-title">实体摘要 (Current State)</div>
               <div class="node-fact" style="line-height:1.55;">${esc(node.currentState)}</div>
             </div>`
          : ''
      }

      ${
        (node.facts || []).length > 0
          ? `<div>
               <div class="inspector-section-title">结构化事实 (${node.facts.length})</div>
               ${node.facts
                 .slice(0, 8)
                 .map(
                   (f) =>
                     `<div class="node-fact">${f.key ? `<span class="node-fact-k">${esc(f.key)}:</span>` : ''}${esc(f.value)}</div>`,
                 )
                 .join('')}
             </div>`
          : ''
      }

      <div>
        <div class="inspector-section-title">1-hop 关联实体 (${edges.length})</div>
        ${
          edges.length === 0
            ? '<div class="kpi-meta">暂无活跃关联边</div>'
            : `<div class="edge-list">
                 ${edges
                   .slice(0, 20)
                   .map(
                     (e) => `
                     <button class="edge-link-btn" data-action="graph-focus-node" data-id="${esc(e.peerId)}">
                       <span>${e.direction === 'out' ? '→' : '←'} <strong>${esc(e.peerName)}</strong></span>
                       <span class="edge-rel">${esc(e.relation || 'related')}</span>
                     </button>`,
                   )
                   .join('')}
               </div>`
        }
      </div>

      <div>
        <div class="inspector-section-title">溯源 L1 原始记忆 (${sources.length})</div>
        ${
          sources.length === 0
            ? '<div class="kpi-meta">无直接关联 L1 记录</div>'
            : sources
                .map(
                  (s) => `
                  <div class="source-mem-card" data-action="open-record-detail" data-id="${esc(s.id)}" role="button" tabindex="0">
                    <div class="record-tags" style="margin-bottom:4px;">
                      <span class="pill ${s.family === 'work' ? 'info' : 'ok'}">${esc(s.family)}</span>
                      <span class="pill">${esc(s.type)}</span>
                      ${s.scene_name ? `<span class="pill">${esc(s.scene_name)}</span>` : ''}
                    </div>
                    <div style="color:var(--text);line-height:1.45;">${esc(s.content)}</div>
                  </div>`,
                )
                .join('')
        }
      </div>
    `;
  }

  // Overview Mode: Graph KPIs + 8-Corner Cognitive Hall Octagon + Top Hubs
  const st = data.stats || {};
  const topHubs = [...(data.nodes || [])]
    .sort((a, b) => (b.degree || 0) - (a.degree || 0))
    .slice(0, 12);
  const dark = isDarkTheme();

  return `
    <div>
      <div class="inspector-section-title">知识图谱规模</div>
      <div class="inspector-stat-row">
        <div class="inspector-stat">
          <div class="inspector-stat-val">${(st.activeNodes || 0).toLocaleString()}</div>
          <div class="inspector-stat-lbl">活跃实体</div>
        </div>
        <div class="inspector-stat">
          <div class="inspector-stat-val">${(st.activeEdges || 0).toLocaleString()}</div>
          <div class="inspector-stat-lbl">关联边</div>
        </div>
        <div class="inspector-stat">
          <div class="inspector-stat-val">${(st.totalConcepts || 0).toLocaleString()}</div>
          <div class="inspector-stat-lbl">抽象概念</div>
        </div>
      </div>
    </div>

    <div>
      <div class="section-head" style="margin-bottom:2px;">
        <div class="inspector-section-title" style="margin:0;">八角认知大厅分布</div>
        <span class="kpi-meta" style="margin:0;">点击角落筛选记忆库</span>
      </div>
      ${renderCognitiveHallSvg(data.hallDistribution, state.records.hall)}
    </div>

    <div>
      <div class="inspector-section-title">核心枢纽实体 (Top Hubs)</div>
      <div class="hub-list">
        ${topHubs
          .map(
            (n) => `
            <button class="hub-chip" data-action="graph-focus-node" data-id="${esc(n.id)}" title="${esc(entityLabel(n.type))} · ${n.degree} 条边">
              <span class="legend-dot" style="background:${entityColor(n.type, dark)};"></span>
              <span>${esc(n.name)}</span>
              <span style="color:var(--text-faint);font-size:10px;">${n.degree}</span>
            </button>`,
          )
          .join('')}
      </div>
    </div>
  `;
}

function renderGraphTab() {
  const g = state.graph;
  const dark = isDarkTheme();
  const typeCounts = g.data?.typeCounts || {};
  const shownNodes = g.data?.nodes?.length || 0;
  const shownEdges = g.data?.edges?.length || 0;

  return `
    <div class="graph-shell">
      <div class="graph-toolbar">
        <div class="seg">
          <button class="${g.layout === 'galaxy' ? 'active' : ''}" data-action="graph-layout" data-val="galaxy">✦ 星海 Galaxy</button>
          <button class="${g.layout === 'corona' ? 'active' : ''}" data-action="graph-layout" data-val="corona">◎ 日冕 Corona</button>
          <button class="${g.layout === 'tree' ? 'active' : ''}" data-action="graph-layout" data-val="tree">⑂ 2D 树 Tree</button>
        </div>

        <select class="select" id="graph-type-select" style="width:auto;min-width:136px;">
          <option value="all" ${g.typeFilter === 'all' ? 'selected' : ''}>全部实体类型</option>
          ${Object.entries(ENTITY_META)
            .filter(([k]) => k !== 'other')
            .map(
              ([k, m]) =>
                `<option value="${k}" ${g.typeFilter === k ? 'selected' : ''}>${m.label}${typeCounts[k] ? ` (${typeCounts[k]})` : ''}</option>`,
            )
            .join('')}
        </select>

        <div class="search-wrap">
          <input class="input" id="graph-search-input" type="text" placeholder="搜索实体节点，回车定位..." value="${esc(g.query)}" />
        </div>
        <button class="btn" data-action="graph-search">定位</button>
        <button class="btn" data-action="graph-refresh">刷新</button>
      </div>

      <div class="graph-split">
        <div class="graph-stage" id="graph-stage">
          <canvas id="graph-canvas" class="graph-canvas"></canvas>
          <div class="graph-hud-top">
            <div class="graph-hud-legend">
              ${['project', 'tool', 'activity', 'person', 'organization', 'place']
                .map(
                  (k) =>
                    `<span class="legend-item"><span class="legend-dot" style="background:${entityColor(k, dark)};"></span>${ENTITY_META[k].label}</span>`,
                )
                .join('')}
            </div>
          </div>
          <div class="graph-hud-hint" id="graph-hud-hint">已渲染核心 ${shownNodes} 节点 · ${shownEdges} 边 · 点击任意节点展开 1-hop 邻域</div>
          <div class="graph-hud-controls">
            <button class="btn sm" data-action="graph-zoom-in" title="放大">＋</button>
            <button class="btn sm" data-action="graph-zoom-out" title="缩小">－</button>
            <button class="btn sm" data-action="graph-fit" title="重置视角">适配</button>
          </div>
          <div class="graph-tooltip" id="graph-tooltip"></div>
        </div>

        <aside class="graph-inspector" id="graph-inspector">
          ${renderGraphInspectorInner()}
        </aside>
      </div>
    </div>
  `;
}

function renderRecordsTab() {
  const r = state.records;
  const totalPages = Math.max(1, Math.ceil(r.total / r.pageSize));

  return `
    <div class="toolbar">
      <div class="seg">
        <button class="${r.subtab === 'active' ? 'active' : ''}" data-action="records-subtab" data-val="active">活跃记忆</button>
        <button class="${r.subtab === 'retired' ? 'active' : ''}" data-action="records-subtab" data-val="retired">退场回收站</button>
      </div>
      <div class="seg">
        <button class="${r.family === 'all' ? 'active' : ''}" data-action="records-family" data-val="all">全部</button>
        <button class="${r.family === 'work' ? 'active' : ''}" data-action="records-family" data-val="work">工作 (work)</button>
        <button class="${r.family === 'chat' ? 'active' : ''}" data-action="records-family" data-val="chat">个人 (chat)</button>
      </div>
      ${
        r.hall
          ? `<span class="filter-chip">认知大厅：${esc(hallLabel(r.hall))} <button data-action="clear-hall-filter" title="清除认知大厅筛选">×</button></span>`
          : ''
      }
      <div class="search-wrap">
        <input class="input" id="record-search-input" type="text" placeholder="${r.subtab === 'active' ? '混合检索（FTS5 + 本地向量），回车搜索...' : '筛选退场记录内容或场景...'}" value="${esc(r.query)}" />
      </div>
      <button class="btn" data-action="records-search">搜索</button>
      <button class="btn primary" data-action="open-add-record">+ 新增记忆</button>
    </div>

    ${
      r.loading
        ? '<div class="empty">正在查询记忆库...</div>'
        : r.items.length === 0
          ? '<div class="empty">没有匹配的记忆记录</div>'
          : `<div class="record-list">
              ${r.items
                .map(
                  (item) => `
                  <div class="record-item clickable" data-action="open-record-detail" data-id="${esc(item.id)}">
                    <div class="record-meta">
                      <div class="record-tags">
                        <span class="pill ${item.family === 'work' ? 'info' : 'ok'}">${esc(item.family)}</span>
                        <span class="pill">${esc(item.type)}</span>
                        ${item.hall ? `<span class="pill">${esc(hallLabel(item.hall))}</span>` : ''}
                        ${item.scene_name ? `<span class="pill">${esc(item.scene_name)}</span>` : ''}
                        ${typeof item.score === 'number' ? `<span class="pill ok">score ${item.score}</span>` : ''}
                        ${item.retiredReason ? `<span class="pill warn">退场: ${esc(item.retiredReason)}</span>` : ''}
                      </div>
                      <div class="row-gap">
                        <span class="record-id">${fmtTime(item.updatedAt)} · ${esc(item.id)}</span>
                        ${
                          r.subtab === 'active'
                            ? `<button class="btn sm danger" data-action="retire-one" data-revision="${esc(item.revision || '')}" data-id="${esc(item.id)}">退场</button>`
                            : `<button class="btn sm primary" data-action="restore-one" data-revision="${esc(item.revision || '')}" data-id="${esc(item.id)}">一键恢复</button>`
                        }
                      </div>
                    </div>
                    <div class="record-body">${esc(item.content)}</div>
                  </div>`,
                )
                .join('')}
            </div>`
    }

    <div class="pager">
      <span>共 ${r.total.toLocaleString()} 条 · 第 ${r.page} / ${totalPages} 页</span>
      <div class="row-gap">
        <button class="btn sm" data-action="records-prev" ${r.page <= 1 ? 'disabled' : ''}>上一页</button>
        <button class="btn sm" data-action="records-next" ${r.page >= totalPages ? 'disabled' : ''}>下一页</button>
      </div>
    </div>
  `;
}

function renderScenesTab() {
  const sc = state.scenes;
  const list = sc.list;
  const flt = sc.filter.trim().toLowerCase();
  const match = (s) => !flt || String(s || '').toLowerCase().includes(flt);

  const workFiles = (list?.work || []).filter((x) => x?.file && match(x.file));
  const chatFiles = (list?.chat || []).filter((x) => x?.file && match(x.file));

  return `
    <div class="scenes-layout">
      <div class="scene-sidebar">
        <input class="input" id="scene-filter-input" type="text" placeholder="过滤场景文件..." value="${esc(sc.filter)}" style="margin-bottom: 6px;" />
        <div class="scene-group-label">L3 核心画像</div>
        <button class="scene-entry ${sc.selected === 'persona-work.md' ? 'active' : ''}" data-action="select-scene" data-name="persona-work.md" data-family="work">persona-work.md (团队准则)</button>
        <button class="scene-entry ${sc.selected === 'persona-chat.md' ? 'active' : ''}" data-action="select-scene" data-name="persona-chat.md" data-family="chat">persona-chat.md (个人画像)</button>

        <div class="scene-group-label">L2 工作场景 (${workFiles.length})</div>
        ${workFiles
          .map((s) => {
            const name = String(s.file || '');
            const label = name.replace(/\.md$/i, '');
            return `<button class="scene-entry ${sc.selected === name ? 'active' : ''}" data-action="select-scene" data-name="${esc(name)}" data-family="work" title="${esc(s.summary || name)}">${esc(label)}</button>`;
          })
          .join('')}

        <div class="scene-group-label">L2 个人场景 (${chatFiles.length})</div>
        ${chatFiles
          .map((s) => {
            const name = String(s.file || '');
            const label = name.replace(/\.md$/i, '');
            return `<button class="scene-entry ${sc.selected === name ? 'active' : ''}" data-action="select-scene" data-name="${esc(name)}" data-family="chat" title="${esc(s.summary || name)}">${esc(label)}</button>`;
          })
          .join('')}
      </div>

      <div class="scene-reader">
        <div class="section-head">
          <div>
            <h3 class="section-title">${esc(sc.selected || '请选择文档')}</h3>
          </div>
          <button class="btn sm" data-action="copy-scene">复制原文</button>
        </div>
        ${sc.loading ? '<div class="empty">正在读取文档...</div>' : renderMarkdown(sc.content)}
      </div>
    </div>
  `;
}

function renderRecallsTab() {
  const rc = state.recalls;
  return `
    <div class="section-head">
      <div class="row-gap">
        <span class="pill info">本进程总召回轮数: ${rc.totals.turns}</span>
        <span class="pill ok">累计注入条目: ${rc.totals.hits}</span>
        <span class="pill ${rc.totals.timeouts > 0 ? 'warn' : ''}">超时降级: ${rc.totals.timeouts}</span>
      </div>
      <button class="btn sm" data-action="refresh-recalls">刷新流水</button>
    </div>

    ${
      rc.loading
        ? '<div class="empty">正在读取召回流水...</div>'
        : rc.items.length === 0
          ? '<div class="empty">暂无召回流水记录（agy-recall-trace.jsonl）</div>'
          : rc.items
              .map(
                (r) => `
                <div class="recall-card">
                  <div class="record-meta">
                    <div class="record-tags">
                      <span class="pill ${r.outcome === 'injected' ? 'ok' : r.outcome === 'timeout' ? 'danger' : ''}">${esc(r.outcome)}</span>
                      <span class="pill">${r.durationMs}ms</span>
                      <span class="pill ${r.vectorsReady ? 'info' : ''}">${r.vectorsReady ? '向量+FTS' : '纯FTS'}</span>
                      <span class="record-id">conv:${esc(r.conv || '—')}</span>
                    </div>
                    <span class="record-id">${fmtTime(r.ts)}</span>
                  </div>
                  <div class="recall-query">${esc(recallSummary(r))}</div>
                  ${(r.items || [])
                    .map(
                      (it) => `
                      <div class="recall-hit ${it.id ? 'clickable' : ''}" ${it.id ? `data-action="open-record-detail" data-id="${esc(it.id)}"` : ''}>
                        <span class="pill">${esc(it.type)}</span>
                        ${it.scene ? `<span class="pill">${esc(it.scene)}</span>` : ''}
                        <span class="pill ok">${it.score}</span>
                        <span style="margin-left:4px;">${esc(it.preview || (it.version != null ? 'v' + it.version : '查看记忆'))}</span>
                      </div>`,
                    )
                    .join('')}
                </div>`,
              )
              .join('')
    }
  `;
}

function renderEmbeddingLiveHtml(emb) {
  const busyAction = state.settings.embedBusyAction;
  if (!emb) {
    return `
      <div class="section-head">
        <div>
          <h3 class="section-title">向量检索与本地模型 (Embedding)</h3>
          <p class="section-desc">暂未获取到向量引擎运行状态，可点击刷新重试或先调整下方下载源与远程配置。</p>
        </div>
        <button class="btn sm" data-action="embed-refresh" ${busyAction ? 'disabled' : ''}>刷新状态</button>
      </div>
    `;
  }

  const source = emb.source || 'off';
  const { effectiveRemote, effectiveLocal, isUnconfigured } = getEmbeddingModeFlags(emb);
  const l1 = emb.vectors?.l1 || null;
  const l0 = emb.vectors?.l0 || null;
  const applyBusy = Boolean(emb.apply?.busy);
  const reindex = emb.reindex || {};
  const reindexRunning = Boolean(reindex.running);
  const dlRunning = isDownloadActive(emb.download);
  const runtime = emb.runtime || null;
  const runtimeInstalling = runtime?.phase === 'installing';
  const disableOps = busyAction || applyBusy || runtimeInstalling;

  const sourcePill = effectiveLocal
    ? `<span class="pill ok">本地模型 · ${esc(emb.activeModel)}</span>`
    : effectiveRemote
      ? `<span class="pill info">远程向量${emb.remote?.model ? ` · ${esc(emb.remote.model)}` : ''}</span>`
      : isUnconfigured
        ? '<span class="pill warn">仅关键词（未配置向量）</span>'
        : source === 'local'
          ? '<span class="pill warn">本地模型（未选定）</span>'
          : '<span class="pill warn">仅关键词 (off)</span>';

  const coveragePills = [
    l1
      ? Number(l1.embedded) < 0
        ? '<span class="pill warn">L1 向量表未初始化</span>'
        : `<span class="pill">L1 已嵌入 ${Number(l1.embedded || 0).toLocaleString()} / ${Number(l1.total || 0).toLocaleString()}${
            l1.missing > 0 ? ` · 缺 ${Number(l1.missing).toLocaleString()}` : ''
          }</span>`
      : '',
    l0 && Number(l0.total || 0) > 0
      ? Number(l0.embedded) < 0
        ? '<span class="pill warn">L0 向量表未初始化</span>'
        : `<span class="pill">L0 已嵌入 ${Number(l0.embedded || 0).toLocaleString()} / ${Number(l0.total || 0).toLocaleString()}</span>`
      : '',
  ]
    .filter(Boolean)
    .join(' ');

  const statusStrips = [];

  if (emb.activeNote) {
    statusStrips.push(`
      <div class="embed-status-bar">
        <span class="pill info">状态</span>
        <span>${esc(emb.activeNote)}</span>
      </div>
    `);
  }

  if (emb.local?.state === 'loading') {
    statusStrips.push(`
      <div class="embed-status-bar">
        <span class="pill info">本地模型预热中</span>
        <span>正在加载本地向量模型${emb.activeModel ? `（${esc(emb.activeModel)}）` : ''}，期间自动以 FTS5 关键词检索兜底...</span>
      </div>
    `);
  }

  if (
    runtime &&
    (runtimeInstalling ||
      runtime.error ||
      (runtime.message && !['ready', 'idle', ''].includes(String(runtime.phase || '').toLowerCase())))
  ) {
    statusStrips.push(`
      <div class="embed-status-bar">
        <span class="pill ${runtime.error ? 'danger' : runtimeInstalling ? 'info' : 'warn'}">运行环境 · ${esc(runtime.phase || 'working')}</span>
        <span>${esc(runtime.error || runtime.message || '正在准备本地推理运行环境...')}</span>
        ${
          runtimeInstalling
            ? `<button class="btn danger sm" style="margin-left:auto;" data-action="embed-cancel-runtime" ${busyAction ? 'disabled' : ''}>取消安装</button>`
            : ''
        }
      </div>
    `);
  }

  if (emb.apply) {
    const applyPhase = String(emb.apply.phase || '').toLowerCase();
    const applyMsg = String(emb.apply.message || '').trim();
    const applyDoneWarning =
      !applyBusy &&
      applyPhase === 'done' &&
      Boolean(applyMsg) &&
      /失败|取消|待补齐|回退|降级|警告|异常|未能|超时|错误|error|warn|fail|fallback/i.test(applyMsg);
    if (applyDoneWarning) {
      statusStrips.push(`
        <div class="banner warn" style="margin-bottom: 10px;">
          <span class="banner-dot"></span>
          <div><strong>向量切换告警：</strong>${esc(applyMsg)}</div>
        </div>
      `);
    } else if (
      applyBusy ||
      (applyMsg && !['idle', 'ready', 'done', ''].includes(applyPhase))
    ) {
      statusStrips.push(`
        <div class="embed-status-bar">
          <span class="pill ${applyBusy ? 'info' : 'warn'}">${esc(emb.apply.phase || 'applying')}</span>
          <span>${esc(applyMsg || '正在切换向量模型...')}</span>
        </div>
      `);
    }
  }

  if (emb.local?.error) {
    statusStrips.push(`
      <div class="banner danger" style="margin-bottom: 10px;">
        <span class="banner-dot"></span>
        <div><strong>本地向量引擎异常：</strong>${esc(emb.local.error)}</div>
      </div>
    `);
  }

  if (reindexRunning) {
    const done = Number(reindex.l1Done || 0) + Number(reindex.l0Done || 0);
    const total = Number(reindex.l1Total || 0) + Number(reindex.l0Total || 0);
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    statusStrips.push(`
      <div class="embed-status-bar" style="display:block;">
        <div class="embed-progress-meta">
          <span><strong>向量重建中</strong> · L1 ${Number(reindex.l1Done || 0)}/${Number(reindex.l1Total || 0)}${
            Number(reindex.l0Total || 0) > 0
              ? ` · L0 ${Number(reindex.l0Done || 0)}/${Number(reindex.l0Total || 0)}`
              : ''
          } (${pct}%)</span>
          <button class="btn danger sm" data-action="embed-cancel-reindex" ${busyAction ? 'disabled' : ''}>取消重建</button>
        </div>
        <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
      </div>
    `);
  } else if (reindex.error) {
    statusStrips.push(`
      <div class="banner danger" style="margin-bottom: 10px;">
        <span class="banner-dot"></span>
        <div><strong>向量重建失败：</strong>${esc(reindex.error)}</div>
      </div>
    `);
  } else if (reindex.cancelled) {
    statusStrips.push(`
      <div class="embed-status-bar">
        <span class="pill warn">重建已取消</span>
        <span>上次向量重建任务已中断，可随时重新触发。</span>
      </div>
    `);
  }

  const models = Array.isArray(emb.models) ? emb.models : [];
  const modelsHtml =
    models.length === 0
      ? '<div class="empty" style="padding: 18px 12px;">暂无内置本地模型目录信息。</div>'
      : `<div class="embed-model-grid">
          ${models
            .map((m) => {
              const isActive = source === 'local' && emb.activeModel === m.id;
              const dl = emb.download && emb.download.modelId === m.id ? emb.download : null;
              const isDlThis = isDownloadActive(dl);
              const otherDl = dlRunning && !isDlThis;

              let statePill = '<span class="pill">未下载</span>';
              if (isActive) statePill = '<span class="pill ok">使用中</span>';
              else if (isDlThis) statePill = '<span class="pill info">下载中</span>';
              else if (m.state === 'downloaded') statePill = '<span class="pill info">已下载</span>';
              else if (m.state === 'partial') statePill = '<span class="pill warn">部分下载</span>';

              const sizeText =
                m.state === 'partial' && Number(m.bytesOnDisk || 0) > 0 && Number(m.totalBytes || 0) > 0
                  ? `${fmtBytes(m.bytesOnDisk)} / ${fmtBytes(m.totalBytes)}`
                  : m.totalBytes
                    ? fmtBytes(m.totalBytes)
                    : '';

              let progressHtml = '';
              if (isDlThis) {
                let recv = 0;
                let tot = 0;
                if (Number(dl.overallTotal || 0) > 0) {
                  tot = Number(dl.overallTotal);
                  recv = Number(dl.overallReceived || 0);
                } else if (Number(dl.totalBytes || 0) > 0) {
                  tot = Number(dl.totalBytes);
                  recv = Number(dl.totalReceived || 0);
                } else {
                  tot = Number(dl.fileTotal || 0);
                  recv = Number(dl.fileReceived || 0);
                }
                const pct = tot > 0 ? Math.min(100, Math.round((recv / tot) * 100)) : 0;
                const speed = fmtSpeed(dl.speedBps);
                const fileNote =
                  Number(dl.fileCount || 0) > 1
                    ? `文件 ${Math.min(Number(dl.fileCount), Math.max(1, Number(dl.fileIndex || 1)))}/${Number(dl.fileCount)} · `
                    : '';
                progressHtml = `
                  <div>
                    <div class="embed-progress-meta">
                      <span>${esc(fileNote)}${pct}% · ${esc(fmtBytes(recv))}${tot > 0 ? ` / ${esc(fmtBytes(tot))}` : ''}</span>
                      <span>${esc(speed || dl.phase || '下载中...')}</span>
                    </div>
                    <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
                  </div>
                `;
              } else if (dl?.error) {
                progressHtml = `<div class="kpi-meta" style="color: var(--danger);">下载失败：${esc(dl.error)}</div>`;
              }

              let actionsHtml = '';
              if (isDlThis) {
                actionsHtml = `<button class="btn danger sm" data-action="embed-cancel-download" ${busyAction ? 'disabled' : ''}>取消下载</button>`;
              } else if (isActive) {
                actionsHtml = `
                  ${
                    reindexRunning
                      ? `<button class="btn danger sm" data-action="embed-cancel-reindex" ${busyAction ? 'disabled' : ''}>取消重建</button>`
                      : `<button class="btn sm" data-action="embed-reindex" ${disableOps ? 'disabled' : ''}>重建向量</button>`
                  }
                  <button class="btn sm" data-action="embed-switch-off" ${disableOps ? 'disabled' : ''}>切回仅关键词(off)</button>
                `;
              } else if (m.state === 'downloaded') {
                actionsHtml = `
                  <button class="btn primary sm" data-action="embed-switch-local" data-model-id="${esc(m.id)}" ${disableOps ? 'disabled' : ''}>启用</button>
                  <button class="btn danger sm" data-action="open-delete-model-confirm" data-model-id="${esc(m.id)}" data-model-name="${esc(m.name || m.id)}" ${disableOps ? 'disabled' : ''}>删除</button>
                `;
              } else {
                actionsHtml = `
                  <button class="btn primary sm" data-action="embed-download" data-model-id="${esc(m.id)}" ${
                    disableOps || otherDl || emb.allowLocalModels === false ? 'disabled' : ''
                  }>${m.state === 'partial' ? '继续下载' : '下载'}</button>
                  ${
                    m.state === 'partial'
                      ? `<button class="btn danger sm" data-action="open-delete-model-confirm" data-model-id="${esc(m.id)}" data-model-name="${esc(m.name || m.id)}" ${
                          disableOps || otherDl ? 'disabled' : ''
                        }>清理缓存</button>`
                      : ''
                  }
                `;
              }

              return `
                <div class="embed-model-card ${isActive ? 'active' : ''}">
                  <div>
                    <div class="embed-model-head">
                      <div class="embed-model-name">${esc(m.name || m.id)}</div>
                      ${statePill}
                    </div>
                    <div class="record-tags" style="margin-top: 6px;">
                      ${m.dims ? `<span class="pill">${esc(m.dims)}d</span>` : ''}
                      ${sizeText ? `<span class="pill">${esc(sizeText)}</span>` : ''}
                      ${m.contextTokens ? `<span class="pill">${esc(m.contextTokens)} ctx</span>` : ''}
                      ${(m.tags || []).map((t) => `<span class="pill">${esc(t)}</span>`).join('')}
                    </div>
                    ${m.description ? `<div class="embed-model-desc">${esc(m.description)}</div>` : ''}
                  </div>
                  ${progressHtml}
                  <div class="embed-model-actions">
                    <span class="record-id">${esc(m.id)}</span>
                    <div class="row-gap">${actionsHtml}</div>
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>`;

  return `
    <div class="section-head">
      <div>
        <h3 class="section-title">向量检索与本地模型 (Embedding)</h3>
        <p class="section-desc" style="margin-top: 4px;">
          ${sourcePill} ${coveragePills}
        </p>
      </div>
      <div class="row-gap">
        ${
          effectiveRemote
            ? `${
                reindexRunning
                  ? `<button class="btn danger sm" data-action="embed-cancel-reindex" ${busyAction ? 'disabled' : ''}>取消重建</button>`
                  : `<button class="btn sm" data-action="embed-reindex" ${disableOps ? 'disabled' : ''}>重建向量</button>`
              }
              <button class="btn sm" data-action="embed-switch-off" ${disableOps ? 'disabled' : ''}>切回仅关键词(off)</button>`
            : ''
        }
        <button class="btn sm" data-action="embed-refresh" ${busyAction ? 'disabled' : ''}>刷新状态</button>
      </div>
    </div>

    ${
      (source === 'off' || isUnconfigured) && !dlRunning && !applyBusy
        ? `<div class="banner info" style="margin-bottom: 10px;">
             <span class="banner-dot"></span>
             <div>当前为纯 FTS5 关键词检索，下载任一内置本地模型即可开启语义混合召回（或在下方配置远程 OpenAI 兼容 Embedding API）。</div>
           </div>`
        : ''
    }

    ${statusStrips.join('')}
    ${
      emb.allowLocalModels === false
        ? `<div class="kpi-meta" style="margin-bottom: 8px;">已关闭本地模型开关（allowLocalModels = false），可在下方「下载源与远程配置」中重新开启。</div>`
        : ''
    }
    ${modelsHtml}
  `;
}

function renderSettingsTab() {
  const d = state.settings.draft;
  if (!d) return '<div class="empty">正在加载配置...</div>';
  const log = state.settings.log;
  const embCfg = d.embedding || {
    mirror: 'https://hf-mirror.com',
    proxy: '',
    allowLocalModels: true,
    remote: { enabled: false, baseURL: '', model: '', dimensions: '', inputType: '', hasApiKey: false, apiKeyMask: '' },
  };
  const remCfg = embCfg.remote || {};
  const embState = state.settings.embedding;
  const { effectiveRemote } = getEmbeddingModeFlags(embState);
  const embBusy =
    state.settings.embedBusyAction ||
    Boolean(embState?.apply?.busy) ||
    embState?.runtime?.phase === 'installing';

  return `
    <div class="settings-grid">
      <div class="card">
        <h3 class="section-title" style="margin-bottom: 10px;">召回与工作模式（热生效）</h3>
        <div class="field">
          <label>记忆工作档位 (mode)</label>
          <select class="select" id="cfg-mode">
            <option value="auto" ${d.mode === 'auto' ? 'selected' : ''}>auto（双域自动判定，推荐）</option>
            <option value="work" ${d.mode === 'work' ? 'selected' : ''}>work（仅工作记忆）</option>
            <option value="chat" ${d.mode === 'chat' ? 'selected' : ''}>chat（仅个人记忆）</option>
            <option value="off" ${d.mode === 'off' ? 'selected' : ''}>off（全局静音停用）</option>
          </select>
        </div>

        <div class="field-row">
          <div>
            <div>启用自动召回 (recall.enabled)</div>
            <div class="field-help">每轮用户提问前无感注入相关 L1/L2</div>
          </div>
          <input type="checkbox" id="cfg-recall-enabled" ${d.recall.enabled ? 'checked' : ''} />
        </div>

        <div class="field-row">
          <div>
            <div>注入 L3 用户画像 (includePersona)</div>
            <div class="field-help">新会话注入 persona-work / persona-chat</div>
          </div>
          <input type="checkbox" id="cfg-include-persona" ${d.recall.includePersona ? 'checked' : ''} />
        </div>

        <div class="field-row" style="margin-bottom: 10px;">
          <div>
            <div>注入 L2 场景导航 (includeSceneNav)</div>
            <div class="field-help">提供场景索引以便按需 memory_read_scene</div>
          </div>
          <input type="checkbox" id="cfg-include-nav" ${d.recall.includeSceneNav ? 'checked' : ''} />
        </div>

        <div class="num-grid">
          <div class="field">
            <label>最大召回条数 (1-20)</label>
            <input class="input" type="number" id="cfg-max-results" min="1" max="20" value="${d.recall.maxResults}" />
          </div>
          <div class="field">
            <label>相似度阈值 (0-1)</label>
            <input class="input" type="number" step="0.05" id="cfg-score-threshold" min="0" max="1" value="${d.recall.scoreThreshold}" />
          </div>
          <div class="field">
            <label>总字符预算</label>
            <input class="input" type="number" id="cfg-total-chars" min="500" max="20000" value="${d.recall.maxTotalRecallChars}" />
          </div>
          <div class="field">
            <label>召回超时上限 (ms)</label>
            <input class="input" type="number" id="cfg-recall-timeout" min="300" max="5000" value="${d.recall.timeoutMs}" />
          </div>
        </div>
      </div>

      <div class="card">
        <h3 class="section-title" style="margin-bottom: 10px;">后台蒸馏后端（热生效）</h3>

        <div class="field-row" style="margin-bottom: 10px;">
          <div>
            <div>启用后台自动蒸馏 (distill.enabled)</div>
            <div class="field-help">关闭即为纯只读模式，可与 DSH 安全同开</div>
          </div>
          <input type="checkbox" id="cfg-distill-enabled" ${d.distill.enabled ? 'checked' : ''} />
        </div>

        <div class="field">
          <label>蒸馏模型通道 (distill.backend)</label>
          <select class="select" id="cfg-backend">
            <option value="agy-cli" ${d.distill.backend === 'agy-cli' ? 'selected' : ''}>agy-cli（直接用 Antigravity 订阅额度）</option>
            <option value="direct" ${d.distill.backend === 'direct' ? 'selected' : ''}>direct（OpenAI 兼容 API，如 DeepSeek API）</option>
          </select>
        </div>

        ${
          d.distill.backend === 'agy-cli'
            ? `<div class="num-grid">
                 <div class="field">
                   <label>CLI 模型 ID</label>
                   <input class="input" type="text" id="cfg-agy-model" value="${esc(d.distill.agyCli.model)}" />
                 </div>
                 <div class="field">
                   <label>思考档位 (effort)</label>
                   <select class="select" id="cfg-agy-effort">
                     ${['none', 'low', 'medium', 'high']
                       .map((e) => `<option value="${e}" ${d.distill.agyCli.effort === e ? 'selected' : ''}>${e}</option>`)
                       .join('')}
                   </select>
                 </div>
               </div>
               <div class="field">
                 <label>CLI 可执行路径 (distill.agyCli.bin)</label>
                 <input class="input mono" type="text" id="cfg-agy-bin" value="${esc(d.distill.agyCli.bin || '')}" placeholder="留空自动探测 PATH / 默认路径" />
               </div>`
            : `<div class="field">
                 <label>OpenAI 兼容 Base URL</label>
                 <input class="input" type="text" id="cfg-direct-url" value="${esc(d.distill.direct.baseURL)}" placeholder="https://api.deepseek.com/v1" />
               </div>
               <div class="num-grid">
                 <div class="field">
                   <label>模型名称</label>
                   <input class="input" type="text" id="cfg-direct-model" value="${esc(d.distill.direct.model)}" placeholder="deepseek-chat" />
                 </div>
                 <div class="field">
                   <label>API Key ${d.distill.direct.hasApiKey ? `<span class="pill ok">已配置 ${esc(d.distill.direct.apiKeyMask)}</span>` : '<span class="pill warn">未配置</span>'}</label>
                   <input class="input" type="password" id="cfg-direct-key" value="${esc(state.settings.apiKeyInput)}" placeholder="${d.distill.direct.hasApiKey ? '留空则保留当前密钥' : '输入 sk-...'}" />
                 </div>
               </div>`
        }

        <div class="num-grid">
          <div class="field">
            <label>攒批触发消息数</label>
            <input class="input" type="number" id="cfg-min-msgs" min="1" max="50" value="${d.distill.minMessages}" />
          </div>
          <div class="field">
            <label>闲置兜底秒数</label>
            <input class="input" type="number" id="cfg-idle-sec" min="0" max="3600" value="${d.distill.idleSeconds}" />
          </div>
        </div>

        <div class="row-gap" style="justify-content: flex-end; margin-top: 12px;">
          <button class="btn" data-action="reload-settings">重置</button>
          <button class="btn primary" data-action="save-settings" ${state.settings.saving ? 'disabled' : ''}>${state.settings.saving ? '保存中...' : '保存并热生效'}</button>
        </div>
      </div>
    </div>

    <div class="card" style="margin-bottom: 16px;">
      <div id="embed-live-slot">${renderEmbeddingLiveHtml(embState)}</div>

      <details id="embed-advanced-details" class="embed-advanced" ${state.settings.embedAdvancedOpen ? 'open' : ''}>
        <summary>下载源、代理与远程 Embedding 配置</summary>

        <div class="field-row" style="margin-bottom: 10px;">
          <div>
            <div>允许本地模型下载与推理 (allowLocalModels)</div>
            <div class="field-help">关闭后禁用内置本地模型下载，可纯走远程 Embedding 或 FTS5</div>
          </div>
          <input type="checkbox" id="cfg-embed-allow-local" ${embCfg.allowLocalModels !== false ? 'checked' : ''} />
        </div>

        <div class="num-grid">
          <div class="field">
            <label>模型下载镜像 (embedding.mirror)</label>
            <input class="input mono" type="text" id="cfg-embed-mirror" value="${esc(embCfg.mirror || '')}" placeholder="https://hf-mirror.com" />
            <div class="embed-preset-row">
              <button type="button" class="btn sm" data-action="embed-set-mirror" data-mirror="https://hf-mirror.com">HF-Mirror（国内推荐）</button>
              <button type="button" class="btn sm" data-action="embed-set-mirror" data-mirror="https://huggingface.co">Hugging Face 官方</button>
            </div>
          </div>
          <div class="field">
            <label>下载代理 (embedding.proxy)</label>
            <input class="input mono" type="text" id="cfg-embed-proxy" value="${esc(embCfg.proxy || '')}" placeholder="留空自动探测 / none 直连 / http://127.0.0.1:8080" />
            <div class="field-help" style="margin-top: 6px;">空串自动读取系统代理；填 <code>none</code> 强制直连</div>
          </div>
        </div>

        <div class="embed-sub-title">远程 Embedding API（OpenAI 兼容）</div>

        <div class="field-row" style="margin-bottom: 10px;">
          <div>
            <div>启用远程 Embedding (embedding.remote.enabled)</div>
            <div class="field-help">配齐下方端点、模型与维度后可一键切换为远程向量检索（自托管免密钥端点可留空 API Key）</div>
          </div>
          <input type="checkbox" id="cfg-embed-remote-enabled" ${remCfg.enabled ? 'checked' : ''} />
        </div>

        <div class="num-grid">
          <div class="field">
            <label>Base URL</label>
            <input class="input mono" type="text" id="cfg-embed-remote-url" value="${esc(remCfg.baseURL || '')}" placeholder="https://api.openai.com/v1" />
          </div>
          <div class="field">
            <label>模型名称 (model)</label>
            <input class="input mono" type="text" id="cfg-embed-remote-model" value="${esc(remCfg.model || '')}" placeholder="text-embedding-3-small" />
          </div>
          <div class="field">
            <label>向量维度 (dimensions，远程必填，如 1536 / 1024)</label>
            <input class="input" type="number" id="cfg-embed-remote-dims" min="1" max="8192" value="${
              remCfg.dimensions > 0 ? esc(remCfg.dimensions) : ''
            }" placeholder="如 1536 / 1024" />
          </div>
          <div class="field">
            <label>Input Type（可选）</label>
            <select class="select" id="cfg-embed-remote-input-type">
              <option value="" ${!remCfg.inputType ? 'selected' : ''}>默认（不发送）</option>
              <option value="query" ${remCfg.inputType === 'query' ? 'selected' : ''}>query</option>
              <option value="document" ${remCfg.inputType === 'document' ? 'selected' : ''}>document</option>
            </select>
          </div>
        </div>

        <div class="field">
          <label>API Key ${
            remCfg.hasApiKey
              ? `<span class="pill ok">已配置 ${esc(remCfg.apiKeyMask || '***')}</span>`
              : '<span class="pill warn">未配置</span>'
          }</label>
          <input class="input" type="password" id="cfg-embed-remote-key" value="${esc(state.settings.embedApiKeyInput)}" placeholder="${
            remCfg.hasApiKey ? '留空则保留当前密钥' : '输入 sk-...（自托管免密钥可留空）'
          }" />
        </div>

        <div class="row-gap" style="justify-content: flex-end; margin-top: 10px;">
          <button class="btn" id="btn-save-embed-cfg" data-action="save-embed-config" ${state.settings.saving || embBusy ? 'disabled' : ''}>${
            state.settings.saving ? '保存中...' : '保存向量配置'
          }</button>
          <button class="btn primary" id="btn-switch-embed-remote" data-action="embed-switch-remote" ${state.settings.saving || embBusy ? 'disabled' : ''}>${
            effectiveRemote ? '应用并保持远程向量' : '保存并切换为远程向量'
          }</button>
        </div>
      </details>
    </div>

    <div class="card">
      <div class="section-head">
        <div>
          <h3 class="section-title">运行日志尾读（已脱敏）</h3>
          <p class="section-desc">显示最近 ${log.lines.length} 行（读取 ${(log.bytesRead / 1024).toFixed(1)} KB / 总计 ${(log.totalBytes / 1024).toFixed(1)} KB）</p>
        </div>
        <button class="btn sm" data-action="refresh-log">刷新日志</button>
      </div>
      <div class="log-box">${log.lines.length > 0 ? esc(log.lines.join('\n')) : '暂无日志输出'}</div>
    </div>
  `;
}

function renderModal() {
  if (!state.modal) return '';
  const st = state.overview?.status;
  const backend = st?.distill?.backend || 'agy-cli';
  const model = st?.distill?.model || 'gemini-4-hydrogen-low';

  if (state.modal.kind === 'confirm-ruminate') {
    return `
      <div class="modal-backdrop" data-action="backdrop-close">
        <div class="modal">
          <h3>确认启动 L2/L3 反刍刷新？</h3>
          <p class="section-desc" style="line-height: 1.65;">
            将扫描待蒸馏切片并对 <strong>chat / work</strong> 双域执行 L2 场景整合与 L3 画像刷新。<br/>
            当前后端：<span class="pill info">${esc(backend)}</span> <span class="pill">${esc(model)}</span><br/>
            ${
              backend === 'agy-cli'
                ? '⚠️ 当前走 Antigravity 订阅额度，完整刷新约需 1–3 分钟并消耗数次模型额度；运行期间可随时取消。'
                : '将使用 direct API 端点执行，运行期间可随时取消。'
            }
          </p>
          <div class="modal-actions">
            <button class="btn" data-action="close-modal">取消</button>
            <button class="btn primary" data-action="confirm-ruminate">确认开始</button>
          </div>
        </div>
      </div>`;
  }

  if (state.modal.kind === 'confirm-distill') {
    return `
      <div class="modal-backdrop" data-action="backdrop-close">
        <div class="modal">
          <h3>立即触发待蒸馏切片落袋？</h3>
          <p class="section-desc">
            当前待处理切片：<strong>${st?.distill?.pendingCount ?? 0}</strong> 条，使用 <strong>${esc(backend)} / ${esc(model)}</strong> 在后台异步执行。
          </p>
          <div class="modal-actions">
            <button class="btn" data-action="close-modal">取消</button>
            <button class="btn primary" data-action="confirm-distill">立即执行</button>
          </div>
        </div>
      </div>`;
  }

  if (state.modal.kind === 'confirm-delete-soul') {
    return `
      <div class="modal-backdrop" data-action="backdrop-close">
        <div class="modal">
          <h3>确认删除角色卡？</h3>
          <p class="section-desc" style="line-height: 1.65;">
            即将删除角色卡 <strong>${esc(state.modal.cardName)}</strong>（<code>${esc(state.modal.cardId)}</code>）。<br/>
            该操作会同时移除其专属关系备注（Relationship Notes）并清理相关全局、工作区与对话绑定；删除前系统会自动备份原文件。
          </p>
          <div class="modal-actions">
            <button class="btn" data-action="close-modal">取消</button>
            <button class="btn danger" data-action="confirm-delete-soul" data-id="${esc(state.modal.cardId)}">确认删除</button>
          </div>
        </div>
      </div>`;
  }

  if (state.modal.kind === 'confirm-delete-model') {
    return `
      <div class="modal-backdrop" data-action="backdrop-close">
        <div class="modal">
          <h3>确认删除本地模型文件？</h3>
          <p class="section-desc" style="line-height: 1.65;">
            即将删除本地模型 <strong>${esc(state.modal.modelName)}</strong>（<code>${esc(state.modal.modelId)}</code>）的已下载权重文件以释放磁盘空间。<br/>
            不会删除已保存的记忆记录；后续可随时重新下载。
          </p>
          <div class="modal-actions">
            <button class="btn" data-action="close-modal">取消</button>
            <button class="btn danger" data-action="confirm-delete-model" data-model-id="${esc(state.modal.modelId)}">确认删除</button>
          </div>
        </div>
      </div>`;
  }

  if (state.modal.kind === 'add-record') {
    return `
      <div class="modal-backdrop" data-action="backdrop-close">
        <div class="modal">
          <h3>手动新增 L1 记忆</h3>
          <div class="field">
            <label>记忆正文</label>
            <textarea class="textarea" id="add-content" placeholder="输入清晰、持久的事实、偏好或决策结论..."></textarea>
          </div>
          <div class="num-grid">
            <div class="field">
              <label>记忆类型 (type)</label>
              <select class="select" id="add-type">
                <option value="work_fact">work_fact（工作事实）</option>
                <option value="work_method">work_method（工作方法）</option>
                <option value="work_task">work_task（进行中任务）</option>
                <option value="persona">persona（个人偏好/画像）</option>
                <option value="instruction">instruction（长期规则）</option>
                <option value="episodic">episodic（个人事件）</option>
              </select>
            </div>
            <div class="field">
              <label>场景标签 (scene_name)</label>
              <input class="input" id="add-scene" value="Antigravity" />
            </div>
          </div>
          <div class="modal-actions">
            <button class="btn" data-action="close-modal">取消</button>
            <button class="btn primary" data-action="submit-add-record">写入记忆库</button>
          </div>
        </div>
      </div>`;
  }

  if (state.modal.kind === 'record-detail') {
    const rec = state.modal.record;
    return `
      <div class="modal-backdrop" data-action="backdrop-close">
        <div class="modal wide">
          <h3>L1 记忆详情</h3>
          ${
            state.modal.loading || !rec
              ? '<div class="empty">正在读取记忆记录...</div>'
              : `
                <div class="record-tags">
                  <span class="pill ${rec.family === 'work' ? 'info' : 'ok'}">${esc(rec.family)}</span>
                  <span class="pill">${esc(rec.type)}</span>
                  ${rec.hall ? `<span class="pill">${esc(hallLabel(rec.hall))}</span>` : ''}
                  ${rec.scene_name ? `<span class="pill">${esc(rec.scene_name)}</span>` : ''}
                  ${rec.retired ? `<span class="pill warn">已退场: ${esc(rec.retiredReason || 'superseded')}</span>` : '<span class="pill ok">活跃</span>'}
                </div>
                <div class="detail-content-box">${esc(rec.content)}</div>
                <div class="detail-meta-grid">
                  <div>记录 ID：<strong>${esc(rec.id)}</strong></div>
                  <div>优先级 / 版本：<strong>P${rec.priority} / v${rec.version}</strong></div>
                  <div>创建时间：<strong>${fmtTime(rec.createdAt)}</strong></div>
                  <div>更新时间：<strong>${fmtTime(rec.updatedAt)}</strong></div>
                  ${rec.retiredAt ? `<div>退场时间：<strong>${fmtTime(rec.retiredAt)}</strong></div>` : ''}
                  ${(rec.tags || []).length > 0 ? `<div>标签：<strong>${esc(rec.tags.join(', '))}</strong></div>` : ''}
                </div>
                <div class="modal-actions">
                  <button class="btn" data-action="copy-record-detail">复制正文</button>
                  ${
                    rec.retired
                      ? `<button class="btn primary" data-action="modal-restore-one" data-revision="${esc(rec.revision || '')}" data-id="${esc(rec.id)}">一键恢复</button>`
                      : `<button class="btn danger" data-action="modal-retire-one" data-revision="${esc(rec.revision || '')}" data-id="${esc(rec.id)}">移入回收站</button>`
                  }
                  <button class="btn" data-action="close-modal">关闭</button>
                </div>`
          }
        </div>
      </div>`;
  }

  return '';
}

function renderModalSlot() {
  const slot = document.getElementById('modal-root');
  if (slot) {
    slot.innerHTML = renderModal();
  } else {
    render();
  }
}

function renderToast() {
  const host = document.getElementById('toast-root');
  if (!host) return;
  host.innerHTML = state.toast
    ? `<div class="toast ${state.toast.isError ? 'error' : ''}">${esc(state.toast.msg)}</div>`
    : '';
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;

  const tabs = [
    ['overview', '概览与控制'],
    ['sessions', '会话检索'],
    ['soul', '灵魂人设'],
    ['graph', '图谱星海'],
    ['records', '记忆库'],
    ['scenes', '场景与画像'],
    ['recalls', '召回追踪'],
    ['settings', '设置与日志'],
  ];

  let bodyHtml = '';
  if (state.tab === 'overview') bodyHtml = renderOverviewTab();
  else if (state.tab === 'sessions') bodyHtml = renderSessionsTab(state.sessions);
  else if (state.tab === 'soul') bodyHtml = renderSoulTab(state.soul);
  else if (state.tab === 'graph') bodyHtml = renderGraphTab();
  else if (state.tab === 'records') bodyHtml = renderRecordsTab();
  else if (state.tab === 'scenes') bodyHtml = renderScenesTab();
  else if (state.tab === 'recalls') bodyHtml = renderRecallsTab();
  else if (state.tab === 'settings') bodyHtml = renderSettingsTab();

  root.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="brand-row">
          <span class="brand-icon">PM</span>
          <div>
            <div class="brand-title">Prime Memory</div>
            <div class="brand-sub">共享分层记忆工作台 · L0–L3</div>
          </div>
        </div>
        <nav class="tabs">
          ${tabs
            .map(
              ([id, label]) =>
                `<button class="tab-btn ${state.tab === id ? 'active' : ''}" data-action="tab" data-tab="${id}">${label}</button>`,
            )
            .join('')}
        </nav>
      </header>
      <main class="main">${bodyHtml}</main>
    </div>
    <div id="modal-root">${renderModal()}</div>
    <div id="toast-root"></div>
  `;
  renderToast();

  if (state.tab === 'graph') {
    mountGraphCanvas();
  }
}

// ── Settings Draft Sync ────────────────────────────────────────────────────

function syncSettingsFromDom() {
  const d = state.settings.draft;
  if (!d) return;
  const val = (id) => document.getElementById(id)?.value;
  const chk = (id) => Boolean(document.getElementById(id)?.checked);

  if (document.getElementById('cfg-mode')) d.mode = val('cfg-mode');
  if (document.getElementById('cfg-recall-enabled')) d.recall.enabled = chk('cfg-recall-enabled');
  if (document.getElementById('cfg-include-persona')) d.recall.includePersona = chk('cfg-include-persona');
  if (document.getElementById('cfg-include-nav')) d.recall.includeSceneNav = chk('cfg-include-nav');
  if (document.getElementById('cfg-max-results')) d.recall.maxResults = Number(val('cfg-max-results'));
  if (document.getElementById('cfg-score-threshold')) d.recall.scoreThreshold = Number(val('cfg-score-threshold'));
  if (document.getElementById('cfg-total-chars')) d.recall.maxTotalRecallChars = Number(val('cfg-total-chars'));
  if (document.getElementById('cfg-recall-timeout')) d.recall.timeoutMs = Number(val('cfg-recall-timeout'));

  if (document.getElementById('cfg-distill-enabled')) d.distill.enabled = chk('cfg-distill-enabled');
  if (document.getElementById('cfg-backend')) d.distill.backend = val('cfg-backend');
  if (document.getElementById('cfg-agy-model')) d.distill.agyCli.model = val('cfg-agy-model');
  if (document.getElementById('cfg-agy-effort')) d.distill.agyCli.effort = val('cfg-agy-effort');
  if (document.getElementById('cfg-agy-bin')) d.distill.agyCli.bin = val('cfg-agy-bin').trim();
  if (document.getElementById('cfg-direct-url')) d.distill.direct.baseURL = val('cfg-direct-url');
  if (document.getElementById('cfg-direct-model')) d.distill.direct.model = val('cfg-direct-model');
  if (document.getElementById('cfg-direct-key')) state.settings.apiKeyInput = val('cfg-direct-key');
  if (document.getElementById('cfg-min-msgs')) d.distill.minMessages = Number(val('cfg-min-msgs'));
  if (document.getElementById('cfg-idle-sec')) d.distill.idleSeconds = Number(val('cfg-idle-sec'));

  if (d.embedding) {
    if (document.getElementById('cfg-embed-allow-local')) {
      d.embedding.allowLocalModels = chk('cfg-embed-allow-local');
    }
    if (document.getElementById('cfg-embed-mirror')) {
      d.embedding.mirror = val('cfg-embed-mirror');
    }
    if (document.getElementById('cfg-embed-proxy')) {
      d.embedding.proxy = val('cfg-embed-proxy');
    }
    if (d.embedding.remote) {
      if (document.getElementById('cfg-embed-remote-enabled')) {
        d.embedding.remote.enabled = chk('cfg-embed-remote-enabled');
      }
      if (document.getElementById('cfg-embed-remote-url')) {
        d.embedding.remote.baseURL = val('cfg-embed-remote-url');
      }
      if (document.getElementById('cfg-embed-remote-model')) {
        d.embedding.remote.model = val('cfg-embed-remote-model');
      }
      if (document.getElementById('cfg-embed-remote-dims')) {
        const raw = val('cfg-embed-remote-dims').trim();
        d.embedding.remote.dimensions = raw === '' ? '' : Number(raw);
      }
      if (document.getElementById('cfg-embed-remote-input-type')) {
        d.embedding.remote.inputType = val('cfg-embed-remote-input-type');
      }
      if (document.getElementById('cfg-embed-remote-key')) {
        state.settings.embedApiKeyInput = val('cfg-embed-remote-key');
      }
    }
  }
}

function buildEmbeddingPatch(d) {
  const emb = d?.embedding || {};
  const rem = emb.remote || {};
  const dimsRaw = rem.dimensions;
  const dimsNum = dimsRaw === '' || dimsRaw === null || dimsRaw === undefined ? NaN : Number(dimsRaw);
  return {
    mirror: String(emb.mirror || '').trim(),
    proxy: String(emb.proxy || '').trim(),
    allowLocalModels: emb.allowLocalModels !== false,
    remote: {
      enabled: Boolean(rem.enabled),
      baseURL: String(rem.baseURL || '').trim(),
      apiKey: state.settings.embedApiKeyInput.trim() || '__UNCHANGED__',
      model: String(rem.model || '').trim(),
      dimensions: Number.isFinite(dimsNum) && dimsNum > 0 ? Math.floor(dimsNum) : 0,
      inputType: String(rem.inputType || '').trim(),
    },
  };
}

function syncSoulEditorFromDom() {
  const ed = state.soul.editor;
  if (!ed) return;
  const nameEl = document.getElementById('soul-ed-name');
  if (!nameEl) return;
  ed.name = nameEl.value;
  const idEl = document.getElementById('soul-ed-id');
  if (idEl && ed.isNew) ed.id = idEl.value;
  const taglineEl = document.getElementById('soul-ed-tagline');
  if (taglineEl) ed.tagline = taglineEl.value;
  const catEl = document.getElementById('soul-ed-category');
  if (catEl) ed.category = catEl.value;
  const anchorEl = document.getElementById('soul-ed-anchor');
  if (anchorEl) ed.anchor = anchorEl.value;
  const tagsEl = document.getElementById('soul-ed-tags');
  if (tagsEl) {
    ed.tags = tagsEl.value
      .split(/[,，]/)
      .map((t) => t.trim())
      .filter(Boolean);
  }
  const bodyEl = document.getElementById('soul-ed-body');
  if (bodyEl) ed.body = bodyEl.value;
  const pairEl = document.getElementById('soul-ed-pair');
  if (pairEl) ed.pairNote = pairEl.value;
}

function syncSoulCfgFromDom() {
  const enabledEl = document.getElementById('soul-cfg-enabled');
  if (!enabledEl) return;
  if (!state.soul.cfgDraft) {
    state.soul.cfgDraft = structuredClone(state.soul.data?.config || {});
  }
  const d = state.soul.cfgDraft;
  d.enabled = Boolean(enabledEl.checked);
  const compactEl = document.getElementById('soul-cfg-compact');
  if (compactEl) d.reinjectOnCompact = Boolean(compactEl.checked);
  const temporalEl = document.getElementById('soul-cfg-temporal');
  if (temporalEl) d.temporalAwareness = Boolean(temporalEl.checked);
  const subagentsEl = document.getElementById('soul-cfg-subagents');
  if (subagentsEl) d.applyToSubagents = Boolean(subagentsEl.checked);
  const badgeEl = document.getElementById('soul-cfg-badge');
  if (badgeEl) d.chatBadgeStyle = badgeEl.checked ? 'inline_badge' : 'none';
  const userEl = document.getElementById('soul-cfg-username');
  if (userEl) d.userName = userEl.value;
  const anchorEl = document.getElementById('soul-cfg-anchor');
  if (anchorEl) d.periodicAnchorTurns = anchorEl.value === '' ? '' : Number(anchorEl.value);
  const reunionEl = document.getElementById('soul-cfg-reunion');
  if (reunionEl) d.reunionGapMinutes = reunionEl.value === '' ? '' : Number(reunionEl.value);
}

function handleSoulCardFilterUpdate(target) {
  const start = target.selectionStart;
  const end = target.selectionEnd;
  syncSoulEditorFromDom();
  state.soul.cardFilter = target.value;
  render();
  const el = document.getElementById('soul-card-filter');
  if (el) {
    el.focus();
    if (typeof start === 'number' && typeof end === 'number') {
      el.setSelectionRange(start, end);
    }
  }
}

// ── Event Delegation ───────────────────────────────────────────────────────

document.addEventListener('click', async (ev) => {
  const el = ev.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;

  if (action === 'backdrop-close') {
    if (ev.target === el) {
      state.modal = null;
      renderModalSlot();
    }
    return;
  }

  if (action === 'tab') {
    if (state.tab === 'soul') {
      syncSoulEditorFromDom();
      syncSoulCfgFromDom();
    }
    await switchTab(el.dataset.tab);
  } else if (action === 'sess-search-run') {
    const qEl = document.getElementById('session-search-input');
    if (qEl) state.sessions.query = qEl.value;
    await searchSessionsUi();
  } else if (action === 'sess-source') {
    state.sessions.source = el.dataset.val || 'all';
    await searchSessionsUi();
  } else if (action === 'sess-sync' || action === 'sess-rebuild') {
    await triggerSessionsReindex(action === 'sess-rebuild');
  } else if (action === 'sess-open') {
    ev.stopPropagation();
    const sid = el.dataset.id;
    const turn = el.dataset.turn !== undefined && el.dataset.turn !== '' ? Number(el.dataset.turn) : undefined;
    if (sid) await openSessionReader(sid, turn);
  } else if (action === 'sess-page-prev' || action === 'sess-page-next') {
    const rd = state.sessions.reader;
    if (rd && rd.sessionId) {
      const pageSize = 7;
      if (action === 'sess-page-prev') {
        const curStart = Number.isFinite(rd.sliceStart) ? rd.sliceStart : 0;
        if (curStart <= 0) return;
        const nextOffset = Math.max(0, curStart - pageSize);
        await openSessionReader(rd.sessionId, { offset: nextOffset, limitTurns: pageSize });
      } else {
        const curEnd = Number.isFinite(rd.sliceEnd) ? rd.sliceEnd : (rd.turns?.length || 0);
        if (Number.isFinite(rd.totalTurns) && curEnd >= rd.totalTurns) return;
        await openSessionReader(rd.sessionId, { offset: curEnd, limitTurns: pageSize });
      }
    }
  } else if (action === 'sess-copy-cite' || action === 'sess-copy-link') {
    const rd = state.sessions.reader;
    const text = action === 'sess-copy-link' ? rd?.link : rd?.citationBlock;
    if (text) {
      try {
        await navigator.clipboard.writeText(text);
        showToast(action === 'sess-copy-link' ? '已复制会话链接' : '已复制历史引用片段');
      } catch {
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        showToast(action === 'sess-copy-link' ? '已复制会话链接' : '已复制历史引用片段');
      }
    }
  } else if (action === 'goto-soul') {
    await switchTab('soul');
  } else if (action === 'soul-subtab') {
    syncSoulEditorFromDom();
    syncSoulCfgFromDom();
    state.soul.subtab = el.dataset.val;
    render();
    if (state.soul.subtab === 'market' && !state.soul.market.catalog) {
      await loadSoulMarket(false);
    }
  } else if (action === 'soul-bind-global') {
    syncSoulCfgFromDom();
    const val = document.getElementById('soul-global-select')?.value;
    try {
      await callServer('app_soul_set_binding', {
        scope: 'global',
        characterId: val || '__none__',
      });
      showToast('已更新全局默认角色');
      await loadSoulState();
    } catch (err) {
      showToast(`保存失败: ${err.message}`, true);
    }
  } else if (action === 'soul-bind-ws') {
    syncSoulCfgFromDom();
    const ws = document.getElementById('soul-ws-input')?.value?.trim() || '';
    const val = document.getElementById('soul-ws-card-select')?.value;
    if (!ws) {
      showToast('请先输入或选择工作区路径', true);
      return;
    }
    state.soul.stageWorkspace = ws;
    try {
      await callServer('app_soul_set_binding', {
        scope: 'workspace',
        workspacePath: ws,
        characterId: val || '__inherit__',
      });
      showToast('已更新工作区人设覆盖');
      await loadSoulState();
    } catch (err) {
      showToast(`保存失败: ${err.message}`, true);
    }
  } else if (action === 'soul-clear-ws') {
    syncSoulCfgFromDom();
    try {
      await callServer('app_soul_set_binding', {
        scope: 'workspace',
        workspacePath: el.dataset.ws,
        characterId: '__inherit__',
      });
      showToast('已恢复工作区继承上级');
      await loadSoulState();
    } catch (err) {
      showToast(`操作失败: ${err.message}`, true);
    }
  } else if (action === 'soul-bind-conv') {
    syncSoulCfgFromDom();
    const convId = document.getElementById('soul-conv-select')?.value || state.soul.stageConversation;
    const val = document.getElementById('soul-conv-card-select')?.value;
    if (!convId) return;
    try {
      await callServer('app_soul_set_binding', {
        scope: 'conversation',
        conversationId: convId,
        characterId: val || '__inherit__',
      });
      showToast('已更新该对话人设覆盖（下条消息生效）');
      await loadSoulState();
    } catch (err) {
      showToast(`操作失败: ${err.message}`, true);
    }
  } else if (action === 'soul-toggle-pause') {
    syncSoulCfgFromDom();
    const convId = document.getElementById('soul-conv-select')?.value || state.soul.stageConversation;
    if (!convId) return;
    const paused = el.dataset.paused === '1';
    try {
      await callServer('app_soul_set_binding', {
        scope: 'conversation',
        conversationId: convId,
        paused,
      });
      showToast(paused ? '已暂停该对话人设 (OOC)' : '已恢复该对话人设');
      await loadSoulState();
    } catch (err) {
      showToast(`操作失败: ${err.message}`, true);
    }
  } else if (action === 'soul-reanchor') {
    syncSoulCfgFromDom();
    const convId = document.getElementById('soul-conv-select')?.value || state.soul.stageConversation;
    if (!convId) return;
    try {
      await callServer('app_soul_set_binding', {
        scope: 'conversation',
        conversationId: convId,
        reanchor: true,
      });
      showToast('已标记重锚，下一条消息将静默重新注入完整人设');
      await loadSoulState();
    } catch (err) {
      showToast(`重锚失败: ${err.message}`, true);
    }
  } else if (action === 'soul-refresh-preview') {
    syncSoulCfgFromDom();
    state.soul.stageWorkspace = document.getElementById('soul-ws-input')?.value?.trim() || '';
    state.soul.stageConversation = document.getElementById('soul-conv-select')?.value || '';
    state.soul.previewOpen = true;
    await loadSoulPreview();
  } else if (action === 'soul-save-cfg') {
    syncSoulCfgFromDom();
    const d = state.soul.cfgDraft || {};
    try {
      const anchorVal = d.periodicAnchorTurns === '' || d.periodicAnchorTurns === undefined ? 12 : Number(d.periodicAnchorTurns);
      const reunionVal = d.reunionGapMinutes === '' || d.reunionGapMinutes === undefined ? 240 : Number(d.reunionGapMinutes);
      const patch = {
        soul: {
          enabled: d.enabled !== false,
          reinjectOnCompact: d.reinjectOnCompact !== false,
          temporalAwareness: d.temporalAwareness !== false,
          applyToSubagents: d.applyToSubagents === true,
          chatBadgeStyle: d.chatBadgeStyle === 'inline_badge' ? 'inline_badge' : 'none',
          userName: String(d.userName || '').trim(),
          periodicAnchorTurns: Number.isFinite(anchorVal) ? anchorVal : 12,
          reunionGapMinutes: Number.isFinite(reunionVal) ? reunionVal : 240,
        },
      };
      await callServer('app_save_config', { patch });
      showToast('人设引擎设置已保存并热生效');
      await loadSoulState({ resetCfgDraft: true });
    } catch (err) {
      showToast(`保存失败: ${err.message}`, true);
    }
  } else if (action === 'soul-new-card') {
    state.soul.editor = {
      isNew: true,
      id: '',
      name: '',
      tagline: '',
      anchor: '',
      category: 'assistant',
      tags: [],
      body: '你是 {{char}}，与 {{user}} 一起工作和交流。\n\n在日常对话中保持自然鲜明的角色口吻；写代码和技术文档时保持专业客观。',
      pairNote: '',
    };
    render();
  } else if (action === 'soul-select-card') {
    await loadSoulCard(el.dataset.id);
  } else if (action === 'soul-save-card') {
    if (state.soul.savingCard) return;
    syncSoulEditorFromDom();
    const ed = state.soul.editor;
    const name = (ed?.name ?? document.getElementById('soul-ed-name')?.value ?? '').trim();
    const id = (ed?.id ?? document.getElementById('soul-ed-id')?.value ?? '').trim();
    const tagline = (ed?.tagline ?? document.getElementById('soul-ed-tagline')?.value ?? '').trim();
    const anchor = (ed?.anchor ?? document.getElementById('soul-ed-anchor')?.value ?? '').trim();
    const category = ed?.category || document.getElementById('soul-ed-category')?.value || 'assistant';
    const tags = Array.isArray(ed?.tags) ? ed.tags : [];
    const body = ed?.body ?? document.getElementById('soul-ed-body')?.value ?? '';
    const pairNote = ed?.pairNote ?? document.getElementById('soul-ed-pair')?.value ?? '';
    const isNew = Boolean(ed?.isNew);
    if (!name) {
      showToast('请填写角色名称', true);
      return;
    }
    state.soul.savingCard = true;
    render();
    try {
      const res = await callServer('app_soul_save_card', {
        ...(id ? { id } : {}),
        isNew,
        name,
        tagline,
        anchor,
        category,
        tags,
        body,
        pairNote,
      });
      showToast(res.created ? `已创建角色卡 ${res.card.name}` : `已保存角色卡（旧版已备份）`);
      state.soul.editor = {
        isNew: false,
        id: res.card.id,
        name: res.card.name,
        tagline: res.card.tagline || '',
        anchor: res.card.anchor || '',
        category: res.card.category || 'assistant',
        tags: res.card.tags || [],
        body: res.card.body || '',
        pairNote: res.pairNote || '',
      };
      await loadSoulState();
    } catch (err) {
      showToast(`保存失败: ${err.message}`, true);
    } finally {
      state.soul.savingCard = false;
      render();
    }
  } else if (action === 'open-delete-soul-confirm') {
    const cardId = el.dataset.id;
    if (!cardId) return;
    state.modal = {
      kind: 'confirm-delete-soul',
      cardId,
      cardName: el.dataset.name || cardId,
    };
    renderModalSlot();
  } else if (action === 'confirm-delete-soul') {
    const id = el.dataset.id || state.modal?.cardId;
    state.modal = null;
    renderModalSlot();
    if (!id) return;
    try {
      await callServer('app_soul_delete_card', { id });
      state.soul.editor = null;
      showToast('已删除角色卡（删除前已自动备份）');
      await loadSoulState();
    } catch (err) {
      showToast(`删除失败: ${err.message}`, true);
    }
  } else if (action === 'soul-set-card-global') {
    syncSoulEditorFromDom();
    try {
      await callServer('app_soul_set_binding', { scope: 'global', characterId: el.dataset.id });
      showToast('已设为全局默认角色');
      await loadSoulState();
    } catch (err) {
      showToast(`设置失败: ${err.message}`, true);
    }
  } else if (action === 'soul-market-refresh') {
    await loadSoulMarket(true);
    showToast('社区集市已刷新');
  } else if (action === 'soul-market-preview') {
    try {
      state.soul.market.previewDetail = await callServer('app_soul_market_detail', {
        cardId: el.dataset.id,
        lang: state.soul.market.lang,
      });
      render();
    } catch (err) {
      showToast(`加载预览失败: ${err.message}`, true);
    }
  } else if (action === 'soul-market-close-preview') {
    state.soul.market.previewDetail = null;
    render();
  } else if (action === 'soul-market-adopt') {
    state.soul.market.adopting = true;
    render();
    try {
      const bindScope = el.dataset.bind || '';
      const res = await callServer('app_soul_market_adopt', {
        cardId: el.dataset.id,
        lang: state.soul.market.lang,
        bindScope,
      });
      showToast(
        bindScope === 'global'
          ? `已领养「${res.card.name}」并设为全局默认`
          : `已领养「${res.card.name}」到角色卡库`,
      );
      await loadSoulState();
      await loadSoulMarket(false);
    } catch (err) {
      showToast(`领养失败: ${err.message}`, true);
    } finally {
      state.soul.market.adopting = false;
      render();
    }
  } else if (action === 'soul-import-url') {
    const url = document.getElementById('soul-import-url')?.value?.trim() || '';
    if (!url) {
      showToast('请先粘贴 GitHub .md 链接', true);
      return;
    }
    state.soul.market.adopting = true;
    render();
    try {
      const res = await callServer('app_soul_market_adopt', { customUrl: url });
      state.soul.market.importUrl = '';
      showToast(`已导入角色卡「${res.card.name}」(${res.card.id})`);
      await loadSoulState();
      state.soul.subtab = 'cards';
      await loadSoulCard(res.card.id);
    } catch (err) {
      showToast(`导入失败: ${err.message}`, true);
    } finally {
      state.soul.market.adopting = false;
      render();
    }
  } else if (action === 'refresh-overview') {
    await loadOverview();
    showToast('概览已刷新');
  } else if (action === 'goto-graph') {
    await switchTab('graph');
  } else if (action === 'goto-recalls') {
    await switchTab('recalls');
  } else if (action === 'goto-scenes') {
    await switchTab('scenes');
  } else if (action === 'goto-settings') {
    await switchTab('settings');
  } else if (action === 'goto-records-active') {
    state.records.subtab = 'active';
    state.records.hall = '';
    state.records.page = 1;
    await switchTab('records');
  } else if (action === 'goto-records-retired') {
    state.records.subtab = 'retired';
    state.records.hall = '';
    state.records.page = 1;
    await switchTab('records');
  } else if (action === 'goto-hall') {
    state.records.subtab = 'active';
    state.records.family = 'all';
    state.records.hall = el.dataset.hall || '';
    state.records.query = '';
    state.records.page = 1;
    await switchTab('records');
  } else if (action === 'clear-hall-filter') {
    state.records.hall = '';
    state.records.page = 1;
    await loadRecords();
  } else if (action === 'open-record-detail') {
    await openRecordDetail(el.dataset.id);
  } else if (action === 'copy-record-detail') {
    try {
      await navigator.clipboard.writeText(state.modal?.record?.content || '');
      showToast('已复制记忆正文');
    } catch {
      showToast('当前环境不允许剪贴板写入', true);
    }
  } else if (action === 'modal-retire-one') {
    try {
      await callServer('app_retire_records', { ids: [el.dataset.id], expected_revision: el.dataset.revision || undefined });
      state.modal = null;
      renderModalSlot();
      showToast('已移入退场回收站');
      if (state.tab === 'records') await loadRecords();
    } catch (err) {
      showToast(`退场失败: ${err.message}`, true);
    }
  } else if (action === 'modal-restore-one') {
    try {
      await callServer('app_restore_records', { ids: [el.dataset.id], expected_revision: el.dataset.revision || undefined });
      state.modal = null;
      renderModalSlot();
      showToast('已恢复至活跃记忆库并重建检索索引');
      if (state.tab === 'records') await loadRecords();
    } catch (err) {
      showToast(`恢复失败: ${err.message}`, true);
    }
  } else if (action === 'graph-layout') {
    state.graph.layout = el.dataset.val;
    updateGraphToolbar();
    graphCtrl?.setLayout(state.graph.layout);
  } else if (action === 'graph-search') {
    state.graph.query = document.getElementById('graph-search-input')?.value || '';
    await loadGraph();
  } else if (action === 'graph-refresh') {
    await loadGraph();
    showToast('知识图谱已刷新');
  } else if (action === 'graph-zoom-in') {
    graphCtrl?.zoomIn();
  } else if (action === 'graph-zoom-out') {
    graphCtrl?.zoomOut();
  } else if (action === 'graph-fit') {
    graphCtrl?.fitView();
  } else if (action === 'graph-clear-selection') {
    state.graph.selectedNodeId = null;
    state.graph.selectedDetail = null;
    graphCtrl?.setSelected(null);
    updateGraphInspector();
  } else if (action === 'graph-focus-node') {
    await selectAndExpandNode(el.dataset.id, true);
  } else if (action === 'open-distill-confirm') {
    state.modal = { kind: 'confirm-distill' };
    renderModalSlot();
  } else if (action === 'open-ruminate-confirm') {
    state.modal = { kind: 'confirm-ruminate' };
    renderModalSlot();
  } else if (action === 'open-add-record') {
    state.modal = { kind: 'add-record' };
    renderModalSlot();
  } else if (action === 'close-modal') {
    state.modal = null;
    renderModalSlot();
  } else if (action === 'confirm-distill') {
    state.modal = null;
    renderModalSlot();
    try {
      const res = await callServer('app_distill_now');
      showToast(res.ok ? `已入队立即蒸馏（当前待处理 ${res.pendingCount} 条）` : `未能启动: ${res.reason}`, !res.ok);
      await loadOverview();
    } catch (err) {
      showToast(`立即蒸馏失败: ${err.message}`, true);
    }
  } else if (action === 'confirm-ruminate') {
    state.modal = null;
    renderModalSlot();
    try {
      const st = await callServer('app_ruminate_start');
      if (state.overview?.status) state.overview.status.ruminate = { supported: true, ...st };
      syncRuminatePolling();
      showToast('已启动反刍/L2·L3 刷新');
      render();
    } catch (err) {
      showToast(`启动反刍失败: ${err.message}`, true);
    }
  } else if (action === 'ruminate-cancel') {
    try {
      await callServer('app_ruminate_cancel');
      showToast('已请求取消反刍');
      await loadOverview();
    } catch (err) {
      showToast(`取消失败: ${err.message}`, true);
    }
  } else if (action === 'records-subtab') {
    state.records.subtab = el.dataset.val;
    state.records.page = 1;
    await loadRecords();
  } else if (action === 'records-family') {
    state.records.family = el.dataset.val;
    state.records.page = 1;
    await loadRecords();
  } else if (action === 'records-search') {
    state.records.query = document.getElementById('record-search-input')?.value || '';
    state.records.page = 1;
    await loadRecords();
  } else if (action === 'records-prev') {
    if (state.records.page > 1) {
      state.records.page--;
      await loadRecords();
    }
  } else if (action === 'records-next') {
    state.records.page++;
    await loadRecords();
  } else if (action === 'retire-one') {
    ev.stopPropagation();
    try {
      await callServer('app_retire_records', { ids: [el.dataset.id], expected_revision: el.dataset.revision || undefined });
      showToast('已移入退场回收站');
      await loadRecords();
    } catch (err) {
      showToast(`退场失败: ${err.message}`, true);
    }
  } else if (action === 'restore-one') {
    ev.stopPropagation();
    try {
      await callServer('app_restore_records', { ids: [el.dataset.id], expected_revision: el.dataset.revision || undefined });
      showToast('已恢复至活跃记忆库并重建检索索引');
      await loadRecords();
    } catch (err) {
      showToast(`恢复失败: ${err.message}`, true);
    }
  } else if (action === 'submit-add-record') {
    const content = document.getElementById('add-content')?.value?.trim();
    const type = document.getElementById('add-type')?.value || 'work_fact';
    const scene_name = document.getElementById('add-scene')?.value?.trim() || 'Antigravity';
    if (!content) {
      showToast('请填写记忆正文', true);
      return;
    }
    try {
      await callServer('app_add_record', { content, type, scene_name });
      state.modal = null;
      renderModalSlot();
      showToast('已写入 L1 记忆库');
      await loadRecords();
    } catch (err) {
      showToast(`写入失败: ${err.message}`, true);
    }
  } else if (action === 'select-scene') {
    await loadSceneContent(el.dataset.name, el.dataset.family);
  } else if (action === 'copy-scene') {
    try {
      await navigator.clipboard.writeText(state.scenes.content || '');
      showToast('已复制 Markdown 原文');
    } catch {
      showToast('当前环境不允许剪贴板写入', true);
    }
  } else if (action === 'refresh-recalls') {
    await loadRecalls();
    showToast('召回流水已更新');
  } else if (action === 'reload-settings') {
    await loadSettingsAndLog();
    showToast('已重置为已保存配置');
  } else if (action === 'refresh-log') {
    syncSettingsFromDom();
    try {
      state.settings.log = await callServer('app_tail_log', { maxBytes: 32768, maxLines: 120 });
      syncSettingsFromDom();
      render();
      showToast('日志已刷新');
    } catch (err) {
      showToast(`读取日志失败: ${err.message}`, true);
    }
  } else if (action === 'save-settings') {
    syncSettingsFromDom();
    state.settings.saving = true;
    render();
    try {
      const d = state.settings.draft;
      const patch = {
        mode: d.mode,
        recall: { ...d.recall },
        distill: {
          enabled: d.distill.enabled,
          backend: d.distill.backend,
          minMessages: d.distill.minMessages,
          idleSeconds: d.distill.idleSeconds,
          agyCli: {
            ...d.distill.agyCli,
            bin: String(d.distill.agyCli.bin || '').trim(),
          },
          direct: {
            baseURL: d.distill.direct.baseURL,
            model: d.distill.direct.model,
            temperature: d.distill.direct.temperature,
            apiKey: state.settings.apiKeyInput.trim() || '__UNCHANGED__',
          },
        },
        embedding: buildEmbeddingPatch(d),
      };
      const res = await callServer('app_save_config', { patch });
      state.settings.draft = normalizeSettingsDraft(res.config);
      state.settings.apiKeyInput = '';
      state.settings.embedApiKeyInput = '';
      if (state.overview) state.overview.config = res.config;
      const emb = await callServer('app_embedding_state').catch(() => null);
      if (emb) state.settings.embedding = emb;
      syncEmbeddingPolling();
      showToast('配置已保存并热生效');
    } catch (err) {
      showToast(`保存失败: ${err.message}`, true);
    } finally {
      state.settings.saving = false;
      if (state.tab === 'settings') render();
    }
  } else if (action === 'save-embed-config') {
    syncSettingsFromDom();
    state.settings.saving = true;
    render();
    try {
      const patch = { embedding: buildEmbeddingPatch(state.settings.draft) };
      const res = await callServer('app_save_config', { patch });
      const normalized = normalizeSettingsDraft(res.config);
      if (state.tab === 'settings') syncSettingsFromDom();
      if (!state.settings.draft) {
        state.settings.draft = normalized;
      } else {
        state.settings.draft.embedding = normalized.embedding;
      }
      state.settings.embedApiKeyInput = '';
      if (state.overview) state.overview.config = res.config;
      const emb = await callServer('app_embedding_state').catch(() => null);
      if (emb) state.settings.embedding = emb;
      syncEmbeddingPolling();
      showToast('向量配置已保存并热生效');
    } catch (err) {
      showToast(`保存向量配置失败: ${err.message}`, true);
    } finally {
      state.settings.saving = false;
      if (state.tab === 'settings') render();
    }
  } else if (action === 'embed-set-mirror') {
    const mirror = el.dataset.mirror || '';
    const inputEl = document.getElementById('cfg-embed-mirror');
    if (inputEl) inputEl.value = mirror;
    if (state.settings.draft?.embedding) state.settings.draft.embedding.mirror = mirror;
    showToast(`已填入镜像地址：${mirror}`);
  } else if (action === 'embed-refresh') {
    state.settings.embedBusyAction = true;
    const slot = document.getElementById('embed-live-slot');
    if (slot) slot.innerHTML = renderEmbeddingLiveHtml(state.settings.embedding);
    syncEmbedAdvancedButtons(state.settings.embedding);
    try {
      const emb = await refreshEmbeddingState({ partial: true });
      if (emb) showToast('向量引擎状态已刷新');
    } finally {
      state.settings.embedBusyAction = false;
      const s2 = document.getElementById('embed-live-slot');
      if (s2 && state.tab === 'settings') {
        s2.innerHTML = renderEmbeddingLiveHtml(state.settings.embedding);
        syncEmbedAdvancedButtons(state.settings.embedding);
      }
    }
  } else if (action === 'embed-download') {
    const modelId = el.dataset.modelId;
    if (!modelId || state.settings.embedBusyAction) return;
    state.settings.embedBusyAction = true;
    syncEmbedAdvancedButtons(state.settings.embedding);
    try {
      const res = await callServer('app_embedding_download', { modelId });
      if (isRejectedResult(res)) {
        showToast(res.error || '操作被拒绝', true);
        await refreshEmbeddingState({ partial: true });
        return;
      }
      showToast(`已开始下载模型：${modelId}`);
      await refreshEmbeddingState({ partial: true });
    } catch (err) {
      showToast(`启动下载失败: ${err.message}`, true);
    } finally {
      state.settings.embedBusyAction = false;
      const s2 = document.getElementById('embed-live-slot');
      if (s2 && state.tab === 'settings') {
        s2.innerHTML = renderEmbeddingLiveHtml(state.settings.embedding);
        syncEmbedAdvancedButtons(state.settings.embedding);
      }
    }
  } else if (action === 'embed-cancel-download') {
    if (state.settings.embedBusyAction) return;
    state.settings.embedBusyAction = true;
    syncEmbedAdvancedButtons(state.settings.embedding);
    try {
      await callServer('app_embedding_cancel_download', {});
      showToast('已请求取消下载');
      await refreshEmbeddingState({ partial: true });
    } catch (err) {
      showToast(`取消下载失败: ${err.message}`, true);
    } finally {
      state.settings.embedBusyAction = false;
      const s2 = document.getElementById('embed-live-slot');
      if (s2 && state.tab === 'settings') {
        s2.innerHTML = renderEmbeddingLiveHtml(state.settings.embedding);
        syncEmbedAdvancedButtons(state.settings.embedding);
      }
    }
  } else if (action === 'open-delete-model-confirm') {
    state.modal = {
      kind: 'confirm-delete-model',
      modelId: el.dataset.modelId,
      modelName: el.dataset.modelName || el.dataset.modelId,
    };
    renderModalSlot();
  } else if (action === 'confirm-delete-model') {
    const modelId = el.dataset.modelId;
    if (!modelId || state.settings.embedBusyAction) return;
    state.settings.embedBusyAction = true;
    state.modal = null;
    renderModalSlot();
    syncEmbedAdvancedButtons(state.settings.embedding);
    try {
      const res = await callServer('app_embedding_delete_model', { modelId });
      if (isRejectedResult(res)) {
        showToast(res.error || '操作被拒绝', true);
        await refreshEmbeddingState({ partial: true });
        return;
      }
      showToast(`已删除本地模型：${modelId}`);
      await refreshEmbeddingState({ partial: true });
    } catch (err) {
      showToast(`删除模型失败: ${err.message}`, true);
    } finally {
      state.settings.embedBusyAction = false;
      const s2 = document.getElementById('embed-live-slot');
      if (s2 && state.tab === 'settings') {
        s2.innerHTML = renderEmbeddingLiveHtml(state.settings.embedding);
        syncEmbedAdvancedButtons(state.settings.embedding);
      }
    }
  } else if (action === 'embed-switch-local') {
    const modelId = el.dataset.modelId;
    if (!modelId || state.settings.embedBusyAction) return;
    state.settings.embedBusyAction = true;
    syncEmbedAdvancedButtons(state.settings.embedding);
    try {
      const res = await callServer('app_embedding_switch', { source: 'local', activeModel: modelId });
      if (isRejectedResult(res)) {
        showToast(res.error || '操作被拒绝', true);
        await refreshEmbeddingState({ partial: true });
        return;
      }
      showToast(`已发起本地模型切换（${modelId}），正在后台应用…`);
      await refreshEmbeddingState({ partial: true });
    } catch (err) {
      showToast(`切换本地模型失败: ${err.message}`, true);
    } finally {
      state.settings.embedBusyAction = false;
      if (state.tab === 'settings') {
        syncSettingsFromDom();
        render();
      }
    }
  } else if (action === 'embed-switch-off') {
    if (state.settings.embedBusyAction) return;
    state.settings.embedBusyAction = true;
    syncEmbedAdvancedButtons(state.settings.embedding);
    try {
      const res = await callServer('app_embedding_switch', { source: 'off', activeModel: null });
      if (isRejectedResult(res)) {
        showToast(res.error || '操作被拒绝', true);
        await refreshEmbeddingState({ partial: true });
        return;
      }
      showToast('已发起向量源切换（仅关键词 off），正在后台应用…');
      await refreshEmbeddingState({ partial: true });
    } catch (err) {
      showToast(`切换失败: ${err.message}`, true);
    } finally {
      state.settings.embedBusyAction = false;
      if (state.tab === 'settings') {
        syncSettingsFromDom();
        render();
      }
    }
  } else if (action === 'embed-switch-remote') {
    if (state.settings.embedBusyAction || state.settings.saving) return;
    syncSettingsFromDom();
    const rem = state.settings.draft?.embedding?.remote || {};
    const dims = Number(rem.dimensions);
    if (!String(rem.baseURL || '').trim() || !String(rem.model || '').trim() || !Number.isFinite(dims) || dims <= 0) {
      showToast('请先填写完整的远程 Base URL、模型名称与有效的向量维度 (dimensions > 0)', true);
      return;
    }
    state.settings.embedBusyAction = true;
    render();
    try {
      const embPatch = buildEmbeddingPatch(state.settings.draft);
      const patch = {
        embedding: {
          ...embPatch,
          remote: { ...embPatch.remote, enabled: true },
        },
      };
      const res = await callServer('app_save_config', { patch });
      const normalized = normalizeSettingsDraft(res.config);
      if (state.tab === 'settings') syncSettingsFromDom();
      if (!state.settings.draft) {
        state.settings.draft = normalized;
      } else {
        state.settings.draft.embedding = normalized.embedding;
      }
      state.settings.embedApiKeyInput = '';
      if (state.overview) state.overview.config = res.config;
      const swRes = await callServer('app_embedding_switch', { source: 'remote', activeModel: null });
      if (isRejectedResult(swRes)) {
        showToast(swRes.error || '操作被拒绝', true);
        await refreshEmbeddingState({ partial: true });
        return;
      }
      showToast('已保存配置并发起远程向量切换，正在后台应用…');
      await refreshEmbeddingState({ partial: true });
    } catch (err) {
      showToast(`切换远程向量失败: ${err.message}`, true);
    } finally {
      state.settings.embedBusyAction = false;
      if (state.tab === 'settings') render();
    }
  } else if (action === 'embed-reindex') {
    if (state.settings.embedBusyAction) return;
    state.settings.embedBusyAction = true;
    syncEmbedAdvancedButtons(state.settings.embedding);
    try {
      const res = await callServer('app_embedding_reindex', {});
      if (isRejectedResult(res)) {
        showToast(res.error || '操作被拒绝', true);
        await refreshEmbeddingState({ partial: true });
        return;
      }
      showToast('已开始重建向量索引');
      await refreshEmbeddingState({ partial: true });
    } catch (err) {
      showToast(`触发向量重建失败: ${err.message}`, true);
    } finally {
      state.settings.embedBusyAction = false;
      const s2 = document.getElementById('embed-live-slot');
      if (s2 && state.tab === 'settings') {
        s2.innerHTML = renderEmbeddingLiveHtml(state.settings.embedding);
        syncEmbedAdvancedButtons(state.settings.embedding);
      }
    }
  } else if (action === 'embed-cancel-reindex') {
    if (state.settings.embedBusyAction) return;
    state.settings.embedBusyAction = true;
    syncEmbedAdvancedButtons(state.settings.embedding);
    try {
      await callServer('app_embedding_cancel_reindex', {});
      showToast('已请求取消向量重建');
      await refreshEmbeddingState({ partial: true });
    } catch (err) {
      showToast(`取消重建失败: ${err.message}`, true);
    } finally {
      state.settings.embedBusyAction = false;
      const s2 = document.getElementById('embed-live-slot');
      if (s2 && state.tab === 'settings') {
        s2.innerHTML = renderEmbeddingLiveHtml(state.settings.embedding);
        syncEmbedAdvancedButtons(state.settings.embedding);
      }
    }
  } else if (action === 'embed-cancel-runtime') {
    if (state.settings.embedBusyAction) return;
    state.settings.embedBusyAction = true;
    syncEmbedAdvancedButtons(state.settings.embedding);
    try {
      await callServer('app_embedding_cancel_runtime', {});
      showToast('已请求取消运行环境安装');
      await refreshEmbeddingState({ partial: true });
    } catch (err) {
      showToast(`取消安装失败: ${err.message}`, true);
    } finally {
      state.settings.embedBusyAction = false;
      const s2 = document.getElementById('embed-live-slot');
      if (s2 && state.tab === 'settings') {
        s2.innerHTML = renderEmbeddingLiveHtml(state.settings.embedding);
        syncEmbedAdvancedButtons(state.settings.embedding);
      }
    }
  }
});

document.addEventListener('change', async (ev) => {
  if (ev.target.id === 'cfg-backend') {
    syncSettingsFromDom();
    render();
  } else if (ev.target.id === 'graph-type-select') {
    state.graph.typeFilter = ev.target.value;
    await loadGraph();
  } else if (ev.target.id === 'session-role-select') {
    state.sessions.role = ev.target.value;
    await searchSessionsUi();
  } else if (ev.target.id === 'session-ws-select') {
    state.sessions.workspace = ev.target.value;
    await searchSessionsUi();
  } else if (ev.target.id === 'soul-market-lang') {
    state.soul.market.lang = ev.target.value;
    state.soul.market.previewDetail = null;
    await loadSoulMarket(false);
  } else if (ev.target.id === 'soul-conv-select') {
    syncSoulCfgFromDom();
    state.soul.stageConversation = ev.target.value;
    await loadSoulPreview();
  } else if (ev.target.id === 'soul-ws-input') {
    syncSoulCfgFromDom();
    state.soul.stageWorkspace = ev.target.value.trim();
    await loadSoulPreview();
  } else if (ev.target.id?.startsWith('soul-ed-')) {
    syncSoulEditorFromDom();
  } else if (ev.target.id?.startsWith('soul-cfg-')) {
    syncSoulCfgFromDom();
  }
});

document.addEventListener('input', (ev) => {
  if (ev.target.id === 'scene-filter-input') {
    state.scenes.filter = ev.target.value;
    render();
    const el = document.getElementById('scene-filter-input');
    if (el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  } else if (ev.target.id === 'soul-card-filter') {
    if (ev.isComposing) return;
    handleSoulCardFilterUpdate(ev.target);
  } else if (ev.target.id === 'soul-import-url') {
    state.soul.market.importUrl = ev.target.value;
  } else if (ev.target.id?.startsWith('soul-ed-')) {
    syncSoulEditorFromDom();
  } else if (ev.target.id?.startsWith('soul-cfg-')) {
    syncSoulCfgFromDom();
  } else if (ev.target.id === 'graph-search-input') {
    graphCtrl?.setHighlightQuery(ev.target.value);
  }
});

document.addEventListener('compositionend', (ev) => {
  if (ev.target.id === 'soul-card-filter') {
    handleSoulCardFilterUpdate(ev.target);
  }
});

document.addEventListener(
  'toggle',
  (ev) => {
    if (ev.target && ev.target.id === 'soul-preview-details') {
      state.soul.previewOpen = Boolean(ev.target.open);
    } else if (ev.target && ev.target.id === 'embed-advanced-details') {
      state.settings.embedAdvancedOpen = Boolean(ev.target.open);
    }
  },
  true,
);

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && state.modal) {
    state.modal = null;
    renderModalSlot();
  }
  if (ev.key === 'Enter' || ev.key === ' ') {
    const cardRow = ev.target?.closest?.('.soul-card-row[data-action="soul-select-card"]');
    if (cardRow) {
      ev.preventDefault();
      void loadSoulCard(cardRow.dataset.id);
      return;
    }
  }
  if (ev.key === 'Enter' && ev.target.id === 'record-search-input') {
    state.records.query = ev.target.value;
    state.records.page = 1;
    void loadRecords();
  }
  if (ev.key === 'Enter' && ev.target.id === 'graph-search-input') {
    state.graph.query = ev.target.value;
    void loadGraph();
  }
  if (ev.key === 'Enter' && ev.target.id === 'session-search-input') {
    state.sessions.query = ev.target.value;
    void searchSessionsUi();
  }
});

// ── Bootstrapping ──────────────────────────────────────────────────────────

async function boot() {
  render();

  // Standalone visual audit mode (when loaded directly by headless browser with injected mock)
  if (typeof window.__PRIME_MEMORY_MOCK__ === 'function') {
    mockDriver = window.__PRIME_MEMORY_MOCK__;
    if (window.__PRIME_MEMORY_THEME__) {
      document.documentElement.setAttribute('data-theme', window.__PRIME_MEMORY_THEME__);
    }
    window.__PRIME_MEMORY_SWITCH_TAB__ = (t) => switchTab(t);
    window.__PRIME_MEMORY_SET_THEME__ = (th) =>
      document.documentElement.setAttribute('data-theme', th);
    window.__PRIME_MEMORY_GRAPH_LAYOUT__ = (layout) => {
      state.graph.layout = layout;
      updateGraphToolbar();
      graphCtrl?.setLayout(layout);
    };
    window.__PRIME_MEMORY_GRAPH_SELECT__ = (nodeId) => selectAndExpandNode(nodeId, true);
    await loadOverview();
    return;
  }

  app = new App({ name: 'Prime Memory', version: '0.3.0' }, {});

  // Register handlers BEFORE connect() per MCP Apps spec
  app.ontoolinput = ({ arguments: args }) => {
    if (
      args?.tab &&
      ['overview', 'sessions', 'soul', 'graph', 'records', 'scenes', 'recalls', 'settings'].includes(args.tab)
    ) {
      state.tab = args.tab;
    }
    render();
  };

  app.ontoolresult = (result) => {
    const data = result?.structuredContent;
    if (data && data.status) {
      state.overview = data;
      if (data.config) state.settings.draft = normalizeSettingsDraft(data.config);
      if (data.initialTab) state.tab = data.initialTab;
      syncRuminatePolling();
      render();
      if (state.tab !== 'overview') {
        void switchTab(state.tab);
      }
    }
  };

  app.onhostcontextchanged = (ctx) => {
    if (ctx?.theme) {
      applyDocumentTheme(ctx.theme);
      document.documentElement.setAttribute('data-theme', ctx.theme);
    }
    if (ctx?.styles?.variables) {
      applyHostStyleVariables(ctx.styles.variables);
    }
  };

  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute('data-theme', ctx.theme);
  }
  if (ctx?.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }

  // Fallback load in case launched without initial structuredContent
  if (!state.overview) {
    await loadOverview();
  }
}

boot().catch((err) => {
  const root = document.getElementById('app');
  if (root) {
    root.innerHTML = `<div class="empty">Prime Memory UI 初始化失败：${esc(err.message)}</div>`;
  }
});
