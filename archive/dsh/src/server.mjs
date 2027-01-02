import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  isExcludedWorkspacePath,
  loadPluginConfig,
  resolveConfigPath,
  predatesBoot,
  resolveRealPathForMatch,
} from './config.mjs';
import { workspaceOf } from './memory-policy.mjs';
import { atomicWriteTextSync } from './atomic-file.mjs';
import { projectRequest, projectSelfCheck } from './project-api.mjs';
import { authorizeProject } from './project-registry.mjs';
import { parseProject } from './project-wire.mjs';
import { hostRequest, capabilities, contextCount } from './core-api.mjs';
import { invokeAgyCliCompletion } from './agy-llm-proxy.mjs';
import { redactLogText } from './log-tail.mjs';

const SERVER_INFO = {
  name: 'prime-memory',
  version: '0.3.0',
};

const APP_URI = 'ui://prime-memory/app.html';
const APP_MIME = 'text/html;profile=mcp-app';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_APP_HTML_PATH = path.resolve(__dirname, '..', 'dist', 'app.html');

let _cachedCodeVersion = null;
export function computeCodeVersion() {
  if (
    typeof process.env.AGY_PRIME_MEMORY_CODE_VERSION === 'string' &&
    process.env.AGY_PRIME_MEMORY_CODE_VERSION.trim()
  ) {
    return process.env.AGY_PRIME_MEMORY_CODE_VERSION.trim();
  }
  let pkgVersion = SERVER_INFO.version;
  const hash = crypto.createHash('sha256');
  const pkgPath = path.resolve(__dirname, '..', 'package.json');
  try {
    const pkgRaw = fs.readFileSync(pkgPath, 'utf8');
    const parsed = JSON.parse(pkgRaw);
    if (typeof parsed?.version === 'string' && parsed.version.trim()) {
      pkgVersion = parsed.version.trim();
    }
  } catch {
    // fall back to SERVER_INFO.version
  }
  hash.update(`pkg:${pkgVersion}\n`);
  for (const rel of fs.readdirSync(__dirname).filter(n => n.endsWith('.mjs')).sort()) {
    const filePath = path.resolve(__dirname, rel);
    try {
      const st = fs.statSync(filePath);
      hash.update(`${rel}:${st.size}:${Math.floor(st.mtimeMs)}\n`);
    } catch {
      hash.update(`${rel}:missing\n`);
    }
  }
  return `${pkgVersion}-${hash.digest('hex').slice(0, 16)}`;
}

export function getCodeVersion() {
  if (!_cachedCodeVersion || process.env.AGY_PRIME_MEMORY_CODE_VERSION) {
    _cachedCodeVersion = computeCodeVersion();
  }
  return _cachedCodeVersion;
}

const APP_ONLY_META = { ui: { visibility: ['app'] } };

const DASHBOARD_TOOL_META = {
  ui: { resourceUri: APP_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Prime Memory', hideFloatingComposer: true },
      { type: 'global', title: 'Prime Memory' },
    ],
  },
};

const MCP_RESOURCES = [
  {
    uri: APP_URI,
    name: 'Prime Memory Workbench',
    description: 'Interactive L0-L3 memory explorer, recall audit log, ruminate controller, and hot-reload settings.',
    mimeType: APP_MIME,
    _meta: {
      ui: { prefersBorder: false },
    },
  },
];

