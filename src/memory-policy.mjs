import { createHash } from 'node:crypto';
import { resolveRealPathForMatch } from './config.mjs';

// Use the very same realpath (including junctions) as the exclusion guard.
export function workspaceOf(payload) {
  const paths = [payload.workspacePath, payload.cwd, payload.projectPath,
    ...(Array.isArray(payload.workspaceRoots) ? payload.workspaceRoots : []),
    ...(Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [])];
  return resolveRealPathForMatch(paths.find(p => typeof p === 'string' && p.trim()));
}

export function shortId(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 16);
}

// A source and a conversation may both contain dashes. Keep component
// boundaries and isolate native transcripts from external importers.
export function sessionKey(source, session, workspace, native = false) {
  const tuple = JSON.stringify([source, session, workspace]);
  const digest = createHash('sha256').update(tuple).digest('hex');
  return (native ? 'agy:' + shortId(session) + ':' : 'ext:') + digest;
}

export function visibleRecord(record, workspace, validity, { passive = true, history = false } = {}) {
  if (!record) return false;
  if (record.scope === 'workspace' && (!workspace || record.workspaceId !== workspace)) return false;
  if (passive && record.metadata?.recallPolicy === 'search_only') return false;
  if (!history && record.metadata?.pmDecision?.withdrawn) return false;
  const now = Date.now();
  if (record.validFrom > now && !history) return false;
  const state = validity.stateOfRecord(record, now);
  if (state === 'retired' || state === 'superseded') return false;
  return history || (state !== 'expired' && state !== 'expired_suspect');
}

export function revision(record) {
  return record.id + ':' + (record.version ?? 0) + ':' + shortId(record.content);
}
