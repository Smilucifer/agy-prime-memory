/**
 * Minimal ESM loader hook allowing dsh-prime-memory/dist/* to run standalone
 * inside Node 22/24 without DSH/Cordis host packages.
 *
 * Only two host-only packages are statically imported by dsh-prime-memory/dist:
 * - @deepseek-ai/dsh-home-paths (used to resolve ~/.dsh)
 * - @deepseek-ai/dsh-llm (only called on host ctx.llm branch, unused in direct mode)
 */

const SHIM_HOME_PATHS = `
import os from 'node:os';
import path from 'node:path';
export function dshHomePath(...segments) {
  const base = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(base, ...segments);
}
export default { dshHomePath };
`;

const SHIM_DSH_LLM = `
import crypto from 'node:crypto';
export function createUserMessage(input) {
  return {
    id: 'msg_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex'),
    role: 'user',
    ...(input || {}),
  };
}
export function ReasoningEffortId(v) {
  return String(v ?? '');
}
export default { createUserMessage, ReasoningEffortId };
`;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@deepseek-ai/dsh-home-paths') {
    return { shortCircuit: true, url: 'shim://dsh-home-paths', format: 'module' };
  }
  if (specifier === '@deepseek-ai/dsh-llm') {
    return { shortCircuit: true, url: 'shim://dsh-llm', format: 'module' };
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url === 'shim://dsh-home-paths') {
    return { shortCircuit: true, format: 'module', source: SHIM_HOME_PATHS };
  }
  if (url === 'shim://dsh-llm') {
    return { shortCircuit: true, format: 'module', source: SHIM_DSH_LLM };
  }
  return nextLoad(url, context);
}