const MCP_TOOLS = [
  // ── Model-visible tools ────────────────────────────────────────────────
  {
    name: 'memory_open_dashboard',
    title: 'Prime Memory',
    description:
      'Open the Prime Memory visual workbench (overview, L1 explorer & retired trash, L2/L3 scenes & personas, recall audit log, and hot-reload settings).',
    inputSchema: {
      type: 'object',
      properties: {
        tab: {
          type: 'string',
          enum: ['overview', 'sessions', 'soul', 'records', 'scenes', 'graph', 'recalls', 'settings'],
          description: 'Optional initial tab to display',
        },
      },
    },
    _meta: DASHBOARD_TOOL_META,
  },
  {
    name: 'memory_search',
    description:
      'Hybrid search (FTS5 + local/remote vector when configured) over structured L1 memories.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query in Chinese or English' },
        limit: { type: 'number', description: 'Max results (1-25, default 8)' },
        family: { type: 'string', enum: ['chat', 'work'], description: 'Optional memory family filter' },
        workspacePath: { type: 'string', description: 'Current project root. Omit for global memories only.' },
        includeHistory: { type: 'boolean', description: 'Include time-limited facts outside their validity window.' },
        type: { type: 'string', description: 'Optional memory type filter (e.g., work_fact, work_method, persona)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_read_scene',
    description:
      'Read a full L2 scene markdown document or L3 persona profile (persona-work.md / persona-chat.md).',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Filename (e.g. persona-work.md, persona-chat.md, or a scene .md filename)',
        },
        family: { type: 'string', enum: ['chat', 'work'], description: 'Optional family hint' },
      },
      required: ['name'],
    },
  },
  {
    name: 'memory_list_scenes',
    description: 'List all available L2 scene markdown documents and L3 persona files.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'memory_add',
    description: 'Persist a new L1 atomic memory directly into the shared prime-memory database.',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'Concise factual memory statement' },
        workspacePath: { type: 'string', description: 'Set the current project root for project-specific memories.' },
        type: {
          type: 'string',
          description: 'Memory type (default work_fact; e.g. work_fact, work_method, work_task, persona, instruction)',
        },
        scene_name: { type: 'string', description: 'Optional scene/topic label' },
        priority: { type: 'number', description: 'Priority 0-100 (default 80)' },
        hall: { type: 'string', description: 'Optional domain wing/hall label' },
      },
      required: ['content'],
    },
  },
  {
    name: 'memory_delete',
    description: 'Soft-delete (retire) one or more L1 memory records by record ID.',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: 'Array of L1 record IDs to retire' },
        expected_revision: { type: 'string', description: 'Revision observed before a single-record change' },
        revisions: { type: 'object', description: 'Observed revision for each ID in a batch' },
      },
      required: ['ids'],
    },
  },
  {
    name: 'memory_status',
    description: 'Inspect prime-memory counts, local embedding readiness, distillation backend, and runtime stats.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'memory_distill_now',
    description: 'Trigger immediate distillation flush of pending slices in the background runner.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Optional conversation ID to flush' },
      },
    },
  },
  {
    name: 'session_search',
    description:
      'Full-text trigram search across verbatim historical conversations (both Antigravity transcripts and archived DSH sessions) with Chinese substring support and automatic workspace isolation.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords or phrases in Chinese or English (space-separated for AND)' },
        source: { type: 'string', enum: ['all', 'agy', 'dsh', 'jarvis', 'jarvis2'], description: 'Filter by source (default all)' },
        workspace: { type: 'string', description: 'Optional workspace name or path filter' },
        role: { type: 'string', enum: ['all', 'user', 'assistant'], description: 'Filter by speaker role (default all)' },
        limit: { type: 'number', description: 'Max sessions returned (1-30, default 10)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'session_read',
    description:
      'Read an exact turn slice from a historical conversation returned by session_search, with a ready-to-cite link and bounded character budget.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session ID from session_search' },
        aroundTurn: { type: 'number', description: 'Center turnIndex to read around' },
        startTurn: { type: 'number', description: 'Optional start turnIndex (inclusive)' },
        endTurn: { type: 'number', description: 'Optional end turnIndex (inclusive)' },
        offset: {
          type: 'number',
          description: 'Optional 0-based turn array offset for contiguous pagination (overrides aroundTurn)',
        },
        limitTurns: {
          type: 'number',
          description: 'Optional number of turns to return when using offset or default paging (1-50)',
        },
        window: { type: 'number', description: 'Turns before/after aroundTurn (0-12, default 2)' },
        maxChars: { type: 'number', description: 'Max characters to return (1000-40000, default 12000)' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'soul_control',
    description:
      'Inspect or switch AI character persona cards (global/workspace/conversation), pause/resume OOC, or re-anchor the active persona.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'list', 'switch', 'inherit', 'pause', 'resume', 'reanchor'],
          description: 'Operation to perform',
        },
        scope: {
          type: 'string',
          enum: ['global', 'workspace', 'conversation'],
          description: 'Binding scope for switch/inherit (default global)',
        },
        cardId: {
          type: 'string',
          description: 'Character card ID to bind (use "none" to force vanilla default assistant)',
        },
        workspacePath: { type: 'string', description: 'Workspace path for workspace scope or status lookup' },
        conversationId: { type: 'string', description: 'Conversation ID for conversation scope/pause/resume/reanchor' },
      },
      required: ['action'],
    },
  },

  // ── App-only tools (hidden from model, invoked only by the MCP App UI) ─
  {
    name: 'app_overview',
    description: 'Fetch overview status, DSH concurrency check, sanitized config, and recent recalls.',
    inputSchema: { type: 'object', properties: {} },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_list_records',
    description: 'Paginated list or hybrid search of active or retired L1 records.',
    inputSchema: {
      type: 'object',
      properties: {
        tab: { type: 'string', enum: ['active', 'retired'] },
        family: { type: 'string', enum: ['all', 'work', 'chat'] },
        type: { type: 'string' },
        hall: { type: 'string' },
        query: { type: 'string' },
        page: { type: 'number' },
        pageSize: { type: 'number' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_get_record',
    description: 'Fetch a single L1 record with full content and metadata.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_graph_overview',
    description: 'Fetch top-centrality knowledge graph nodes, active edges, type counts, and 8-corner cognitive hall distribution.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number' },
        type: { type: 'string' },
        query: { type: 'string' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_graph_expand',
    description: 'Inspect a graph node, its 1-hop neighborhood edges/nodes, and linked L1 source memories.',
    inputSchema: {
      type: 'object',
      properties: { nodeId: { type: 'string' } },
      required: ['nodeId'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_add_record',
    description: 'Create a new L1 memory record from the dashboard UI.',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string' },
        type: { type: 'string' },
        scene_name: { type: 'string' },
        priority: { type: 'number' },
        hall: { type: 'string' },
      },
      required: ['content'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_retire_records',
    description: 'Soft-delete (retire) selected L1 records.',
    inputSchema: {
      type: 'object',
      properties: { ids: { type: 'array', items: { type: 'string' } }, expected_revision: { type: 'string' }, revisions: { type: 'object' } },
      required: ['ids'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_restore_records',
    description: 'Restore retired L1 records back into active FTS5 + vector search.',
    inputSchema: {
      type: 'object',
      properties: { ids: { type: 'array', items: { type: 'string' } }, expected_revision: { type: 'string' }, revisions: { type: 'object' } },
      required: ['ids'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_list_scenes',
    description: 'List L2 scenes and L3 persona files.',
    inputSchema: { type: 'object', properties: {} },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_read_scene',
    description: 'Read a specific L2 scene or L3 persona markdown file.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        family: { type: 'string', enum: ['chat', 'work'] },
      },
      required: ['name'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_recall_log',
    description: 'Read recent per-turn recall audit entries.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number' } },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_get_config',
    description: 'Read sanitized runtime config (API key masked).',
    inputSchema: { type: 'object', properties: {} },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_save_config',
    description: 'Validate, persist atomically, and hot-reload runtime config.',
    inputSchema: {
      type: 'object',
      properties: {
        patch: { type: 'object' },
      },
      required: ['patch'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_tail_log',
    description: 'Read UTF-8 safe redacted tail of agy-prime-memory.log.',
    inputSchema: {
      type: 'object',
      properties: {
        maxBytes: { type: 'number' },
        maxLines: { type: 'number' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_distill_now',
    description: 'Trigger immediate pending slice distillation.',
    inputSchema: { type: 'object', properties: {} },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_ruminate_start',
    description: 'Start RuminateController (pending flush + L2/L3 light refresh).',
    inputSchema: { type: 'object', properties: {} },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_ruminate_cancel',
    description: 'Cancel active RuminateController run.',
    inputSchema: { type: 'object', properties: {} },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_ruminate_status',
    description: 'Poll RuminateController progress state.',
    inputSchema: { type: 'object', properties: {} },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_soul_state',
    description: 'Fetch Soul character cards, bindings, recent conversations/workspaces, config, and prompt preview.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
        workspacePath: { type: 'string' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_soul_get_card',
    description: 'Read a single Soul character card and its relationship note.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_soul_save_card',
    description: 'Create or update a Soul character card (with automatic backup) and optional relationship note.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        tagline: { type: 'string' },
        anchor: { type: 'string' },
        category: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        body: { type: 'string' },
        pairNote: { type: 'string' },
        isNew: { type: 'boolean' },
      },
      required: ['name'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_soul_delete_card',
    description: 'Delete a Soul character card (backs up before deletion and cleans bindings).',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_soul_set_binding',
    description: 'Update Soul global/workspace/conversation bindings, pause/resume OOC, or trigger re-anchor.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['global', 'workspace', 'conversation'] },
        workspacePath: { type: 'string' },
        conversationId: { type: 'string' },
        characterId: {
          type: 'string',
          description: 'Card ID, "__none__" for vanilla, or "__inherit__" to inherit',
        },
        paused: { type: 'boolean' },
        reanchor: { type: 'boolean' },
      },
      required: ['scope'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_soul_preview',
    description: 'Preview compiled Soul prompt and token budget for a given workspace/conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
        workspacePath: { type: 'string' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_soul_market_catalog',
    description: 'Fetch community Soul character card catalog from SparkBubble/agy-soul-cards.',
    inputSchema: {
      type: 'object',
      properties: {
        lang: { type: 'string' },
        forceRefresh: { type: 'boolean' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_soul_market_detail',
    description: 'Fetch Markdown preview of a community Soul character card.',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string' },
        lang: { type: 'string' },
      },
      required: ['cardId'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_soul_market_adopt',
    description: 'Adopt a community card or custom GitHub Markdown URL into local Soul library.',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string' },
        lang: { type: 'string' },
        customUrl: { type: 'string' },
        overrideId: { type: 'string' },
        bindScope: { type: 'string', enum: ['', 'global', 'workspace', 'conversation'] },
        workspacePath: { type: 'string' },
        conversationId: { type: 'string' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_session_status',
    description: 'Fetch cross-session full-text index stats, workspace buckets, and sync state.',
    inputSchema: { type: 'object', properties: {} },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_session_search',
    description: 'Search indexed AGY & DSH conversation transcripts for the Sessions tab.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        source: { type: 'string', enum: ['all', 'agy', 'dsh', 'jarvis', 'jarvis2'] },
        workspace: { type: 'string' },
        role: { type: 'string', enum: ['all', 'user', 'assistant'] },
        limit: { type: 'number' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_session_read',
    description: 'Read a turn slice from an indexed conversation for preview and citation copy.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        aroundTurn: { type: 'number' },
        startTurn: { type: 'number' },
        endTurn: { type: 'number' },
        offset: { type: 'number' },
        limitTurns: { type: 'number' },
        window: { type: 'number' },
        maxChars: { type: 'number' },
      },
      required: ['sessionId'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_session_reindex',
    description: 'Trigger incremental or full reindex of AGY & DSH session transcripts.',
    inputSchema: {
      type: 'object',
      properties: {
        force: { type: 'boolean' },
        sources: { type: 'array', items: { type: 'string' } },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_embedding_state',
    description: 'Fetch embedding source status, local model catalog, download/runtime/reindex progress, and sanitized config.',
    inputSchema: { type: 'object', properties: {} },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_embedding_download',
    description: 'Start downloading a local embedding model from the configured mirror.',
    inputSchema: {
      type: 'object',
      properties: {
        modelId: { type: 'string' },
      },
      required: ['modelId'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_embedding_cancel_download',
    description: 'Cancel the currently running embedding model download.',
    inputSchema: { type: 'object', properties: {} },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_embedding_delete_model',
    description: 'Delete a downloaded local embedding model from disk.',
    inputSchema: {
      type: 'object',
      properties: {
        modelId: { type: 'string' },
      },
      required: ['modelId'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_embedding_switch',
    description: 'Switch active embedding source between local model, remote API, or off (FTS5-only).',
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', enum: ['local', 'remote', 'off'] },
        activeModel: { type: 'string' },
      },
      required: ['source'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_embedding_reindex',
    description: 'Trigger background vector reindexing for missing L1 and graph embeddings.',
    inputSchema: { type: 'object', properties: {} },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_embedding_cancel_reindex',
    description: 'Cancel an active background vector reindexing task.',
    inputSchema: { type: 'object', properties: {} },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_embedding_cancel_runtime',
    description: 'Cancel an active local embedding runtime installation.',
    inputSchema: { type: 'object', properties: {} },
    _meta: APP_ONLY_META,
  },
];

function readAppHtml() {
  const htmlPath = process.env.PRIME_MEMORY_APP_HTML || DEFAULT_APP_HTML_PATH;
  if (!fs.existsSync(htmlPath)) {
    return `<!doctype html><html><body style="font-family:system-ui;padding:24px"><h3>Prime Memory UI not built</h3><p>Run <code>npm run build:ui</code> in the <code>agy-prime-memory</code> plugin directory.</p></body></html>`;
  }
  return fs.readFileSync(htmlPath, 'utf8');
}

const EXTERNAL_API_MAX_BYTES = 65536;
const JSON_BODY_READ_TIMEOUT_MS = 10_000;

function createHttpError(statusCode, code, message) {
  const err = new Error(message || code);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function formatHostForUrl(host) {
  const h = String(host || '127.0.0.1').trim() || '127.0.0.1';
  if (h.includes(':') && !(h.startsWith('[') && h.endsWith(']'))) {
    return `[${h}]`;
  }
  return h;
}

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

function normalizeListenHost(rawHost, logger) {
  const candidate = rawHost != null ? String(rawHost).trim() : '';
  if (!candidate) return '127.0.0.1';
  const unwrapped =
    candidate.startsWith('[') && candidate.endsWith(']')
      ? candidate.slice(1, -1).trim()
      : candidate;
  const lower = unwrapped.toLowerCase();
  if (ALLOWED_LOOPBACK_HOSTS.has(lower)) {
    return lower;
  }
  const msg = `[agy-prime-memory] daemon.host "${candidate}" is not a loopback address; falling back to 127.0.0.1`;
  logger?.warn?.(msg);
  process.stderr.write(`${msg}\n`);
  return '127.0.0.1';
}

function isAllowedLocalHost(hostHeader, boundPort, listenHost = '127.0.0.1') {
  if (typeof hostHeader !== 'string') return false;
  const normalized = hostHeader.trim().toLowerCase();
  if (!normalized) return false;
  if (!Number.isInteger(boundPort) || boundPort <= 0) return false;

  const allowedHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
  if (typeof listenHost === 'string' && listenHost.trim()) {
    const raw = listenHost.trim().toLowerCase();
    allowedHosts.add(formatHostForUrl(raw).toLowerCase());
  }

  for (const h of allowedHosts) {
    if (normalized === `${h}:${boundPort}`) return true;
    if (boundPort === 80 && normalized === h) return true;
  }
  return false;
}

function verifyBearerToken(authHeader, expectedToken) {
  if (typeof authHeader !== 'string' || !expectedToken) return false;
  const expected = `Bearer ${expectedToken}`;
  const actualBuf = Buffer.from(authHeader, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024, timeoutMs = JSON_BODY_READ_TIMEOUT_MS, strict = false) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      req.pause();
      reject(createHttpError(413, 'payload_too_large', `Request body exceeds ${maxBytes} bytes`));
      return;
    }

    const chunks = [];
    let size = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('close', onClose);
      chunks.length = 0;
    };

    const onData = (c) => {
      if (settled) return;
      size += c.length;
      if (size > maxBytes) {
        settled = true;
        req.pause();
        cleanup();
        reject(createHttpError(413, 'payload_too_large', `Request body exceeds ${maxBytes} bytes`));
        return;
      }
      chunks.push(c);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      const bytes = Buffer.concat(chunks);
      const raw = bytes.toString('utf8').trim();
      cleanup();
      if (!raw) {
        resolve({});
        return;
      }
      let parsed;
      try {
        parsed = strict ? parseProject(bytes) : JSON.parse(raw);
      } catch {
        reject(createHttpError(400, 'invalid_json', 'Malformed JSON body'));
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(createHttpError(400, 'invalid_payload', 'Request body must be a JSON object'));
        return;
      }
      resolve(parsed);
    };

    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onClose = () => {
      if (settled || req.complete) return;
      settled = true;
      cleanup();
      reject(createHttpError(400, 'request_aborted', 'Request closed before body completed'));
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.pause();
      cleanup();
      reject(createHttpError(408, 'request_timeout', 'Request body read timed out'));
    }, timeoutMs);
    timer.unref?.();

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

let agyQueueTail = Promise.resolve();
function runSerializedAgy(fn) {
  const next = agyQueueTail.then(fn, fn);
  agyQueueTail = next.then(
    () => {},
    () => {},
  );
  return next;
}

async function runBypassMcpStub() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const { id, method, params } = JSON.parse(trimmed);
      if (id === undefined || id === null) return;
      if (method === 'initialize') {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: params?.protocolVersion || '2024-11-05',
              capabilities: { tools: {}, resources: {} },
              serverInfo: SERVER_INFO,
            },
          })}\n`,
        );
      } else if (method === 'tools/list') {
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [] } })}\n`);
      } else if (method === 'resources/list') {
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: { resources: [] } })}\n`);
      } else if (method === 'ping') {
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: {} })}\n`);
      } else {
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'bypassed' } })}\n`,
        );
      }
    } catch {
      // ignore
    }
  });
  rl.on('close', () => process.exit(0));
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function readDaemonDescriptor(daemonFile) {
  try {
    if (!daemonFile || !fs.existsSync(daemonFile)) return null;
    const raw = fs.readFileSync(daemonFile, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function isManagedConfig(cfg) {
  return Boolean(cfg && cfg.libraryBinding !== undefined && cfg.libraryBinding !== null);
}

function normalizeExpectedBinding(bindingOrCfg) {
  if (!bindingOrCfg || typeof bindingOrCfg !== 'object') return null;
  const raw = 'libraryBinding' in bindingOrCfg ? bindingOrCfg.libraryBinding : bindingOrCfg;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    const err = createHttpError(400, 'invalid_library_binding', 'Invalid libraryBinding configuration');
    err.managed = true;
    throw err;
  }
  const library_id = typeof raw.library_id === 'string' ? raw.library_id.trim() : '';
  const generation = typeof raw.generation === 'string' ? raw.generation.trim() : '';
  if (!library_id || !generation) {
    const err = createHttpError(
      400,
      'invalid_library_binding',
      'Managed libraryBinding requires non-empty library_id and generation',
    );
    err.managed = true;
    throw err;
  }
  return { library_id, generation };
}

function getExpectedMemoryDir(cfg) {
  if (!cfg || typeof cfg !== 'object') return '';
  const raw =
    cfg.kernel === 'independent'
      ? cfg.memoryDir || cfg.dshMemoryDir
      : cfg.dshMemoryDir || cfg.memoryDir;
  return typeof raw === 'string' ? raw.trim() : '';
}

export function assertManagedDaemonConfig(cfg) {
  const binding = normalizeExpectedBinding(cfg);
  if (!binding) return null;
  if (cfg.kernel !== 'independent') {
    const err = createHttpError(
      400,
      'library_binding_requires_independent_kernel',
      'Managed libraryBinding requires independent kernel',
    );
    err.managed = true;
    throw err;
  }
  const memDir = getExpectedMemoryDir(cfg);
  if (!memDir) {
    const err = createHttpError(
      400,
      'managed_memory_dir_missing',
      'Managed daemon requires an existing memory directory',
    );
    err.managed = true;
    throw err;
  }
  let stat;
  try {
    stat = fs.lstatSync(memDir);
    if (stat.isDirectory()) {
      for (const name of ['prime.sqlite', 'migration.json']) {
        const part = fs.lstatSync(path.join(memDir, name));
        if (!part.isFile() || part.size === 0) { stat = null; break; }
      }
    }
  } catch {
    stat = null;
  }
  if (!stat || !stat.isDirectory()) {
    const err = createHttpError(
      400,
      'managed_memory_dir_missing',
      'Managed daemon memory directory does not exist',
    );
    err.managed = true;
    throw err;
  }
  return { binding, memoryDir: memDir };
}

const SAFE_CRASH_IDENT_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,47}$/;
const HEX_SECRET_RE = /^[0-9a-f]{24,}$/i;

function sanitizeCrashKindField(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const s = raw.trim();
  if (!s || !SAFE_CRASH_IDENT_RE.test(s)) return fallback;
  if (HEX_SECRET_RE.test(s)) return fallback;
  if (/^(?:sk-|sk_|hf_|aiza|bearer|token|secret|key)/i.test(s)) return fallback;
  return s;
}

export function formatRedactedCrashSummary(kind, err) {
  const safeKind = sanitizeCrashKindField(kind, 'crash');
  const errName =
    err && typeof err === 'object' ? sanitizeCrashKindField(err.name, 'Error') : 'Error';
  const errCode =
    err && typeof err === 'object'
      ? sanitizeCrashKindField(
          typeof err.code === 'string' || typeof err.code === 'number' ? String(err.code) : '',
          'none',
        )
      : 'none';
  return `[agy-prime-memory] managed crash (kind=${safeKind}, name=${errName}, code=${errCode})`;
}

function isLoopbackHost(rawHost) {
  if (rawHost === undefined || rawHost === null || rawHost === '') return true;
  const candidate = String(rawHost).trim();
  if (!candidate) return true;
  const unwrapped =
    candidate.startsWith('[') && candidate.endsWith(']')
      ? candidate.slice(1, -1).trim()
      : candidate;
  return ALLOWED_LOOPBACK_HOSTS.has(unwrapped.toLowerCase());
}

function parseProbeArgs(timeoutMsOrOpts = 1500, maybeOpts = {}) {
  let timeoutMs = 1500;
  let opts = maybeOpts && typeof maybeOpts === 'object' ? maybeOpts : {};
  if (typeof timeoutMsOrOpts === 'number' && Number.isFinite(timeoutMsOrOpts)) {
    timeoutMs = timeoutMsOrOpts;
  } else if (timeoutMsOrOpts && typeof timeoutMsOrOpts === 'object') {
    opts = timeoutMsOrOpts;
    if (typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs)) {
      timeoutMs = opts.timeoutMs;
    }
  }
  const cfg = opts.cfg && typeof opts.cfg === 'object' ? opts.cfg : null;
  const managed = Boolean(opts.managed || isManagedConfig(cfg) || opts.expectedBinding);
  let expectedBinding = null;
  if (opts.expectedBinding !== undefined && opts.expectedBinding !== null) {
    expectedBinding = normalizeExpectedBinding(opts.expectedBinding);
  } else if (isManagedConfig(cfg)) {
    expectedBinding = normalizeExpectedBinding(cfg);
  }
  const expectedMemoryDir =
    typeof opts.expectedMemoryDir === 'string' && opts.expectedMemoryDir.trim()
      ? opts.expectedMemoryDir.trim()
      : getExpectedMemoryDir(cfg);
  return {
    timeoutMs: Math.max(100, timeoutMs),
    managed,
    expectedBinding,
    expectedMemoryDir,
    allowVersionRestart: opts.allowVersionRestart,
    cfg,
  };
}

function matchesExpectedDaemon(info, health, { managed, expectedBinding, expectedMemoryDir }) {
  if (!info || typeof info !== 'object') return false;
  if (!health || typeof health !== 'object') return false;
  if (health.ok !== true || health.ready !== true) return false;
  if (!Number.isInteger(health.pid) || health.pid <= 0) return false;
  if (!isPidAlive(health.pid)) return false;
  if (managed && (!Number.isInteger(info.pid) || info.pid <= 0)) return false;
  if (Number.isInteger(info.pid) && health.pid !== info.pid) return false;

  if (typeof info.library_id === 'string' && info.library_id.trim()) {
    if (health.library_id !== info.library_id) return false;
  }
  if (typeof info.generation === 'string' && info.generation.trim()) {
    if (health.generation !== info.generation) return false;
  }
  if (expectedBinding) {
    if (info.library_id !== expectedBinding.library_id) return false;
    if (info.generation !== expectedBinding.generation) return false;
    if (health.library_id !== expectedBinding.library_id) return false;
    if (health.generation !== expectedBinding.generation) return false;
  }

  const healthMemDir =
    (typeof health.memoryDir === 'string' && health.memoryDir.trim()) ||
    (typeof health.dshMemoryDir === 'string' && health.dshMemoryDir.trim()) ||
    '';
  if (expectedMemoryDir) {
    const normExpected = resolveRealPathForMatch(expectedMemoryDir);
    if (managed && !healthMemDir) return false;
    if (healthMemDir && resolveRealPathForMatch(healthMemDir) !== normExpected) return false;
    if (
      typeof info.dshMemoryDir === 'string' &&
      info.dshMemoryDir.trim() &&
      resolveRealPathForMatch(info.dshMemoryDir) !== normExpected
    ) {
      return false;
    }
  }
  if (
    typeof info.dshMemoryDir === 'string' &&
    info.dshMemoryDir.trim() &&
    healthMemDir &&
    resolveRealPathForMatch(info.dshMemoryDir) !== resolveRealPathForMatch(healthMemDir)
  ) {
    return false;
  }
  return true;
}

export async function probeLiveDaemon(daemonFile, timeoutMsOrOpts = 1500, maybeOpts = {}) {
  const parsed = parseProbeArgs(timeoutMsOrOpts, maybeOpts);
  const info = readDaemonDescriptor(daemonFile);
  if (!info || !Number.isInteger(info.port) || info.port <= 0 || info.port > 65535) return null;
  if (typeof info.token !== 'string' || !info.token) return null;
  if (info.ready === false || predatesBoot(info.startedAt)) return null;
  if (!isLoopbackHost(info.host)) return null;

  if (parsed.managed) {
    if (!Number.isInteger(info.pid) || info.pid <= 0 || !isPidAlive(info.pid)) return null;
  } else if (info.pid !== undefined) {
    if (!Number.isInteger(info.pid) || info.pid <= 0 || !isPidAlive(info.pid)) return null;
  }

  if (parsed.expectedBinding) {
    if (info.library_id !== parsed.expectedBinding.library_id) return null;
    if (info.generation !== parsed.expectedBinding.generation) return null;
  }
  if (
    parsed.expectedMemoryDir &&
    typeof info.dshMemoryDir === 'string' &&
    info.dshMemoryDir.trim() &&
    resolveRealPathForMatch(info.dshMemoryDir) !== resolveRealPathForMatch(parsed.expectedMemoryDir)
  ) {
    return null;
  }

  const host = formatHostForUrl(info.host || '127.0.0.1');
  let resp;
  try {
    resp = await fetch(`http://${host}:${info.port}/health`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${info.token}`,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(parsed.timeoutMs),
    });
  } catch {
    return null;
  }
  if (resp.status !== 200) return null;

  let health;
  try {
    health = await resp.json();
  } catch {
    return null;
  }

  if (!matchesExpectedDaemon(info, health, parsed)) return null;

  const runningCodeVersion =
    (typeof health.codeVersion === 'string' && health.codeVersion.trim()) ||
    (typeof info.codeVersion === 'string' && info.codeVersion.trim()) ||
    '';
  return { ...info, ...(runningCodeVersion ? { codeVersion: runningCodeVersion } : {}), health };
}

async function stopUnmanagedDaemonForVersion(live, daemonFile, timeoutMs = 1500) {
  if (!live || live.health?.managed === true) return false;
  if (!Number.isInteger(live.port) || live.port <= 0 || !live.token) return false;
  if (!isLoopbackHost(live.host)) return false;

  const host = formatHostForUrl(live.host || '127.0.0.1');
  let shutdownResp = null;
  let shutdownOk = false;
  try {
    shutdownResp = await fetch(`http://${host}:${live.port}/api/v1/shutdown`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${live.token}`,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(Math.min(timeoutMs, 1500)),
    });
    shutdownOk = Boolean(shutdownResp?.ok);
  } catch {
    shutdownOk = false;
  }

  // Avoid signalling unrelated processes: only fall back to SIGTERM for an unmanaged
  // legacy daemon that explicitly lacks /api/v1/shutdown (HTTP 404) AND is re-verified
  // on /health with the exact same daemon token and PID.
  if (!shutdownOk && shutdownResp?.status === 404) {
    const verified = await probeLiveDaemon(daemonFile, Math.min(timeoutMs, 800));
    if (
      verified &&
      verified.health?.managed !== true &&
      Number.isInteger(live.pid) &&
      verified.pid === live.pid &&
      verified.health?.pid === live.pid &&
      verified.port === live.port &&
      verified.token === live.token &&
      live.pid !== process.pid
    ) {
      try {
        process.kill(live.pid, 'SIGTERM');
      } catch {
        // ignore SIGTERM fallback failure
      }
    }
  }

  const stopDeadline = Date.now() + 2500;
  while (Date.now() < stopDeadline) {
    const pidAlive = Number.isInteger(live.pid) ? isPidAlive(live.pid) : false;
    const curDesc = readDaemonDescriptor(daemonFile);
    const stillSame = curDesc && curDesc.pid === live.pid && curDesc.port === live.port;
    if (!pidAlive && !stillSame) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
}

export async function probeHealthyDaemon(daemonFile, timeoutMsOrOpts = 1500, maybeOpts = {}) {
  const parsed = parseProbeArgs(timeoutMsOrOpts, maybeOpts);
  const live = await probeLiveDaemon(daemonFile, parsed.timeoutMs, parsed);
  if (!live) return null;

  // Never stop a healthy managed daemon due to differing code versions or unmanaged clients.
  if (parsed.managed || live.health?.managed === true) {
    return live;
  }
  if (parsed.allowVersionRestart === false || process.env.AGY_PRIME_MEMORY_AUTO_RESTART === '0') {
    return live;
  }

  const runningCodeVersion =
    (typeof live.codeVersion === 'string' && live.codeVersion.trim()) ||
    (typeof live.health?.codeVersion === 'string' && live.health.codeVersion.trim()) ||
    '';
  const localCodeVersion = getCodeVersion();
  if (runningCodeVersion !== localCodeVersion) {
    await stopUnmanagedDaemonForVersion(live, daemonFile, parsed.timeoutMs);
    return null;
  }
  return live;
}

export async function waitForHealthyDaemon(daemonFile, timeoutMs = 15_000, opts = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(200, Math.min(1500, deadline - Date.now()));
    const healthy = await probeLiveDaemon(daemonFile, remaining, opts);
    if (healthy) return healthy;
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

const WORKSPACE_GUARDED_TOOLS = new Set([
  'memory_add',
  'memory_delete',
  'memory_distill_now',
  'memory_search',
  'memory_read_scene',
  'memory_list_scenes',
  'session_search',
  'session_read',
  'app_add_record',
  'app_retire_records',
  'app_restore_records',
  'app_distill_now',
]);

export async function dispatchToolCall(engine, name, rawArgs = {}, opts = {}) {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  const ok = (result, textSummary) => ({
    ok: true,
    result,
    ...(textSummary !== undefined ? { textSummary } : {}),
    isError: false,
  });

  if (
    WORKSPACE_GUARDED_TOOLS.has(name) &&
    isExcludedWorkspacePath([args, args?.workspace_path], engine.pluginConfig.excludedWorkspaces)
  ) {
    return ok({ skipped: true, reason: 'excluded_workspace', results: [] });
  }

  try {
    // ── Model-visible tools (11) ─────────────────────────────────────────
    if (name === 'memory_open_dashboard') {
      const snapshot = await engine.getOverviewSnapshot();
      const initialTab = args.tab || 'overview';
      const c = snapshot.status.counts;
      const vectorStatus = snapshot.status.vectorsReady
        ? 'ready'
        : snapshot.status.embedding?.source === 'off'
          ? 'off (FTS5)'
          : snapshot.status.embedding?.needsSetup
            ? 'FTS5 (unconfigured)'
            : 'warming';
      return ok(
        { ...snapshot, initialTab },
        `Prime Memory Workbench opened (active L1: ${c.l1Active}/${c.l1Total}, retired: ${c.l1Retired}, scenes: ${c.workScenes} work / ${c.chatScenes} chat, vectors: ${vectorStatus}).`,
      );
    }
    if (name === 'memory_search') return ok(await engine.searchL1(args));
    if (name === 'memory_read_scene') return ok(await engine.readScene(args));
    if (name === 'memory_list_scenes') return ok(await engine.listScenes());
    if (name === 'memory_add') return ok(await engine.addMemory(args));
    if (name === 'memory_delete') return ok(await engine.deleteMemory(args));
    if (name === 'memory_status') return ok(engine.getStatus());
    if (name === 'memory_distill_now') return ok(await engine.triggerDistill(args));
    if (name === 'session_search') return ok(await engine.searchSessions(args));
    if (name === 'session_read') return ok(engine.readSession(args));
    if (name === 'soul_control') return ok(engine.soul.controlFromAgent(args));

    // ── App-only tools (39) ──────────────────────────────────────────────
    if (name === 'app_overview') return ok(await engine.getOverviewSnapshot());
    if (name === 'app_list_records') return ok(await engine.listRecords(args));
    if (name === 'app_get_record') return ok(engine.getRecordById(args));
    if (name === 'app_graph_overview') return ok(engine.getGraphOverview(args));
    if (name === 'app_graph_expand') return ok(engine.expandGraphNode(args));
    if (name === 'app_add_record') return ok(await engine.addMemory(args));
    if (name === 'app_retire_records') return ok(await engine.deleteMemory(args));
    if (name === 'app_restore_records') return ok(await engine.restoreMemories(args));
    if (name === 'app_list_scenes') return ok(await engine.listScenes());
    if (name === 'app_read_scene') {
      const content = await engine.readScene(args);
      return ok({ name: args.name, content }, content);
    }
    if (name === 'app_recall_log') return ok(engine.getRecallLog(args));
    if (name === 'app_get_config') return ok(engine.getSanitizedConfig());
    if (name === 'app_save_config') {
      const saved = engine.updateConfig(args.patch || args);
      try {
        opts.onConfigSaved?.(saved);
      } catch {
        // non-fatal
      }
      return ok({ saved: true, config: saved });
    }
    if (name === 'app_tail_log') return ok(engine.readTailLog(args));
    if (name === 'app_distill_now') return ok(await engine.triggerDistill(args));
    if (name === 'app_ruminate_start') return ok(await engine.startRuminate());
    if (name === 'app_ruminate_cancel') return ok(engine.cancelRuminate());
    if (name === 'app_ruminate_status') return ok(engine.getRuminateStatus());
    if (name === 'app_soul_state') return ok(engine.soul.getDashboardState(args));
    if (name === 'app_soul_get_card') return ok(engine.soul.getCardDetail(args.id));
    if (name === 'app_soul_save_card') {
      if (typeof args.name !== 'string' || !args.name.trim()) {
        throw new Error('角色名称不能为空');
      }
      return ok(
        engine.soul.store.saveCard(args, { backup: true, allowOverwrite: args.isNew !== true }),
      );
    }
    if (name === 'app_soul_delete_card') return ok(engine.soul.deleteCard(args.id));
    if (name === 'app_soul_set_binding') return ok(engine.soul.setBinding(args));
    if (name === 'app_soul_preview') return ok(engine.soul.previewPrompt(args));
    if (name === 'app_soul_market_catalog') return ok(await engine.soul.getMarketCatalog(args));
    if (name === 'app_soul_market_detail') return ok(await engine.soul.getMarketDetail(args));
    if (name === 'app_soul_market_adopt') return ok(await engine.soul.adoptMarketCard(args));
    if (name === 'app_session_status') return ok(engine.getSessionIndexStatus());
    if (name === 'app_session_search') return ok(await engine.searchSessions(args));
    if (name === 'app_session_read') return ok(engine.readSession(args));
    if (name === 'app_session_reindex') return ok(await engine.reindexSessions(args));
    if (name === 'app_embedding_state') return ok(await engine.getEmbeddingState());
    if (name === 'app_embedding_download') return ok(engine.startEmbeddingDownload(args));
    if (name === 'app_embedding_cancel_download') return ok(engine.cancelEmbeddingDownload());
    if (name === 'app_embedding_delete_model') return ok(await engine.deleteEmbeddingModel(args));
    if (name === 'app_embedding_switch') return ok(engine.switchEmbeddingSource(args));
    if (name === 'app_embedding_reindex') return ok(engine.startEmbeddingReindex());
    if (name === 'app_embedding_cancel_reindex') return ok(engine.cancelEmbeddingReindex());
    if (name === 'app_embedding_cancel_runtime') return ok(engine.cancelEmbeddingRuntimeInstall());

    return {
      ok: false,
      error: `Unknown tool: ${name}`,
      isError: true,
      unknown: true,
    };
  } catch (err) {
    return {
      ok: false,
      error: redactLogText(err?.message || String(err)),
      isError: true,
    };
  }
}

function formatToolResultAsMcp(id, dispatchResult) {
  if (dispatchResult?.ok && !dispatchResult?.isError) {
    const data = dispatchResult.result;
    const isObj = data && typeof data === 'object' && !Array.isArray(data);
    const text =
      dispatchResult.textSummary ||
      (typeof data === 'string' ? data : JSON.stringify(data, null, 2));
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text }],
        ...(isObj ? { structuredContent: data } : {}),
      },
    };
  }
  const rawErr = String(dispatchResult?.error || 'Tool execution failed');
  const errText =
    dispatchResult?.unknown || rawErr.startsWith('Unknown tool:') ? rawErr : `Error: ${rawErr}`;
  return {
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text: errText }],
      isError: true,
    },
  };
}

function createMcpRequestHandler({ invokeTool }) {
  const writeMcp = (msg) => {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  };

  return async function handleMcpRequest(msg) {
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    try {
      if (method === 'initialize') {
        return writeMcp({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || '2024-11-05',
            capabilities: { tools: {}, resources: {} },
            serverInfo: SERVER_INFO,
          },
        });
      }

      if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        return;
      }

      if (method === 'ping') {
        if (!isNotification) writeMcp({ jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (method === 'resources/list') {
        return writeMcp({
          jsonrpc: '2.0',
          id,
          result: { resources: MCP_RESOURCES },
        });
      }

      if (method === 'resources/read') {
        const uri = params?.uri;
        if (uri !== APP_URI) {
          return writeMcp({
            jsonrpc: '2.0',
            id,
            error: { code: -32002, message: `Resource not found: ${uri}` },
          });
        }
        const html = readAppHtml();
        return writeMcp({
          jsonrpc: '2.0',
          id,
          result: {
            contents: [
              {
                uri: APP_URI,
                mimeType: APP_MIME,
                text: html,
                _meta: { ui: { prefersBorder: false } },
              },
            ],
          },
        });
      }

      if (method === 'tools/list') {
        return writeMcp({
          jsonrpc: '2.0',
          id,
          result: { tools: MCP_TOOLS },
        });
      }

      if (method === 'tools/call') {
        const name = params?.name;
        const args = params?.arguments || {};
        const dispatched = await invokeTool(name, args);
        return writeMcp(formatToolResultAsMcp(id, dispatched));
      }

      if (!isNotification) {
        writeMcp({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      }
    } catch (err) {
      if (!isNotification) {
        const safeMessage = redactLogText(err?.message || String(err));
        if (method === 'tools/call') {
          writeMcp({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `Error: ${safeMessage}` }],
              isError: true,
            },
          });
        } else {
          writeMcp({
            jsonrpc: '2.0',
            id,
            error: { code: -32603, message: safeMessage },
          });
        }
      }
    }
  };
}

export async function ensureDaemonRunning(cfg, timeoutMs = 20_000) {
  const managed = isManagedConfig(cfg);
  if (managed) {
    assertManagedDaemonConfig(cfg);
    const existing = await probeLiveDaemon(cfg._daemonFile, 1200, { cfg });
    if (existing) return existing;
    const foreign = await probeLiveDaemon(cfg._daemonFile, 1200);
    if (foreign) {
      const err = createHttpError(
        409,
        'daemon_binding_mismatch',
        'Existing live daemon does not match configured libraryBinding',
      );
      err.managed = true;
      throw err;
    }
  } else {
    const existing = await probeHealthyDaemon(cfg._daemonFile, 1200, {
      cfg,
      allowVersionRestart: true,
    });
    if (existing) return existing;
  }

  const daemonScript = path.resolve(__dirname, 'daemon.mjs');
  const childEnv = {
    ...process.env,
    ...(cfg?._configPath ? { AGY_PRIME_MEMORY_CONFIG: cfg._configPath } : {}),
  };
  let childExited = false;
  let childExitCode = null;
  const child = spawn(process.execPath, [daemonScript], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: childEnv,
  });
  const onChildExit = (code) => {
    childExited = true;
    childExitCode = code;
  };
  child.once('exit', onChildExit);
  child.unref();

  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const remaining = Math.max(200, Math.min(1500, deadline - Date.now()));
      const ready = await probeLiveDaemon(cfg._daemonFile, remaining, { cfg });
      if (ready) return ready;
      if (childExited) {
        const finalCheck = await probeLiveDaemon(cfg._daemonFile, 500, { cfg });
        if (finalCheck) return finalCheck;
        if (managed) {
          const foreign = await probeLiveDaemon(cfg._daemonFile, 500);
          if (foreign) {
            const err = createHttpError(
              409,
              'daemon_binding_mismatch',
              'Live daemon does not match configured libraryBinding',
            );
            err.managed = true;
            throw err;
          }
        }
        if (childExitCode !== 0) {
          const err = createHttpError(
            503,
            'daemon_startup_failed',
            `Prime Memory daemon exited with code ${childExitCode}`,
          );
          if (managed) err.managed = true;
          throw err;
        }
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  } finally {
    child.off('exit', onChildExit);
  }

  const err = createHttpError(
    504,
    'daemon_ready_timeout',
    managed
      ? 'Timed out waiting for managed Prime Memory daemon to become ready'
      : `Timed out waiting for Prime Memory daemon to become ready (${cfg._daemonFile})`,
  );
  if (managed) err.managed = true;
  throw err;
}

async function runStdioProxyMode(cfg, { initialDaemon = null } = {}) {
  const managed = isManagedConfig(cfg);
  const expectedBinding = managed ? normalizeExpectedBinding(cfg) : null;
  const expectedMemoryDir = getExpectedMemoryDir(cfg);
  let cachedDaemon =
    initialDaemon &&
    (!managed ||
      matchesExpectedDaemon(initialDaemon, initialDaemon.health, {
        managed,
        expectedBinding,
        expectedMemoryDir,
      }))
      ? initialDaemon
      : null;
  let ensurePromise = cachedDaemon
    ? null
    : ensureDaemonRunning(cfg).then((d) => {
        cachedDaemon = d;
        ensurePromise = null;
        return d;
      });
  // Attach no-op catch so an early stdin EOF before daemon ready doesn't emit unhandledRejection
  ensurePromise?.catch(() => {});

  const getDaemon = async (forceRefresh = false) => {
    if (!forceRefresh && cachedDaemon) {
      if (managed) {
        const cur = readDaemonDescriptor(cfg._daemonFile);
        const stillCurrent =
          cur &&
          cur.pid === cachedDaemon.pid &&
          cur.port === cachedDaemon.port &&
          cur.token === cachedDaemon.token &&
          cur.library_id === expectedBinding.library_id &&
          cur.generation === expectedBinding.generation;
        if (!stillCurrent) {
          cachedDaemon = null;
        }
      }
      if (cachedDaemon) return cachedDaemon;
    }
    if (!ensurePromise) {
      ensurePromise = ensureDaemonRunning(cfg)
        .then((d) => {
          cachedDaemon = d;
          ensurePromise = null;
          return d;
        })
        .catch((err) => {
          ensurePromise = null;
          throw err;
        });
    }
    return ensurePromise;
  };

  const callDaemonToolOnce = async (daemon, name, args) => {
    if (!isLoopbackHost(daemon.host)) {
      throw new Error('Refusing non-loopback daemon host');
    }
    const host = formatHostForUrl(daemon.host || '127.0.0.1');
    const resp = await fetch(`http://${host}:${daemon.port}/api/v1/tool`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${daemon.token}`,
      },
      redirect: 'error',
      body: JSON.stringify({ name, args }),
    });
    if (resp.status === 401) {
      const err = new Error('unauthorized');
      err.retryable = true;
      throw err;
    }
    let data = null;
    try {
      data = await resp.json();
    } catch {
      throw new Error(`Invalid JSON response from daemon (HTTP ${resp.status})`);
    }
    if (!resp.ok && !data?.isError) {
      throw new Error(data?.message || data?.error || `HTTP ${resp.status}`);
    }
    return data;
  };

  const invokeTool = async (name, args) => {
    let daemon = await getDaemon(false);
    try {
      return await callDaemonToolOnce(daemon, name, args);
    } catch (err) {
      const isNetworkOrAuth =
        err?.retryable ||
        err?.name === 'TypeError' ||
        /fetch failed|ECONNREFUSED|ECONNRESET|socket/i.test(String(err?.message || ''));
      if (!isNetworkOrAuth) {
        return { ok: false, error: redactLogText(err?.message || String(err)), isError: true };
      }
      cachedDaemon = null;
      daemon = await getDaemon(true);
      return await callDaemonToolOnce(daemon, name, args);
    }
  };

  const handleMcpRequest = createMcpRequestHandler({ invokeTool });

  // CRITICAL: Proxy mode NEVER touches or deletes agy-prime-memory-daemon.json or .lock!
  let pendingRpc = 0;
  let stdinClosed = false;
  let exiting = false;

  const exitProxyCleanly = () => {
    if (exiting) return;
    exiting = true;
    process.exit(0);
  };

  process.on('SIGINT', exitProxyCleanly);
  process.on('SIGTERM', exitProxyCleanly);

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    pendingRpc++;
    Promise.resolve(handleMcpRequest(parsed))
      .catch(() => {})
      .finally(() => {
        pendingRpc = Math.max(0, pendingRpc - 1);
        if (stdinClosed && pendingRpc === 0) {
          exitProxyCleanly();
        }
      });
  });

  rl.on('close', () => {
    stdinClosed = true;
    if (pendingRpc === 0) {
      exitProxyCleanly();
    } else {
      setTimeout(exitProxyCleanly, 5000).unref();
    }
  });
}

export async function startDaemonEngineServer({
  cfg = loadPluginConfig(),
  httpOnly = false,
  onCleanup = null,
  installCrashHandlers = false,
} = {}) {
  const managed = isManagedConfig(cfg);
  const managedInfo = managed ? assertManagedDaemonConfig(cfg) : null;
  const expectedBinding = managedInfo?.binding || null;
  const token = crypto.randomBytes(24).toString('hex');
  const localProxyToken = crypto.randomBytes(24).toString('hex');
  const native = cfg.kernel === 'independent';
  if (!native) await import('./esm-shim-register.mjs');
  const { PrimeMemoryEngine } = await import(native ? './core-engine.mjs' : './engine.mjs');
  const engine = new PrimeMemoryEngine(cfg);
  const listenHost = normalizeListenHost(cfg.daemon?.host, engine.logger);
  const startedAt = Date.now();
  const codeVersion = getCodeVersion();

  let boundPort = 0;
  let publishedDescriptor = false;
  let publishedHostDescriptor = false;
  let writeDaemonState = () => {};
  let requestShutdown = null;

  const httpServer = http.createServer(async (req, res) => {
    try {
      const addrInfo = httpServer.address();
      const activePort = boundPort || (typeof addrInfo === 'object' && addrInfo ? addrInfo.port : 0);
      if (!isAllowedLocalHost(req.headers.host, activePort, listenHost)) {
        return sendJson(res, 403, { error: 'forbidden_host' });
      }

      let url;
      try {
        url = new URL(req.url || '/', 'http://127.0.0.1');
      } catch (err) {
        if (err instanceof TypeError) {
          throw createHttpError(400, 'bad_request', 'Malformed request URL');
        }
        throw err;
      }

      const auth = req.headers.authorization || '';
      if (url.pathname === '/v1/chat/completions') {
        if (!verifyBearerToken(auth, localProxyToken)) {
          return sendJson(res, 401, { error: 'unauthorized' });
        }
        if (req.method !== 'POST') {
          return sendJson(res, 404, { error: 'not_found' });
        }
        const body = await readJsonBody(req, 4 * 1024 * 1024);
        const completion = await runSerializedAgy(() =>
          invokeAgyCliCompletion(body, engine.pluginConfig.distill.agyCli, engine.logger),
        );
        return sendJson(res, 200, completion);
      }

      if (native && !verifyBearerToken(auth, token) && auth.startsWith('Bearer ')) {
        if (!engine.store?.db) return sendJson(res, 503, { ok: false, error: 'daemon_not_ready' });
        const project = authorizeProject(engine.store,auth.slice(7));
        if (project) {
          if (req.method==='GET' && url.pathname==='/api/v1/self-check')
            return sendJson(res,200,projectSelfCheck(engine.store,project));
          if (req.method!=='POST' || !url.pathname.startsWith('/api/v2/project/'))
            return sendJson(res,403,{error:'forbidden_route'});
          const body=await readJsonBody(req,EXTERNAL_API_MAX_BYTES,undefined,true);
          return sendJson(res,200,projectRequest(engine,auth.slice(7),url.pathname,body));
        }
        if (url.pathname.startsWith('/api/v2/project/')) {
          engine.store.authorize(auth.slice(7));
          return sendJson(res,403,{error:'project_grant_required'});
        }
        const grant = engine.store.authorize(auth.slice(7));
        const context = grant.rights.includes('context') && grant.rights.includes('read') &&
          engine.pluginConfig.mode !== 'off' && engine.pluginConfig.recall.enabled;
        if (req.method === 'GET' && ['/api/v1/self-check', '/health'].includes(url.pathname)) {
          return sendJson(res, 200, { ok: true, ready: engine.ready, pid: process.pid, ...engine.store.identity(),
            source_id: grant.source, grant_id: grant.grant_id, capabilities,
            ...(context?{visible_count:contextCount(engine.store)}:{}),
            rights: context?grant.rights:grant.rights.filter(r=>r!=='context') });
        }
        if (req.method !== 'POST') return sendJson(res, 403, { error: 'forbidden_route' });
        const body = await readJsonBody(req, EXTERNAL_API_MAX_BYTES);
        if (url.pathname === '/api/v2/context' && (!context ||
            engine.pluginConfig.mode === 'off' || !engine.pluginConfig.recall.enabled)) {
          return sendJson(res,403,{ error:'context_not_authorized' });
        }
        if (grant.grant_id!==engine.store.authorize(auth.slice(7)).grant_id)
          return sendJson(res,401,{error:'unauthorized'});
        const [code, result] = hostRequest(engine.store, grant, url.pathname, body);
        return sendJson(res, code, result);
      }
      if (!verifyBearerToken(auth, token)) {
        return sendJson(res, 401, { error: 'unauthorized' });
      }
      if (native && (/^\/api\/v2\//.test(url.pathname) || url.pathname.startsWith('/api/v1/memory/'))) {
        return sendJson(res, 403, { error: 'source_grant_required' });
      }

      if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/api/v1/self-check')) {
        if (!engine.ready || (native && !engine.store?.db)) {
          return sendJson(res, 200, {
            ok: true,
            ready: false,
            pid: process.pid,
            kernel: cfg.kernel,
            dshMemoryDir: engine.dataDir || cfg.dshMemoryDir || '',
            memoryDir: engine.dataDir || cfg.memoryDir || cfg.dshMemoryDir || '',
            codeVersion,
            ...(managed ? { managed: true } : {}),
          });
        }
        const sc = engine.getSelfCheck();
        return sendJson(res, 200, {
          ...sc,
          pid: process.pid,
          ready: Boolean(sc.ready),
          memoryDir: sc.memoryDir || engine.dataDir || cfg.memoryDir || cfg.dshMemoryDir || '',
          codeVersion,
          ...(managed ? { managed: true } : {}),
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/shutdown') {
        let triggered = false;
        let fallbackTimer = null;
        const triggerShutdown = () => {
          if (triggered) return;
          triggered = true;
          if (fallbackTimer) {
            clearTimeout(fallbackTimer);
            fallbackTimer = null;
          }
          try {
            requestShutdown?.();
          } catch {
            // ignore
          }
        };
        res.once('finish', triggerShutdown);
        fallbackTimer = setTimeout(triggerShutdown, 150);
        fallbackTimer.unref?.();
        sendJson(res, 200, { ok: true, shuttingDown: true });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/tool') {
        const body = await readJsonBody(req, 2 * 1024 * 1024);
        const name = typeof body?.name === 'string' ? body.name.trim() : '';
        if (!name) {
          return sendJson(res, 400, { ok: false, error: 'tool_name_required', isError: true });
        }
        const args =
          body?.args && typeof body.args === 'object' && !Array.isArray(body.args)
            ? body.args
            : body?.arguments && typeof body.arguments === 'object' && !Array.isArray(body.arguments)
              ? body.arguments
              : {};
        if (
          (native && engine.store.managed([args,body])) ||
          WORKSPACE_GUARDED_TOOLS.has(name) &&
          isExcludedWorkspacePath(
            [args, args?.workspace_path, body?.workspacePath, body?.cwd],
            engine.pluginConfig.excludedWorkspaces,
          )
        ) {
          return sendJson(res, 200, {
            ok: true,
            result: { skipped: true, reason: 'excluded_workspace', results: [] },
            isError: false,
          });
        }
        if (name === 'memory_add' || name === 'memory_search') {
          const hostWorkspace = workspaceOf({ workspacePath: body.workspacePath, cwd: body.cwd });
          const toolWorkspace = workspaceOf({ workspacePath: args.workspacePath || args.workspace_path, cwd: args.cwd });
          if (hostWorkspace && toolWorkspace && hostWorkspace !== toolWorkspace) {
            return sendJson(res, 400, { ok: false, error: 'workspace_mismatch', isError: true });
          }
          args.workspacePath = hostWorkspace || toolWorkspace;
        }
        if (engine.pluginConfig.kernel === 'independent' &&
            ['session_search','session_read','app_session_search','app_session_read'].includes(name)) {
          const host = workspaceOf(body);
          const scope = workspaceOf(args);
          const filter = args.source === 'jarvis2' ? workspaceOf({ workspacePath: args.workspace }) : '';
          if (new Set([host, scope, filter].filter(Boolean)).size > 1) {
            return sendJson(res, 400, { ok: false, error: 'workspace_mismatch', isError: true });
          }
          if (host || scope || filter) args.workspacePath = host || scope || filter;
        }
        if (name === 'app_session_read' && body.workspacePath) {
          args.readbackPath = body.workspacePath;
        }
        const out = await dispatchToolCall(engine, name, args, {
          onConfigSaved: () => writeDaemonState(),
        });
        return sendJson(
          res,
          200,
          out.ok
            ? {
                ok: true,
                result: out.result,
                ...(out.textSummary !== undefined ? { textSummary: out.textSummary } : {}),
                isError: false,
              }
            : {
                ok: false,
                error: out.error,
                isError: true,
              },
        );
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/ingest') {
        const body = await readJsonBody(req, 4 * 1024 * 1024);
        const hasWs = typeof body?.workspacePath === 'string' && body.workspacePath.trim().length > 0;
        const explicitNone = body?.workspaceScope === 'none';
        if (!hasWs && !explicitNone) {
          return sendJson(res, 400, { ok: false, error: 'workspace_required' });
        }
        if (!native && isExcludedWorkspacePath(body, engine.pluginConfig.excludedWorkspaces)) {
          return sendJson(res, 200, { ok: true, skipped: true, reason: 'excluded_workspace' });
        }
        const result = await engine.ingestExternalTurns(body);
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/memory/upsert') {
        const body = await readJsonBody(req, EXTERNAL_API_MAX_BYTES);
        if (
          isExcludedWorkspacePath(
            [body, body?.workspace_path, body?.metadata],
            engine.pluginConfig.excludedWorkspaces,
          )
        ) {
          return sendJson(res, 200, { ok: true, skipped: true, reason: 'excluded_workspace' });
        }
        const result = await engine.upsertExternalMemory(body);
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/memory/retire') {
        const body = await readJsonBody(req, EXTERNAL_API_MAX_BYTES);
        const result = await engine.retireExternalMemory(body);
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && url.pathname === '/hook/session-start') {
        const body = await readJsonBody(req);
        if (native ? engine.excluded(body) : isExcludedWorkspacePath(body, engine.pluginConfig.excludedWorkspaces)) {
          return sendJson(res, 200, {});
        }
        const result = await engine.handleSessionStart(body, commit => res.once('finish', commit));
        if (res.destroyed) return;
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && url.pathname === '/hook/pre-invocation') {
        const body = await readJsonBody(req);
        if (native ? engine.excluded(body) : isExcludedWorkspacePath(body, engine.pluginConfig.excludedWorkspaces)) {
          return sendJson(res, 200, {});
        }
        // A cancelled client must not consume a revision it never received.
        const result = await engine.handlePreInvocation(body, commit => res.once('finish', commit));
        if (res.destroyed) return;
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && url.pathname === '/hook/stop') {
        const body = await readJsonBody(req);
        if (native ? engine.excluded(body) : isExcludedWorkspacePath(body, engine.pluginConfig.excludedWorkspaces)) {
          return sendJson(res, 200, {});
        }
        sendJson(res, 200, {});
        setImmediate(async () => {
          try {
            await engine.ingestTranscript({
              ...body,
              conversationId: body?.conversationId,
              transcriptPath: body?.transcriptPath,
              force: false,
            });
          } catch {
            engine.logger.warn('[agy-prime-memory] transcript ingestion failed');
          }
        });
        return;
      }

      return sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      if (native && err?.code?.startsWith('ERR_SQLITE')) return sendJson(res, 503, { ok: false, error: 'storage_unavailable' });
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      const safeMessage = redactLogText(err?.message || 'Internal error');
      if (status >= 500) {
        engine.logger.error(`[agy-prime-memory] HTTP error: ${safeMessage}`);
      }
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        const headers = status === 413 || status === 408 ? { Connection: 'close' } : {};
        sendJson(
          res,
          status,
          {
            ok: false,
            error:
              err?.code ||
              (status === 413
                ? 'payload_too_large'
                : status === 408
                  ? 'request_timeout'
                  : status === 400
                    ? 'bad_request'
                    : 'internal_error'),
            message: safeMessage,
          },
          headers,
        );
      }
    }
  });

  const cleanupDaemonState = () => {
    if (native && publishedHostDescriptor) {
      const endpoint = path.join(engine.dataDir, 'prime-host.json');
      try {
        const old = JSON.parse(fs.readFileSync(endpoint, 'utf8'));
        if (old.pid === process.pid && old.port === boundPort) fs.unlinkSync(endpoint);
      } catch { /* No descriptor was published. */ }
    }
    if (publishedDescriptor) {
      try {
        if (fs.existsSync(cfg._daemonFile)) {
          const cur = JSON.parse(fs.readFileSync(cfg._daemonFile, 'utf8'));
          if (cur.pid === process.pid && cur.port === boundPort && cur.token === token) {
            fs.unlinkSync(cfg._daemonFile);
          }
        }
      } catch {
        // ignore
      }
    }
    try {
      onCleanup?.();
    } catch {
      // ignore
    }
  };

  let crashing = false;
  const onProcessExit = () => {
    cleanupDaemonState();
    try {
      if (native) engine.store?.close?.();
    } catch {
      // ignore
    }
  };
  const onFatalCrash = (kind, err) => {
    if (crashing) return;
    crashing = true;
    cleanupDaemonState();
    try {
      if (native) engine.store?.close?.();
    } catch {
      // ignore
    }
    if (managed) {
      process.stderr.write(`${formatRedactedCrashSummary(kind, err)}\n`);
    } else {
      const safeMsg = redactLogText(err?.message || String(err || 'unknown error'));
      process.stderr.write(`[agy-prime-memory] Daemon fatal ${kind}: ${safeMsg}\n`);
    }
    process.exit(1);
  };
  const onUncaughtException = (err) => onFatalCrash('uncaughtException', err);
  const onUnhandledRejection = (reason) => onFatalCrash('unhandledRejection', reason);

  const signals = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM'];
  const removeLifecycleListeners = () => {
    if (requestShutdown) {
      for (const signal of signals) process.off(signal, requestShutdown);
    }
    process.off('exit', onProcessExit);
    if (installCrashHandlers) {
      process.off('uncaughtException', onUncaughtException);
      process.off('unhandledRejection', onUnhandledRejection);
    }
  };

  process.on('exit', onProcessExit);
  if (installCrashHandlers) {
    process.on('uncaughtException', onUncaughtException);
    process.on('unhandledRejection', onUnhandledRejection);
  }

  let port = 0;
  try {
    await new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(cfg.daemon.port || 0, listenHost, resolve);
    });

    const addr = httpServer.address();
    port = typeof addr === 'object' && addr ? addr.port : 0;
    boundPort = port;
    const localProxyBaseUrl = `http://${formatHostForUrl(listenHost)}:${port}/v1`;

    writeDaemonState = () => {
      const sc = engine.getSelfCheck();
      if (native) {
        publishedHostDescriptor = true;
        atomicWriteTextSync(
          path.join(engine.dataDir, 'prime-host.json'),
          JSON.stringify({ ...engine.store.identity(), ready: engine.ready, port, host: listenHost, pid: process.pid }),
          { mode: 0o600 },
        );
      }
      publishedDescriptor = true;
      atomicWriteTextSync(
        cfg._daemonFile,
        `${JSON.stringify(
          {
            port,
            host: listenHost,
            token,
            pid: process.pid,
            ready: Boolean(engine.ready),
            codeVersion,
            ...(native ? engine.store.identity() : {}),
            configPath: sc.configPath,
            dshMemoryDir: sc.dshMemoryDir,
            soulDataDir: sc.soulDataDir,
            excludedWorkspaces: sc.excludedWorkspaces,
            startedAt,
          },
          null,
          2,
        )}\n`,
        { mode: 0o600 },
      );
    };

    await engine.init({ localProxyBaseUrl, localProxyToken });
    if (expectedBinding) {
      const actual = engine.store?.identity?.();
      if (
        !actual ||
        actual.library_id !== expectedBinding.library_id ||
        actual.generation !== expectedBinding.generation
      ) {
        const err = createHttpError(
          409,
          'library_binding_mismatch',
          'Opened library identity does not match configured libraryBinding',
        );
        err.managed = true;
        throw err;
      }
    }
    writeDaemonState();
  } catch (err) {
    removeLifecycleListeners();
    cleanupDaemonState();
    try {
      httpServer.close();
    } catch {
      // ignore
    }
    await engine.dispose().catch(() => {});
    throw err;
  }

  const handleMcpRequest = createMcpRequestHandler({
    invokeTool: (name, args) =>
      dispatchToolCall(engine, name, args, {
        onConfigSaved: () => writeDaemonState(),
      }),
  });

  let shuttingDown = false;
  const shutdown = async ({ exitProcess = true } = {}) => {
    if (shuttingDown) return;
    shuttingDown = true;
    removeLifecycleListeners();
    cleanupDaemonState();
    try {
      httpServer.close();
    } catch {
      // ignore
    }
    await engine.dispose();
    if (exitProcess) {
      process.exit(0);
    }
  };
  requestShutdown = () => void shutdown({ exitProcess: true });

  for (const signal of signals) process.on(signal, requestShutdown);

  if (!httpOnly) {
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed);
        void handleMcpRequest(parsed);
      } catch {
        // ignore non-JSON lines
      }
    });
    rl.on('close', () => void shutdown());
  } else {
    process.stderr.write(
      `[agy-prime-memory] HTTP-only daemon listening on ${formatHostForUrl(listenHost)}:${port} (pid=${process.pid})\n`,
    );
  }

  return { httpServer, engine, port, host: listenHost, token, shutdown };
}

