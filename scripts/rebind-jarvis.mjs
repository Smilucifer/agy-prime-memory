#!/usr/bin/env node
// Run from a trusted Jarvis 2.0 source checkout with node --import tsx.
// Only an explicitly named test profile is touched. No daemon, UI or default profile discovery.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { digest } from '../src/core-store.mjs';

const [profile,file,manifest,...extra]=process.argv.slice(2);
async function run(){
  if(!profile || !file || !manifest || extra.length || !fs.existsSync(path.join(profile,'jarvis-desktop.json')))
    throw Error('Expected an explicit profile, receipt bundle and verified manifest');
  const read=p=>JSON.parse(fs.readFileSync(p,'utf8'));
  const bundle=read(file);
  const proof=read(manifest);
  if(proof.phase!=='active'||bundle.id!==proof.id || proof.bundleHash!==digest(JSON.stringify([bundle])))
    throw Error('Invalid migration proof');
  const load=name=>import(pathToFileURL(path.resolve('src/jarvis/personal',name+'.ts')).href);
  const {personalSettings,distinctLibrary}=await load('service');
  const {importV2Receipts}=await load('pm-v2-preferences');
  const dir=fs.realpathSync.native(profile);
  const policy=await personalSettings(dir);
  if(!policy.enabled || !policy.memory)throw Error('Personal memory is disabled');
  const allowed=async()=>await distinctLibrary(policy) && (await personalSettings(dir)).scope===policy.scope;
  const adopted=await importV2Receipts({dir,memory:policy.memory,owner:policy.owner,allowed},bundle);
  console.log(JSON.stringify({adopted,manifest_id:bundle.id,library_id:bundle.library_id}));
}
try{await run();}
catch{console.error('Jarvis rebind failed. Check the profile, manifest, live grant and exact record revisions.');process.exitCode=1;}
