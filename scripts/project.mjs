#!/usr/bin/env node
// Offline control plane. The caller must stop the writers first. No bearer
// token, raw text or host-controlled path is accepted by an HTTP admin route.
import fs from 'node:fs';
import path from 'node:path';
import { CoreStore, fail } from '../src/core-store.mjs';
import { loadPluginConfig, resolveRealPathForMatch as real } from '../src/config.mjs';
import { registerProject, rotateProject, revokeProject, scope, policy } from '../src/project-registry.mjs';
import { assertLabLocation, assertProjectLab } from '../src/project-lab.mjs';
import { parseProject, fields } from '../src/project-wire.mjs';

const [action,dir,input,output]=process.argv.slice(2);
function run() {
  const init = action === 'init-lab';
  if (!(init || ['bind','rotate','revoke','status'].includes(action)) || !dir ||
      (init ? process.argv.length !== 4 : !input))
    fail('usage_project_init_lab_bind_rotate_revoke_status',400);
  const cfg = loadPluginConfig({ requireProjectLabConfig: init });
  if (cfg.kernel !== 'independent' || real(dir) !== real(cfg.memoryDir)) fail('library_mismatch');
  assertLabLocation(dir, cfg);
  if (init) {
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) fail('target_exists');
    const lab = new CoreStore(dir, { createProjectLab: true });
    try { return { initialized: true, ...lab.identity() }; }
    finally { lab.close(); }
  }
  const db = new CoreStore(dir, { projectAdmin: true });
  try {
    assertProjectLab(db, cfg);
    if (action==='status') {
      const c=scope(db,input);
      return {...policy(c,cfg),controller_id:c.state.controller,grant_id:c.grant_id,rights:c.rights,
        restrictions:c.state.pending};
    }
    if (action==='revoke') return revokeProject(db,input);
    const plan=parseProject(fs.readFileSync(input));
    if (action==='rotate') fields(plan,['binding_id','controller_id','rights'],['permissions']);
    if (!output) fail('private_output_required');
    const fd=fs.openSync(output,'wx',0o600);
    try {
      const g=action==='bind' ? registerProject(db,plan,cfg) :
        rotateProject(db,plan.binding_id,plan.controller_id,plan.rights,plan.permissions);
      fs.writeFileSync(fd,JSON.stringify(g));
      fs.fsyncSync(fd);
      return {binding:g.binding,grant_id:g.grant_id};
    } finally { fs.closeSync(fd); }
  } finally { db.close(); }
}
try { console.log(JSON.stringify(run())); }
catch (err) {
  const code = ['managed_library_paused','project_lab_required'].includes(err.code)
    ? err.code : 'project_admin_failed';
  console.error(JSON.stringify({error:err.statusCode ? err.message : code}));
  process.exitCode=1;
}