function detectManagedFromConfigFile() {
  try {
    const cfgPath = resolveConfigPath();
    if (!cfgPath || !fs.existsSync(cfgPath)) return false;
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
    return Boolean(
      raw &&
        typeof raw === 'object' &&
        !Array.isArray(raw) &&
        raw.libraryBinding !== undefined &&
        raw.libraryBinding !== null,
    );
  } catch {
    return false;
  }
}

export function handleFatalStartupError(err, opts = {}) {
  let managed = Boolean(opts?.managed || err?.managed);
  if (!managed) {
    try {
      managed = isManagedConfig(loadPluginConfig());
    } catch {
      managed = detectManagedFromConfigFile();
    }
  }
  if (managed) {
    process.stderr.write(`${formatRedactedCrashSummary('startup_error', err)}\n`);
    process.exit(1);
  }
  if (err?.code === 'ENGINE_PACKAGE_MISSING' || /dsh-prime-memory/i.test(String(err?.message || ''))) {
    process.stderr.write(
      `[agy-prime-memory] Startup failed: core engine package (dsh-prime-memory) is missing or incomplete.\n` +
        `[agy-prime-memory] Details: ${redactLogText(err?.message || err)}\n` +
        `[agy-prime-memory] Fix:\n` +
        `  1. Run \`npm install\` or \`node ./scripts/setup.mjs --target=data\` in the plugin directory; or\n` +
        `  2. Set \`dshPrimeMemoryPkg\` in config.json to a valid dsh-prime-memory installation path.\n`,
    );
  } else {
    process.stderr.write(
      `[agy-prime-memory] Fatal startup error: ${redactLogText(err?.stack || err?.message || err)}\n`,
    );
  }
  process.exit(1);
}

