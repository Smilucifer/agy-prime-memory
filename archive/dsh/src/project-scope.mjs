import fs from 'node:fs';
import path from 'node:path';
import { extractWorkspaceCandidates, isExcludedWorkspacePath, resolveRealPathForMatch as real } from './config.mjs';

const beneath = (p,root) => p===root || p.startsWith(root+path.sep);
const lexical = p => process.platform==='win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
const exists = p => fs.statSync(p,{throwIfNoEntry:false});
const fileId = p => {
  const s=fs.statSync(p,{bigint:true});
  if (!s.isDirectory() || !s.ino) throw Error('missing_directory_identity');
  return String(s.dev)+'/'+String(s.ino);
};

// Never invoke Git or trust a remote URL. Linked checkouts are blocked until
// their common directory has been checked by the registering administrator.
function checkout(root) {
  const marker=path.join(root,'.git');
  const stat=exists(marker);
  if (!stat) return null;
  if (stat.isDirectory()) return {common:fileId(marker),linked:false};
  if (stat.size>4096) throw Error('invalid_git_marker');
  const m=/^gitdir: (.+)$/.exec(fs.readFileSync(marker,'utf8').trim());
  if (!m) throw Error('invalid_git_marker');
  const git=path.resolve(root,m[1]);
  const common=path.join(git,'commondir');
  if (!exists(common)) throw Error('unknown_git_directory');
  return {common:fileId(path.resolve(git,fs.readFileSync(common,'utf8').trim())),linked:true};
}

function ancestors(p,visit) {
  for (let d=p;;d=path.dirname(d)) {
    if (visit(d)) return true;
    if (d===path.dirname(d)) return false;
  }
}

export function locationFor(input) {
  if (typeof input!=='string' || !path.isAbsolute(input) || /^[/\\]{2}/.test(input) ||
      (process.platform==='win32' && input.slice(2).includes(':'))) throw Error('invalid_root');
  const root=real(input);
  if (/^[/\\]{2}/.test(root)) throw Error('nonlocal_root');
  const git=checkout(root);
  if (root===path.parse(root).root || git?.linked ||
      ancestors(path.dirname(root),p=>!!checkout(p))) throw Error('ambiguous_checkout');
  return {root,alias:lexical(input),identity:fileId(root),git:git?.common??null};
}

export function coversProject(location, input) {
  if (Array.isArray(input)) return input.some(x=>coversProject(location,x));
  const paths=extractWorkspaceCandidates(input);
  if (input && typeof input==='object' && !Array.isArray(input))
    for (const name of ['workspace','workspace_path','readbackPath','workspaceId'])
      extractWorkspaceCandidates(input[name],paths);
  return paths.some(p=>{
    try {
      const resolved=real(p);
      if ([resolved,lexical(p)].some(d=>beneath(d,location.root)||beneath(d,location.alias))) return true;
      return ancestors(resolved,d=>{
        if (!exists(d)?.isDirectory()) return false;
        if (fileId(d)===location.identity) return true;
        if (!location.git) return false;
        const repo=checkout(d);
        return repo?.common===location.git;
      });
    } catch { return true; }
  });
}

export function admissible(location, excluded=[]) {
  try {
    const now=locationFor(location.alias);
    return now.identity===location.identity && now.root===location.root && now.git===location.git &&
      !isExcludedWorkspacePath(now.root,excluded) && !excluded.some(p=>beneath(real(p),now.root));
  } catch { return false; }
}

export function verifiedChild(location, p) {
  const d=real(p);
  return beneath(d,location.root) && exists(d)?.isDirectory() &&
    !ancestors(d,parent=>beneath(parent,location.root) && parent!==location.root && !!checkout(parent));
}
