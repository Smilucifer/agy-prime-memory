import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';

test('clean install, offline hook, hard stop, recovery, grant and restore without any legacy runtime', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'pm-clean-'));
  const library = path.join(root,'custom','library');
  const descriptor = path.join(library,'agy-prime-memory-daemon.json');
  const env = { ...process.env, PLUGIN_DATA:path.join(root,'data'), PLUGIN_ROOT:root,
    USERPROFILE:root, HOME:root, DSH_HOME:path.join(root,'nonexistent'), NODE_PATH:'',
    AGY_PRIME_MEMORY_CONFIG:path.join(root,'config.json'), PRIME_MEMORY_BYPASS:'0' };
  const childOpts = { cwd:root, env, windowsHide:true };
  let child;
  const stop = async () => {
    if (child?.exitCode === null && !child.signalCode) {
      const done = once(child,'exit');
      child.kill('SIGKILL');
      await done;
    }
  };
  t.after(async () => {
    await stop();
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5});
  });
  const plugin = path.join(root,'plugin');
  const dshDecoy = path.join(root,'nonexistent');
  const decoyMarker = path.join(root,'decoy-loaded.marker');
  const decoyPkgDir = path.join(dshDecoy,'profiles','desktop','node_modules','dsh-prime-memory','dist');
  fs.mkdirSync(path.join(dshDecoy,'memory','records'),{recursive:true});
  fs.writeFileSync(path.join(dshDecoy,'memory','memory.db'),'legacy-decoy','utf8');
  fs.mkdirSync(decoyPkgDir,{recursive:true});
  fs.writeFileSync(
    path.join(decoyPkgDir,'index.js'),
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(decoyMarker)}, 'loaded'); throw new Error('legacy decoy imported');\n`,
    'utf8',
  );
  execFileSync(process.execPath,['scripts/pack-core.mjs',plugin],{ windowsHide:true });
  childOpts.cwd = plugin;
  env.PLUGIN_ROOT = plugin;
  for (const file of ['src/host-contract.mjs','src/esm-shim-register.mjs']) {
    assert.equal(fs.existsSync(path.join(plugin,file)),true,`missing ${file}`);
  }
  for (const file of ['src/engine.mjs','src/runtime-setup.mjs','src/esm-shim.mjs','scripts/setup-legacy.mjs','scripts/migrate.mjs','archive','node_modules']) {
    assert.equal(fs.existsSync(path.join(plugin,file)),false,`unexpected ${file}`);
  }
  fs.writeFileSync(env.AGY_PRIME_MEMORY_CONFIG, JSON.stringify({kernel:'independent',memoryDir:library}));
  const run = (...args) => execFileSync(process.execPath,args,{...childOpts,encoding:'utf8',timeout:10000});
  assert.match(run('scripts/setup.mjs'),/No downloads/);
  const command = (...args) => JSON.parse(run('scripts/core.mjs',...args));
  const start = async () => {
    child = spawn(process.execPath,['src/boot.mjs','--http-only'],{...childOpts,stdio:['ignore','ignore','pipe']});
    let errors = '';
    child.stderr.on('data',chunk => { errors += chunk; });
    for (let i=0; i<200 && child.exitCode === null; i++) {
      if (fs.existsSync(descriptor)) {
        const d = JSON.parse(fs.readFileSync(descriptor,'utf8'));
        if (d.pid === child.pid && d.ready) return d;
      }
      await wait(30);
    }
    throw Error('standalone startup failed ' + errors);
  };
  let d = await start();
  const call = async (route,body,token=d.token) => {
    const r = await fetch('http://127.0.0.1:' + d.port + route,{
      headers:{authorization:'Bearer ' + token}, method: body ? 'POST' : 'GET',
      body:body ? JSON.stringify(body) : undefined,
    });
    const parsed = await r.json();
    assert.equal(r.status,200,parsed.error);
    return parsed;
  };
  assert.equal((await call('/api/v1/self-check')).kernel,'independent');
  const message = { source:'host', sessionId:'s', workspacePath:root, turns:[{role:'user',turnIndex:1,content:'以后用 pnpm'}] };
  assert.equal((await call('/api/v1/ingest',message)).indexedTurns,1);
  const fromHook = execFileSync(process.execPath,['src/hook-client.mjs','pre-invocation'], {
    ...childOpts, input:JSON.stringify({workspacePath:root,lastUserInput:'安装依赖'}),encoding:'utf8',timeout:5000 });
  assert.match(fromHook,/pnpm/);
  await stop();
  const out = path.join(root,'host.json');
  command('grant',library,'host',out);
  const {token,...auth} = JSON.parse(fs.readFileSync(out,'utf8'));
  d = await start();
  const hook = () => call('/hook/pre-invocation',{workspacePath:root,lastUserInput:'怎么安装依赖'});
  assert.match(JSON.stringify(await hook()),/pnpm/);
  assert.equal((await call('/api/v1/ingest',message)).indexedTurns,0);
  const cancel = {...auth,operation_id:'X',external_key:'key',target_operation_id:'C'};
  const ack = await call('/api/v2/operations/cancel-create',cancel,token);
  await stop();
  d = await start();
  assert.deepEqual(await call('/api/v2/operations/cancel-create',cancel,token),ack);
  await stop();
  const snap = path.join(root,'backup');
  command('snapshot',library,snap);
  d = await start();
  await call('/api/v1/ingest',{...message,turns:[{role:'user',turnIndex:2,content:'取消默认包管理器'}]});
  await stop();
  const seal = path.join(root,'seal');
  const tail = path.join(root,'events');
  command('freeze',library,seal,tail);
  const dest = path.join(root,'restored');
  assert.equal(command('restore',snap,dest,seal,tail).state,'open');
  assert.equal(command('status',dest).records.some(r=>r.state==='active'),false);
  assert.equal(fs.existsSync(path.join(root,'data','runtime')),false);
  assert.equal(fs.existsSync(path.join(root,'node_modules')),false);
  assert.equal(fs.existsSync(path.join(plugin,'node_modules')),false);
  assert.equal(fs.existsSync(decoyMarker),false);
});