const STANDALONE_STALE_EMPTY_LOCK_MS = 3_000;

function readLockPid(lockFile) {
  try {
    const raw = fs.readFileSync(lockFile, 'utf8').trim();
    if (!raw) return null;
    if (/^\d+$/.test(raw)) return Number.parseInt(raw, 10);
    const parsed = JSON.parse(raw);
    if (predatesBoot(parsed?.startedAt)) return 0;
    return Number.isInteger(parsed?.pid) ? parsed.pid : null;
  } catch {
    return null;
  }
}

function tryAcquireLockOnce(lockFile) {
  try {
    const fd = fs.openSync(lockFile, 'wx');
    try {
      fs.writeFileSync(
        fd,
        `${JSON.stringify({ pid: process.pid, startedAt: Date.now() })}\n`,
        'utf8',
      );
    } catch (writeErr) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
      try {
        fs.unlinkSync(lockFile);
      } catch {
        // ignore
      }
      throw writeErr;
    }
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if (err?.code === 'EEXIST') return false;
    throw err;
  }
}

function releaseOwnedLock(lockFile) {
  try {
    if (fs.existsSync(lockFile) && readLockPid(lockFile) === process.pid) {
      fs.unlinkSync(lockFile);
    }
  } catch {
    // ignore
  }
}

