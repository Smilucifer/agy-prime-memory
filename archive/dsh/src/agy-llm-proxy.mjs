import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome, resolvePluginDataDir } from './config.mjs';

const SAFE_MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const SAFE_EFFORT_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;
const SAFE_CONV_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const UNSAFE_BIN_WIN_RE = /[\x00-\x1f\x7f&|<>^%"\r\n]/;
const UNSAFE_BIN_POSIX_RE = /[\x00-\x1f\x7f\r\n]/;

export function validateAgyBin(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw new Error('Invalid agy CLI executable path');
  }
  if (!raw) return '';
  const unsafeRe = process.platform === 'win32' ? UNSAFE_BIN_WIN_RE : UNSAFE_BIN_POSIX_RE;
  if (unsafeRe.test(raw)) {
    throw new Error('Invalid agy CLI executable path');
  }
  return raw.trim();
}

function isExistingFile(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findInPathWindows(name) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  if (!pathEnv) return null;
  const dirs = pathEnv
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  const candidates = /\.(exe|cmd|bat)$/i.test(name)
    ? [name]
    : [`${name}.exe`, `${name}.cmd`, `${name}.bat`];

  for (const dir of dirs) {
    for (const file of candidates) {
      const full = path.join(dir, file);
      if (isExistingFile(full)) return full;
    }
  }
  return null;
}

/**
 * Resolves the `agy` CLI binary path across platforms.
 *
 * On Windows, probes in order:
 * 1. Explicit configuredBin (if existing path, or resolved via PATH when bare name)
 * 2. PATH lookup for agy.exe / agy.cmd / agy.bat
 * 3. %USERPROFILE%\AppData\Local\agy\bin\agy.exe
 * 4. %APPDATA%\npm\agy.cmd
 * 5. Fallback 'agy'
 */
