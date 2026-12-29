import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadPluginConfig } from './config.mjs';
import { PrimeMemoryEngine, atomicWriteTextSync } from './engine.mjs';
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
        source: { type: 'string', enum: ['all', 'agy', 'dsh'], description: 'Filter by source (default all)' },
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
      properties: { ids: { type: 'array', items: { type: 'string' } } },
      required: ['ids'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_restore_records',
    description: 'Restore retired L1 records back into active FTS5 + vector search.',
    inputSchema: {
      type: 'object',
      properties: { ids: { type: 'array', items: { type: 'string' } } },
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
        source: { type: 'string', enum: ['all', 'agy', 'dsh'] },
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

function readJsonBody(req, maxBytes = 2 * 1024 * 1024, timeoutMs = JSON_BODY_READ_TIMEOUT_MS) {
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
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      cleanup();
      if (!raw) {
        resolve({});
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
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

async function main() {
  if (process.env.PRIME_MEMORY_BYPASS === '1') {
    return runBypassMcpStub();
  }

  const cfg = loadPluginConfig();
  const token = crypto.randomBytes(24).toString('hex');
  const localProxyToken = crypto.randomBytes(24).toString('hex');
  const engine = new PrimeMemoryEngine(cfg);
  const listenHost = normalizeListenHost(cfg.daemon?.host, engine.logger);

  let boundPort = 0;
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

      if (!verifyBearerToken(auth, token)) {
        return sendJson(res, 401, { error: 'unauthorized' });
      }

      if (req.method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, { ok: true, ready: engine.ready, pid: process.pid });
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/memory/upsert') {
        const body = await readJsonBody(req, EXTERNAL_API_MAX_BYTES);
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
        const result = await engine.handleSessionStart(body);
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && url.pathname === '/hook/pre-invocation') {
        const body = await readJsonBody(req);
        const result = await engine.handlePreInvocation(body);
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && url.pathname === '/hook/stop') {
        const body = await readJsonBody(req);
        sendJson(res, 200, {});
        setImmediate(() => {
          engine
            .ingestTranscript({
              conversationId: body?.conversationId,
              transcriptPath: body?.transcriptPath,
              force: false,
            })
            .catch((err) => engine.logger.warn(`[agy-prime-memory] async ingest failed: ${err.message}`));
        });
        return;
      }

      return sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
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

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(cfg.daemon.port || 0, listenHost, resolve);
  });

  const addr = httpServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  boundPort = port;
  const localProxyBaseUrl = `http://${formatHostForUrl(listenHost)}:${port}/v1`;

  const writeDaemonState = () => {
    atomicWriteTextSync(
      cfg._daemonFile,
      `${JSON.stringify({ pid: process.pid, host: listenHost, port, token, startedAt: Date.now() }, null, 2)}\n`,
      { mode: 0o600 },
    );
  };

  const cleanupDaemonState = () => {
    try {
      if (fs.existsSync(cfg._daemonFile)) {
        const cur = JSON.parse(fs.readFileSync(cfg._daemonFile, 'utf8'));
        if (cur.pid === process.pid) fs.unlinkSync(cfg._daemonFile);
      }
    } catch {
      // ignore
    }
  };

  await engine.init({ localProxyBaseUrl, localProxyToken });
  writeDaemonState();

  const writeMcp = (msg) => {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  };

  const okToolResult = (id, data, textSummary) => {
    const isObj = data && typeof data === 'object' && !Array.isArray(data);
    const text = textSummary || (typeof data === 'string' ? data : JSON.stringify(data, null, 2));
    writeMcp({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text }],
        ...(isObj ? { structuredContent: data } : {}),
      },
    });
  };

  async function handleMcpRequest(msg) {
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
          return okToolResult(
            id,
            { ...snapshot, initialTab },
            `Prime Memory Workbench opened (active L1: ${c.l1Active}/${c.l1Total}, retired: ${c.l1Retired}, scenes: ${c.workScenes} work / ${c.chatScenes} chat, vectors: ${vectorStatus}).`,
          );
        }

        // Model tools
        if (name === 'memory_search') return okToolResult(id, await engine.searchL1(args));
        if (name === 'memory_read_scene') return okToolResult(id, await engine.readScene(args));
        if (name === 'memory_list_scenes') return okToolResult(id, await engine.listScenes());
        if (name === 'memory_add') return okToolResult(id, await engine.addMemory(args));
        if (name === 'memory_delete') return okToolResult(id, await engine.deleteMemory(args));
        if (name === 'memory_status') return okToolResult(id, engine.getStatus());
        if (name === 'memory_distill_now') return okToolResult(id, await engine.triggerDistill(args));
        if (name === 'session_search') return okToolResult(id, await engine.searchSessions(args));
        if (name === 'session_read') return okToolResult(id, engine.readSession(args));
        if (name === 'soul_control') return okToolResult(id, engine.soul.controlFromAgent(args));

        // App-only tools
        if (name === 'app_overview') return okToolResult(id, await engine.getOverviewSnapshot());
        if (name === 'app_list_records') return okToolResult(id, await engine.listRecords(args));
        if (name === 'app_get_record') return okToolResult(id, engine.getRecordById(args));
        if (name === 'app_graph_overview') return okToolResult(id, engine.getGraphOverview(args));
        if (name === 'app_graph_expand') return okToolResult(id, engine.expandGraphNode(args));
        if (name === 'app_add_record') return okToolResult(id, await engine.addMemory(args));
        if (name === 'app_retire_records') return okToolResult(id, await engine.deleteMemory(args));
        if (name === 'app_restore_records') return okToolResult(id, await engine.restoreMemories(args));
        if (name === 'app_list_scenes') return okToolResult(id, await engine.listScenes());
        if (name === 'app_read_scene') {
          const content = await engine.readScene(args);
          return okToolResult(id, { name: args.name, content }, content);
        }
        if (name === 'app_recall_log') return okToolResult(id, engine.getRecallLog(args));
        if (name === 'app_get_config') return okToolResult(id, engine.getSanitizedConfig());
        if (name === 'app_save_config') {
          const saved = engine.updateConfig(args.patch || args);
          return okToolResult(id, { saved: true, config: saved });
        }
        if (name === 'app_tail_log') return okToolResult(id, engine.readTailLog(args));
        if (name === 'app_distill_now') return okToolResult(id, await engine.triggerDistill(args));
        if (name === 'app_ruminate_start') return okToolResult(id, await engine.startRuminate());
        if (name === 'app_ruminate_cancel') return okToolResult(id, engine.cancelRuminate());
        if (name === 'app_ruminate_status') return okToolResult(id, engine.getRuminateStatus());
        if (name === 'app_soul_state') return okToolResult(id, engine.soul.getDashboardState(args));
        if (name === 'app_soul_get_card') return okToolResult(id, engine.soul.getCardDetail(args.id));
        if (name === 'app_soul_save_card') {
          if (typeof args.name !== 'string' || !args.name.trim()) {
            throw new Error('角色名称不能为空');
          }
          return okToolResult(
            id,
            engine.soul.store.saveCard(args, { backup: true, allowOverwrite: args.isNew !== true }),
          );
        }
        if (name === 'app_soul_delete_card') return okToolResult(id, engine.soul.deleteCard(args.id));
        if (name === 'app_soul_set_binding') return okToolResult(id, engine.soul.setBinding(args));
        if (name === 'app_soul_preview') return okToolResult(id, engine.soul.previewPrompt(args));
        if (name === 'app_soul_market_catalog') return okToolResult(id, await engine.soul.getMarketCatalog(args));
        if (name === 'app_soul_market_detail') return okToolResult(id, await engine.soul.getMarketDetail(args));
        if (name === 'app_soul_market_adopt') return okToolResult(id, await engine.soul.adoptMarketCard(args));
        if (name === 'app_session_status') return okToolResult(id, engine.getSessionIndexStatus());
        if (name === 'app_session_search') return okToolResult(id, await engine.searchSessions(args));
        if (name === 'app_session_read') return okToolResult(id, engine.readSession(args));
        if (name === 'app_session_reindex') return okToolResult(id, await engine.reindexSessions(args));
        if (name === 'app_embedding_state') return okToolResult(id, await engine.getEmbeddingState());
        if (name === 'app_embedding_download') return okToolResult(id, engine.startEmbeddingDownload(args));
        if (name === 'app_embedding_cancel_download') return okToolResult(id, engine.cancelEmbeddingDownload());
        if (name === 'app_embedding_delete_model') return okToolResult(id, await engine.deleteEmbeddingModel(args));
        if (name === 'app_embedding_switch') return okToolResult(id, engine.switchEmbeddingSource(args));
        if (name === 'app_embedding_reindex') return okToolResult(id, engine.startEmbeddingReindex());
        if (name === 'app_embedding_cancel_reindex') return okToolResult(id, engine.cancelEmbeddingReindex());
        if (name === 'app_embedding_cancel_runtime') return okToolResult(id, engine.cancelEmbeddingRuntimeInstall());

        return writeMcp({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Unknown tool: ${name}` }],
            isError: true,
          },
        });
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
  }

  const httpOnly = process.argv.includes('--http-only');
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    cleanupDaemonState();
    try {
      httpServer.close();
    } catch {
      // ignore
    }
    await engine.dispose();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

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
      `[agy-prime-memory] HTTP-only test mode listening on ${formatHostForUrl(listenHost)}:${port}\n`,
    );
  }
}

main().catch((err) => {
  if (err?.code === 'ENGINE_PACKAGE_MISSING' || /dsh-prime-memory/i.test(String(err?.message || ''))) {
    process.stderr.write(
      `[agy-prime-memory] Startup failed: core engine package (dsh-prime-memory) is missing or incomplete.\n` +
        `[agy-prime-memory] Details: ${err?.message || err}\n` +
        `[agy-prime-memory] Fix:\n` +
        `  1. Run \`npm install\` or \`node ./scripts/setup.mjs --target=data\` in the plugin directory; or\n` +
        `  2. Set \`dshPrimeMemoryPkg\` in config.json to a valid dsh-prime-memory installation path.\n`,
    );
  } else {
    process.stderr.write(`[agy-prime-memory] Fatal startup error: ${err.stack || err.message}\n`);
  }
  process.exit(1);
});
