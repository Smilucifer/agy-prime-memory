// YAML frontmatter + free-form Markdown parser/serializer (compatible with agy-soul cards).
// Recognizes frontmatter only at line 0 `---`, preserves all `---` rules in body,
// and JSON-quotes strings so colons, CJK punctuation, quotes, and newlines round-trip cleanly.

const NUMBER_REGEX = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const RETIRED_CATEGORIES = new Map([
  ['companion', 'assistant'],
  ['immersive', 'creative'],
]);

export function normalizeCategory(value) {
  const key = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return RETIRED_CATEGORIES.get(key) || key || 'assistant';
}

export function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of tags) {
    const tag = String(raw ?? '').trim();
    if (!tag || RETIRED_CATEGORIES.has(tag.toLowerCase())) continue;
    const key = tag.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(tag);
    }
  }
  return out;
}

function splitInlineItems(inner) {
  const items = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (inDouble) {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      current += ch;
      if (ch === "'") {
        if (inner[i + 1] === "'") {
          current += inner[i + 1];
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
    } else if (ch === "'") {
      inSingle = true;
      current += ch;
    } else if (ch === ',') {
      items.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim().length > 0) items.push(current.trim());
  return items;
}

function parseDoubleQuoted(raw) {
  let end = -1;
  let escaped = false;
  for (let i = 1; i < raw.length; i += 1) {
    const ch = raw[i];
    if (escaped) escaped = false;
    else if (ch === '\\') escaped = true;
    else if (ch === '"') {
      end = i;
      break;
    }
  }
  if (end === -1) return raw;
  const trailing = raw.slice(end + 1).trim();
  if (trailing && !trailing.startsWith('#')) return raw;
  const literal = raw.slice(0, end + 1);
  try {
    return JSON.parse(literal);
  } catch {
    return literal.slice(1, -1);
  }
}

function parseSingleQuoted(raw) {
  let out = '';
  let end = -1;
  for (let i = 1; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "'") {
      if (raw[i + 1] === "'") {
        out += "'";
        i += 1;
      } else {
        end = i;
        break;
      }
    } else {
      out += ch;
    }
  }
  if (end === -1) return raw;
  const trailing = raw.slice(end + 1).trim();
  if (trailing && !trailing.startsWith('#')) return raw;
  return out;
}

function stripTrailingComment(raw) {
  const idx = raw.search(/\s+#/);
  return idx === -1 ? raw.trim() : raw.slice(0, idx).trim();
}

function parseYamlValue(rawValue) {
  const trimmed = rawValue.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('"')) return parseDoubleQuoted(trimmed);
  if (trimmed.startsWith("'")) return parseSingleQuoted(trimmed);

  if (trimmed.startsWith('[')) {
    let closeBracket = -1;
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (inDouble) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inDouble = false;
      } else if (inSingle) {
        if (ch === "'") {
          if (trimmed[i + 1] === "'") i += 1;
          else inSingle = false;
        }
      } else if (ch === '"') inDouble = true;
      else if (ch === "'") inSingle = true;
      else if (ch === ']') {
        closeBracket = i;
        break;
      }
    }
    if (closeBracket !== -1) {
      const trailing = trimmed.slice(closeBracket + 1).trim();
      if (!trailing || trailing.startsWith('#')) {
        const arrayText = trimmed.slice(0, closeBracket + 1);
        try {
          const parsed = JSON.parse(arrayText);
          if (Array.isArray(parsed)) return parsed;
        } catch {
          // fallback
        }
        const inner = trimmed.slice(1, closeBracket).trim();
        if (!inner) return [];
        return splitInlineItems(inner).map((item) => parseYamlValue(item));
      }
    }
  }

  const unquoted = stripTrailingComment(trimmed);
  if (/^(?:true|True|TRUE)$/.test(unquoted)) return true;
  if (/^(?:false|False|FALSE)$/.test(unquoted)) return false;
  if (/^(?:null|Null|NULL|~)$/.test(unquoted)) return null;
  if (NUMBER_REGEX.test(unquoted)) {
    const num = Number(unquoted);
    if (Number.isFinite(num)) return num;
  }
  return unquoted;
}