export function resolveAgyBin(configuredBin) {
  const raw = validateAgyBin(configuredBin);
  const expanded = raw ? expandHome(raw) : '';
  if (expanded) validateAgyBin(expanded);

  if (expanded) {
    const hasPathSep =
      /[\\/]/.test(expanded) || (process.platform === 'win32' && /^[a-zA-Z]:/.test(expanded));
    if (hasPathSep) {
      const resolved = path.resolve(expanded);
      validateAgyBin(resolved);
      if (!isExistingFile(resolved)) {
        throw new Error(`Configured agy CLI executable not found: ${resolved}`);
      }
      return resolved;
    }
  }

  if (process.platform !== 'win32') {
    return expanded || 'agy';
  }

  if (expanded) {
    const resolved = findInPathWindows(expanded);
    if (resolved) return resolved;
    if (isWindowsBatchScript(expanded)) {
      throw new Error(`Configured agy CLI batch script not found in PATH: ${expanded}`);
    }
    if (expanded.toLowerCase() !== 'agy') return expanded;
  }

  const fromPath = findInPathWindows('agy');
  if (fromPath) return fromPath;

  const localBin = path.join(os.homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe');
  if (isExistingFile(localBin)) return localBin;

  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const npmCmd = path.join(appData, 'npm', 'agy.cmd');
  if (isExistingFile(npmCmd)) return npmCmd;

  return 'agy';
}

function isWindowsBatchScript(binPath) {
  return process.platform === 'win32' && /\.(cmd|bat)$/i.test(binPath);
}

function quoteCmdArg(arg) {
  const escaped = String(arg)
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

export function spawnAgyProcess(bin, args, options) {
  const safeBin = validateAgyBin(bin);
  if (!safeBin) {
    throw new Error('Invalid agy CLI executable path');
  }
  if (isWindowsBatchScript(safeBin)) {
    for (const arg of args) {
      if (UNSAFE_BIN_WIN_RE.test(String(arg))) {
        throw new Error('Invalid agy CLI argument');
      }
    }
    const comspec = process.env.ComSpec || 'cmd.exe';
    const cmdLine = `"${[safeBin, ...args].map(quoteCmdArg).join(' ')}"`;
    return spawn(comspec, ['/d', '/v:off', '/s', '/c', cmdLine], {
      ...options,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(safeBin, args, options);
}

/**
 * Translates an OpenAI-compatible /v1/chat/completions request into a single
 * isolated headless `agy --input-format stream-json --output-format stream-json -p ""`
 * call using the user's Antigravity subscription quota.
 *
 * Advantages of stream-json stdin:
 * - Bypasses Windows 32KB command-line length limit (L2/L3 distillation prompts can be 40KB+).
 * - Returns structured `result` envelope with exact `response` and `usage` token counts.
 *
 * Safety guardrails:
 * 1. Sets PRIME_MEMORY_BYPASS=1 so prime-memory hooks and MCP server trigger their bypass stub and no-op.
 * 2. Uses --disable-slash-commands and --no-server to stay isolated from active sessions.
 * 3. Runs in an isolated empty temp cwd so no workspace rules/files interfere.
 * 4. Validates CLI flags (model, effort, conversationId) strictly before spawning.
 */
export async function invokeAgyCliCompletion(body, agyCfg, logger) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const systemParts = [];
  const userParts = [];

  for (const m of messages) {
    const content =
      typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content)
          ? m.content.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n')
          : '';
    if (!content.trim()) continue;
    if (m.role === 'system') systemParts.push(content.trim());
    else if (m.role === 'assistant') userParts.push(`[Assistant]\n${content.trim()}`);
    else userParts.push(content.trim());
  }

  const promptParts = [];
  if (systemParts.length > 0) {
    promptParts.push(
      'Follow the instructions below strictly. Do NOT call any tools, do NOT read or write files, and output ONLY the requested response format.\n\n' +
        systemParts.join('\n\n'),
    );
  }
  if (userParts.length > 0) {
    promptParts.push(userParts.join('\n\n'));
  }
  const fullPrompt = promptParts.join('\n\n---\n\n');

  const bin = resolveAgyBin(agyCfg?.bin);
  const model = String(body?.model || agyCfg?.model || 'gemini-4-hydrogen-low').trim();
  const effort = String(agyCfg?.effort || 'low').trim();
  const timeoutMs = agyCfg?.timeoutMs || 120000;

  if (!SAFE_MODEL_RE.test(model)) {
    throw new Error(`Invalid agy CLI model identifier: ${model.slice(0, 64)}`);
  }
  if (!SAFE_EFFORT_RE.test(effort)) {
    throw new Error(`Invalid agy CLI effort value: ${effort.slice(0, 32)}`);
  }

  // Isolated scratch dir inside plugin data dir so agy -p does not load workspace rules/skills
  const workDir = path.join(resolvePluginDataDir(), 'tmp-distill');
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(workDir, 0o700);
    } catch {
      // ignore on filesystems without POSIX chmod support
    }
  }

  const args = [
    '--no-server',
    '--disable-slash-commands',
    '--model',
    model,
    '--effort',
    effort,
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '-p',
    '',
  ];

  const startedAt = Date.now();
  logger?.info?.(`[agy-proxy] invoking agy stream-json (model=${model}, chars=${fullPrompt.length})`);

  const { text, usage, conversationId } = await new Promise((resolve, reject) => {
    const child = spawnAgyProcess(bin, args, {
      cwd: workDir,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PRIME_MEMORY_BYPASS: '1',
      },
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error(`agy stream-json timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      let finalResult = null;
      let deltaAccum = '';
      let convId = '';

      for (const line of stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.conversation_id) convId = ev.conversation_id;
          if (ev.event === 'step_update' && ev.step_update?.step_type === 'agent_response') {
            if (typeof ev.step_update.text_delta === 'string') {
              deltaAccum += ev.step_update.text_delta;
            }
          } else if (ev.event === 'result' && ev.result) {
            finalResult = ev.result;
          }
        } catch {
          // ignore non-JSON lines
        }
      }

      if (finalResult?.status === 'ERROR') {
        reject(new Error(`agy stream-json error: ${finalResult.error || stderr.trim().slice(0, 400)}`));
        return;
      }

      const outText = (finalResult?.response || deltaAccum || '').trim();
      if (code !== 0 && !outText) {
        reject(new Error(`agy stream-json exited with code ${code}: ${stderr.trim().slice(0, 400)}`));
        return;
      }
      resolve({
        text: outText,
        usage: finalResult?.usage || null,
        conversationId: finalResult?.conversation_id || convId,
      });
    });

    const inputFrame = JSON.stringify({
      event: 'user',
      message: { content: fullPrompt },
    });
    child.stdin.write(`${inputFrame}\n`, 'utf8');
    child.stdin.end();
  });

  const dur = ((Date.now() - startedAt) / 1000).toFixed(1);
  const safeConvId = typeof conversationId === 'string' ? conversationId.trim() : '';
  logger?.info?.(
    `[agy-proxy] agy stream-json completed in ${dur}s (outChars=${text.length}, conv=${safeConvId.slice(0, 8)})`,
  );

  // Best-effort cleanup of ephemeral distillation conversation in CLI store
  if (safeConvId && agyCfg?.autoCleanConversations !== false) {
    if (SAFE_CONV_ID_RE.test(safeConvId)) {
      try {
        const cleaner = spawnAgyProcess(bin, ['conversations', 'clean', safeConvId], {
          cwd: workDir,
          windowsHide: true,
          stdio: 'ignore',
          env: { ...process.env, PRIME_MEMORY_BYPASS: '1' },
        });
        cleaner.unref();
      } catch {
        // non-fatal
      }
    } else {
      logger?.warn?.(`[agy-proxy] skipping conversation cleanup for unsafe id format`);
    }
  }

  const promptTokens = usage?.input_tokens ?? Math.ceil(fullPrompt.length / 3);
  const completionTokens = usage?.output_tokens ?? Math.ceil(text.length / 3);
  const reasoningTokens = usage?.thinking_tokens ?? 0;

  return {
    id: `chatcmpl-agy-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: text },
        finish_reason: 'stop',
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
      completion_tokens_details: {
        reasoning_tokens: reasoningTokens,
      },
    },
  };
}
