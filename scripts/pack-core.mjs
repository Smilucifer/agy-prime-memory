#!/usr/bin/env node
// Export only the independent distribution. Never walk a library or local config.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../',import.meta.url));
const target = process.argv[2];
if (!target) throw Error('Provide a new destination directory');
fs.mkdirSync(target,{mode:0o700});
const files = [
  'plugin.json','config.example.json','mcp_config.json','hooks.json','agy-market.json',
  'LICENSE','assets/logo.svg','dist/app.html','scripts/setup.mjs','scripts/core.mjs',
  'docs/native.md','docs/managed-libraries.md','scripts/supervise.mjs','scripts/Start-PrimeMemory.ps1',
  'scripts/project.mjs','docs/project-wire.md',
  'scripts/project-recovery.mjs','docs/joint-recovery.md',
  ...['boot','daemon','server','config','log-tail','memory-policy','external-memory',
    'transcript-parser','atomic-file','decisions','hook-client','agy-llm-proxy',
    'core-api','core-engine','core-learning','core-store','core-recovery','core-vectors',
    'project-lab','project-wire','project-scope','project-registry','project-api','project-transfer',
    'project-recovery'].map(n=>'src/'+n+'.mjs'),
  ...fs.readdirSync(path.join(root,'src/soul')).filter(n=>n.endsWith('.mjs')).map(n=>'src/soul/'+n),
];
for (const file of files) {
  const dest = path.join(target,file);
  fs.mkdirSync(path.dirname(dest),{recursive:true});
  fs.copyFileSync(path.join(root,file),dest,fs.constants.COPYFILE_EXCL);
}
const pkg = JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
const { name, version, type, license, engines, description } = pkg;
fs.writeFileSync(path.join(target,'package.json'),JSON.stringify({
  name,version,type,license,engines,description,primeIndependent:true,
  scripts:{setup:pkg.scripts.setup,core:pkg.scripts.core,supervise:pkg.scripts.supervise,project:pkg.scripts.project,
    'project:recovery':pkg.scripts['project:recovery']},
},null,2)+'\n');
console.log('Independent distribution ready.');