async function probeExistingForStartup(cfg) {
  if (isManagedConfig(cfg)) {
    const live = await probeLiveDaemon(cfg._daemonFile, 1200, { cfg });
    if (live) return live;
    const foreign = await probeLiveDaemon(cfg._daemonFile, 1200);
    if (foreign) {
      const err = createHttpError(
        409,
        'daemon_binding_mismatch',
        'Existing live daemon does not match configured libraryBinding',
      );
      err.managed = true;
      throw err;
    }
    return null;
  }
  return probeHealthyDaemon(cfg._daemonFile, 1200, { cfg, allowVersionRestart: true });
}

async function acquireStandaloneLock(cfg, lockFile) {
  if (isManagedConfig(cfg)) {
    assertManagedDaemonConfig(cfg);
  } else {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  }
  const existing = await probeExistingForStartup(cfg);
  if (existing) {
    return { acquired: false, existingDaemon: existing };
  }

  let acquired = tryAcquireLockOnce(lockFile);
  if (!acquired) {
    let lockPid = readLockPid(lockFile);
    if (lockPid === null) {
      await new Promise((r) => setTimeout(r, 60));
      lockPid = readLockPid(lockFile);
    }

    let isStale = false;
    if (lockPid !== null) {
      isStale = !isPidAlive(lockPid);
    } else {
      try {
        const stat = fs.statSync(lockFile);
        isStale = Date.now() - stat.mtimeMs > STANDALONE_STALE_EMPTY_LOCK_MS;
      } catch (statErr) {
        isStale = statErr?.code === 'ENOENT';
      }
    }

    if (isStale) {
      const staleTmp = `${lockFile}.stale.${process.pid}.${Date.now()}`;
      let wonRename = false;
      let alreadyGone = false;
      try {
        fs.renameSync(lockFile, staleTmp);
        wonRename = true;
      } catch (renameErr) {
        if (renameErr?.code === 'ENOENT') alreadyGone = true;
      }

      if (wonRename) {
        const renamedPid = readLockPid(staleTmp);
        if (renamedPid !== null && renamedPid !== process.pid && isPidAlive(renamedPid)) {
          try {
            fs.renameSync(staleTmp, lockFile);
          } catch {
            try {
              fs.unlinkSync(staleTmp);
            } catch {
              // ignore
            }
          }
        } else {
          try {
            fs.unlinkSync(staleTmp);
          } catch {
            // ignore
          }
          const healthyAfterClean = await probeExistingForStartup(cfg);
          if (healthyAfterClean) {
            return { acquired: false, existingDaemon: healthyAfterClean };
          }
          acquired = tryAcquireLockOnce(lockFile);
        }
      } else if (alreadyGone) {
        const healthyAfterGone = await probeExistingForStartup(cfg);
        if (healthyAfterGone) {
          return { acquired: false, existingDaemon: healthyAfterGone };
        }
        acquired = tryAcquireLockOnce(lockFile);
      }
    }
  }

  if (acquired) {
    return { acquired: true, existingDaemon: null };
  }

  const readyDaemon = await waitForHealthyDaemon(cfg._daemonFile, 5_000, { cfg });
  return { acquired: false, existingDaemon: readyDaemon };
}

