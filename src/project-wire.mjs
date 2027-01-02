import { digest, fail, identifier } from './core-store.mjs';

export function fields(obj, required, optional=[]) {
  if (!obj || typeof obj!=='object' || Array.isArray(obj) ||
      required.some(k=>!Object.hasOwn(obj,k)) ||
      Object.keys(obj).some(k=>!required.includes(k) && !optional.includes(k))) fail('invalid_fields',400);
}

export function checksum(s) {
  if (typeof s!=='string' || !/^[0-9a-f]{64}$/.test(s)) fail('invalid_digest',400);
  return s;
}

export function number(n,min=0,max=Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(n) || n<min || n>max) fail('invalid_integer',400);
  return n;
}

// RFC 8785, restricted to well-formed strings and safe integers.
function canonical(value) {
  if (Array.isArray(value)) return '['+value.map(canonical).join(',')+']';
  if (value && typeof value==='object') {
    return '{'+Object.keys(value).sort().map(k=>canonical(k)+':'+canonical(value[k])).join(',')+'}';
  }
  if (typeof value==='number' && !Number.isSafeInteger(value)) fail('invalid_integer',400);
  if (typeof value==='string' && !value.isWellFormed()) fail('invalid_unicode',400);
  return JSON.stringify(value);
}
export const fingerprint = obj => digest(canonical(obj));

// JSON.parse validates the grammar. Inspect member tokens before duplicate
// names (including escaped equivalents) can be silently collapsed.
export function parseProject(bytes) {
  const raw=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  const value=JSON.parse(raw);
  const stack=[];
  for (const [token] of raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}\[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    if (token==='{' || token==='[') {
      if (stack.length>=16) fail('too_deep',400);
      stack.push(new Set());
    } else if (token==='}' || token===']') stack.pop();
    else if (token[0]==='"') {
      const key=token.endsWith(':');
      const text=JSON.parse(key?token.slice(0,-1):token);
      if (!text.isWellFormed()) fail('invalid_unicode',400);
      if (key) {
        if (stack.at(-1).has(text)) fail('duplicate_field',400);
        stack.at(-1).add(text);
      }
    } else if (!/^-?\d+$/.test(token) || !Number.isSafeInteger(Number(token))) fail('invalid_integer',400);
  }
  return value;
}

export function operation(db,id,op) {
  const row=db.one('SELECT * FROM j1_operations WHERE scope=? AND op=?',id,identifier(op));
  return row && {...row,result:JSON.parse(row.result)};
}
export function remember(db,ctx,op,kind,hash,result) {
  db.run('INSERT INTO j1_operations VALUES(?,?,?,?,?,?)',ctx.id,identifier(op),kind,hash,ctx.grant_id,JSON.stringify(result));
  db.event({kind:'project_operation',scope:ctx.id,op,hash});
}
