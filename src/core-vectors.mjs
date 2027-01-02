import { digest } from './core-store.mjs';
import { workspaceOf } from './memory-policy.mjs';
import { skipMemory } from './decisions.mjs';

export function vectorConfig(cfg) {
  const remote = cfg.embedding?.remote;
  if (remote?.enabled === true && remote.baseURL && remote.model) {
    return {kind:'remote', url:remote.baseURL, model:remote.model, dimensions:remote.dimensions || 0};
  }
  if (cfg.embedding?.localFeatures === true) return {kind:'local', model:'char-bigram-v1', dimensions:512};
  return null;
}

function unit(vector, dimensions) {
  if (!Array.isArray(vector) || vector.length < 2 || vector.length > 8192 ||
      (dimensions && vector.length !== dimensions) || !vector.every(Number.isFinite)) throw Error('invalid_vector');
  const length=Math.hypot(...vector);
  if (!Number.isFinite(length) || length===0) throw Error('zero_vector');
  return vector.map(x=>x/length);
}

// Offline lexical features. Learned embeddings require an explicit provider.
function features(text) {
  const chars=[...(' '+text.normalize('NFKC').toLowerCase().trim()+' ')];
  const output=new Array(512).fill(0);
  for(let i=1;i<chars.length;i++){
    const bucket=(Math.imul(chars[i-1].codePointAt(0),16777619)^chars[i].codePointAt(0))>>>0;
    output[(bucket^(bucket>>>13))&511]++;
  }
  return output;
}

async function embed(engine, options, input, signal) {
  if(options.kind==='local')return input.map(s=>unit(features(s),512));
  const url=new URL(options.url.replace(/\/$/,'')+'/embeddings');
  if(url.protocol!=='https:' && !(url.protocol==='http:' &&
      ['127.0.0.1','localhost','[::1]'].includes(url.hostname)))throw Error('embedding_endpoint');
  const key=engine.pluginConfig.embedding.remote.apiKey;
  const res=await fetch(url,{method:'POST',signal,redirect:'error',
    headers:{'content-type':'application/json',...(key?{authorization:'Bearer '+key}:{})},
    body:JSON.stringify({model:options.model,input})});
  if(!res.ok)throw Error('embedding_unavailable');
  const {data}=await res.json();
  if(!Array.isArray(data)||data.length!==input.length)throw Error('invalid_batch');
  const ordered=data.sort((a,b)=>a.index-b.index);
  const size=options.dimensions||ordered[0].embedding.length;
  return ordered.map((r,i)=>{
    if(r.index!==i)throw Error('invalid_index');
    return unit(r.embedding,size);
  });
}

function candidates(db,ws,model){
  return db.all(`SELECT r.id,r.revision,r.content,v.body FROM eligible_records r
    LEFT JOIN pm_vectors v ON v.id=r.id AND v.revision=r.revision AND v.model=?
    WHERE r.workspace IN ('',?) AND r.owner='@local' AND r.type!='project_rule'
    AND r.policy='default' AND r.state='active' AND (r.starts IS NULL OR r.starts<=?)
    AND (r.expires IS NULL OR r.expires>?) AND NOT EXISTS
      (SELECT 1 FROM scopes s WHERE s.workspace=r.workspace AND paused=1)
    ORDER BY r.updated DESC LIMIT 2048`,model,ws,Date.now(),Date.now());
}

export async function hybrid(engine,args,passive,serialize) {
  const cfg=engine.pluginConfig;
  const db=engine.store;
  const options=vectorConfig(cfg);
  const ws=workspaceOf(args);
  const query=String(args.query||'').trim().slice(0,2000);
  const lexical=()=>engine.ready && !engine.excluded(args) ? engine.keywordSearch(args,passive) : {results:[]};
  if(!options || engine.excluded(args) || !query || skipMemory(query) || args.learning_allowed===false ||
    args.retain===false || cfg.mode==='off' || /^(?:忘记|暂停|取消|撤销)/.test(query))return lexical();
  const model=digest(JSON.stringify(options));
  const epoch=db.meta('epoch');
  const current=()=>engine.ready && !engine.excluded(args) && cfg.mode!=='off' &&
    epoch===db.meta('epoch') && model===digest(JSON.stringify(vectorConfig(cfg)));
  const limit=Math.max(1,Math.min(100,Number(args.limit??args.topK)||30));
  try {
    const rows=candidates(db,ws,model);
    if(!rows.length)return lexical();
    const todo=rows.filter(r=>!r.body).slice(0,16);
    const timeout=AbortSignal.timeout(Math.max(10,Math.min(3000,Number(cfg.recall.timeoutMs)||1000)));
    const [needle,...encoded]=await embed(engine,options,[query,...todo.map(r=>r.content)],timeout);
    if(!current())return {results:[]};
    return db.tx(()=>{
      db.assertOpen();
      const visible=candidates(db,ws,model);
      const valid=new Map(visible.map(r=>[r.revision,r]));
      for(const [i,r] of todo.entries()){
        if(valid.get(r.revision)?.id!==r.id)continue;
        const body=JSON.stringify(encoded[i]);
        db.run('INSERT OR REPLACE INTO pm_vectors VALUES(?,?,?,?)',r.id,r.revision,model,body);
        valid.get(r.revision).body=body;
      }
      const matches=[];
      for(const row of visible){
        if(!row.body)continue;
        const vector=JSON.parse(row.body);
        if(vector.length!==needle.length)continue;
        const score=needle.reduce((acc,x,i)=>acc+x*vector[i],0);
        if(score>=Math.max(0.4,Number(cfg.recall.scoreThreshold)||0))matches.push({...row,score});
      }
      const byId=new Map(lexical().results.map((r,i)=>[r.id,{...r,score:1/(10+i)}]));
      for(const [i,hit] of matches.sort((a,b)=>b.score-a.score).slice(0,limit).entries()){
        const found=byId.get(hit.id)??serialize(db.one('SELECT * FROM records WHERE id=?',hit.id));
        byId.set(hit.id,{...found,score:(found.score||0)+1/(11+i)});
      }
      return {results:[...byId.values()].sort((a,b)=>b.score-a.score).slice(0,limit)};
    });
  }catch{return current()?lexical():{results:[]};}
}