export async function runServerMain() {
  if (process.env.PRIME_MEMORY_BYPASS === '1') {
    return runBypassMcpStub();
  }

  const cfg = loadPluginConfig();
  if (isManagedConfig(cfg)) {
    assertManagedDaemonConfig(cfg);
  }
  const httpOnly = process.argv.includes('--http-only');
  const forceStandalone = process.env.AGY_PRIME_MEMORY_STANDALONE === '1';
  const forceProxy =
    process.argv.includes('--proxy') || process.env.AGY_PRIME_MEMORY_USE_DAEMON === '1';

  if (!httpOnly && (forceProxy || !forceStandalone)) {
    return runStdioProxyMode(cfg);
  }

  if (forceStandalone && !httpOnly) {
    const lockFile =
      cfg._lockFile || path.join(cfg.dshMemoryDir, 'agy-prime-memory-daemon.lock');
    const lockRes = await acquireStandaloneLock(cfg, lockFile);
    if (!lockRes.acquired) {
      if (lockRes.existingDaemon) {
        return runStdioProxyMode(cfg, { initialDaemon: lockRes.existingDaemon });
      }
      throw new Error(
        `Another Prime Memory instance holds lock (${lockFile}); refusing standalone boot to prevent SQLite races.`,
      );
    }
    try {
      return await startDaemonEngineServer({
        cfg,
        httpOnly: false,
        onCleanup: () => releaseOwnedLock(lockFile),
        installCrashHandlers: true,
      });
    } catch (bootErr) {
      releaseOwnedLock(lockFile);
      throw bootErr;
    }
  }

  await startDaemonEngineServer({ cfg, httpOnly, installCrashHandlers: true });
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    const entryReal = fs.realpathSync.native(path.resolve(process.argv[1]));
    const selfReal = fs.realpathSync.native(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? entryReal.toLowerCase() === selfReal.toLowerCase()
      : entryReal === selfReal;
  } catch {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  }
}

if (isDirectEntry()) {
  runServerMain().catch(handleFatalStartupError);
}