function parseFrontmatterLines(lines) {
  const meta = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      i += 1;
      continue;
    }
    const match = /^([A-Za-z_][A-Za-z0-9_-]*)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (!match) {
      i += 1;
      continue;
    }
    const key = match[1];
    const rest = match[2];
    const restNoComment = rest.trim().startsWith('#') ? '' : rest.trim();

    if (restNoComment === '|' || restNoComment === '|-' || restNoComment === '>' || restNoComment === '>-') {
      const folded = restNoComment.startsWith('>');
      const blockLines = [];
      let baseIndent = -1;
      i += 1;
      while (i < lines.length) {
        const nextLine = lines[i];
        if (!nextLine.trim()) {
          blockLines.push('');
          i += 1;
          continue;
        }
        const indentMatch = /^([ \t]+)/.exec(nextLine);
        if (!indentMatch) break;
        if (baseIndent === -1) baseIndent = indentMatch[1].length;
        blockLines.push(nextLine.slice(Math.min(baseIndent, indentMatch[1].length)));
        i += 1;
      }
      while (blockLines.length > 0 && blockLines[blockLines.length - 1] === '') blockLines.pop();
      meta[key] = folded ? blockLines.join(' ').trim() : blockLines.join('\n');
      continue;
    }

    if (!restNoComment) {
      let j = i + 1;
      while (j < lines.length) {
        const subTrim = lines[j].trim();
        if (!subTrim || subTrim.startsWith('#')) {
          j += 1;
          continue;
        }
        break;
      }

      if (j < lines.length && /^[ \t]*-(?:[ \t]+(.*))?$/.test(lines[j])) {
        const arr = [];
        while (j < lines.length) {
          const sub = lines[j];
          const subTrim = sub.trim();
          if (!subTrim || subTrim.startsWith('#')) {
            j += 1;
            continue;
          }
          const itemMatch = /^[ \t]*-(?:[ \t]+(.*))?$/.exec(sub);
          if (!itemMatch) break;
          arr.push(parseYamlValue(itemMatch[1] ?? ''));
          j += 1;
        }
        meta[key] = arr;
        i = j;
        continue;
      }

      const firstMapMatch = j < lines.length
        ? /^([ \t]+)([A-Za-z_][A-Za-z0-9_-]*)[ \t]*:[ \t]*(.*)$/.exec(lines[j])
        : null;
      if (firstMapMatch) {
        const mapIndent = firstMapMatch[1].length;
        const nested = {};
        while (j < lines.length) {
          const sub = lines[j];
          const subTrim = sub.trim();
          if (!subTrim || subTrim.startsWith('#')) {
            j += 1;
            continue;
          }
          const indentLen = /^([ \t]*)/.exec(sub)[1].length;
          if (indentLen < mapIndent) break;
          if (indentLen > mapIndent) {
            j += 1;
            continue;
          }
          const subMatch = /^[ \t]+([A-Za-z_][A-Za-z0-9_-]*)[ \t]*:[ \t]*(.*)$/.exec(sub);
          if (!subMatch) break;
          const subKey = subMatch[1];
          const subRest = subMatch[2];
          const subRestTrim = subRest.trim();
          nested[subKey] = !subRestTrim || subRestTrim.startsWith('#') ? null : parseYamlValue(subRest);
          j += 1;
        }
        meta[key] = nested;
        i = j;
        continue;
      }

      meta[key] = null;
      i += 1;
      continue;
    }

    meta[key] = parseYamlValue(rest);
    i += 1;
  }
  return meta;
}

export function parseYamlMd(raw) {
  if (typeof raw !== 'string') return { meta: {}, body: '', hasFrontmatter: false };
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const openMatch = /^---[ \t]*\r?\n/.exec(text);
  if (!openMatch) return { meta: {}, body: text, hasFrontmatter: false };

  let pos = openMatch[0].length;
  const fmLines = [];
  let closeEnd = -1;
  while (pos <= text.length) {
    const nlIndex = text.indexOf('\n', pos);
    const lineEnd =
      nlIndex === -1
        ? text.length
        : nlIndex > pos && text[nlIndex - 1] === '\r'
          ? nlIndex - 1
          : nlIndex;
    const nextPos = nlIndex === -1 ? text.length + 1 : nlIndex + 1;
    const line = text.slice(pos, lineEnd);
    if (/^---[ \t]*$/.test(line)) {
      closeEnd = nlIndex === -1 ? text.length : nlIndex + 1;
      break;
    }
    fmLines.push(line);
    pos = nextPos;
  }

  if (closeEnd === -1) return { meta: {}, body: text, hasFrontmatter: false };
  const meta = parseFrontmatterLines(fmLines);
  let body = text.slice(closeEnd);
  const sepMatch = /^\r?\n/.exec(body);
  if (sepMatch) body = body.slice(sepMatch[0].length);
  return { meta, body, hasFrontmatter: true };
}

function serializeScalar(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  return JSON.stringify(value);
}

export function serializeYamlMd(meta = {}, body = '', fieldOrder = []) {
  const source = meta && typeof meta === 'object' ? meta : {};
  const orderedKeys = [];
  const seen = new Set();
  for (const key of fieldOrder) {
    if (Object.prototype.hasOwnProperty.call(source, key) && source[key] !== undefined && !seen.has(key)) {
      orderedKeys.push(key);
      seen.add(key);
    }
  }
  for (const key of Object.keys(source)) {
    if (source[key] !== undefined && !seen.has(key)) {
      orderedKeys.push(key);
      seen.add(key);
    }
  }
  const lines = [];
  for (const key of orderedKeys) {
    const val = source[key];
    if (Array.isArray(val)) {
      if (val.length === 0) {
        lines.push(`${key}: []`);
      } else {
        lines.push(`${key}:`);
        for (const item of val) lines.push(`  - ${serializeScalar(item)}`);
      }
    } else if (val && typeof val === 'object') {
      const entries = Object.entries(val).filter(([, sv]) => sv !== undefined);
      if (entries.length === 0) {
        lines.push(`${key}: {}`);
      } else {
        lines.push(`${key}:`);
        for (const [sk, sv] of entries) lines.push(`  ${sk}: ${serializeScalar(sv)}`);
      }
    } else {
      lines.push(`${key}: ${serializeScalar(val)}`);
    }
  }
  const header = lines.length > 0 ? `---\n${lines.join('\n')}\n---\n` : `---\n---\n`;
  const bodyStr = typeof body === 'string' ? body : '';
  return bodyStr.length === 0 ? header : `${header}\n${bodyStr}`;
}
