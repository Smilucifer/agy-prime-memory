import fs from 'node:fs';

/**
 * Idempotent secret redaction for log lines:
 * - Authorization headers (full scheme + credential token)
 * - OpenAI/DeepSeek-style keys (sk-...)
 * - apiKey / api_key / token key-value pairs (with leading boundary check)
 */
export function redactLogText(text) {
  if (!text) return '';
  let out = String(text);
  // Authorization: Bearer <token> or Authorization: <scheme> <cred>
  out = out.replace(/(authorization\s*[:=]\s*)(?:bearer|basic|token)\s+[^\s"',;]+/gi, '$1[REDACTED]');
  // URL userinfo credentials (http(s)://user:pass@host)
  out = out.replace(/(\bhttps?:\/\/)([^\s/@:]+:[^\s/@]+@)/gi, '$1***@');
  // URL query parameter secrets (?api_key=..., &key=..., &token=...)
  out = out.replace(/([?&](?:api_?key|key|token)=)([^&\s"'}]+)/gi, '$1[REDACTED]');
  // sk-... keys (avoid false positives on short strings)
  out = out.replace(/(?<![A-Za-z0-9_])sk-[A-Za-z0-9_-]{12,}/g, 'sk-[REDACTED]');
  // Google / Hugging Face / Stripe / OpenAI style keys
  out = out.replace(/(?<![A-Za-z0-9_])AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]');
  out = out.replace(/(?<![A-Za-z0-9_])hf_[A-Za-z0-9]{16,}/g, 'hf_[REDACTED]');
  out = out.replace(/(?<![A-Za-z0-9_])sk_[A-Za-z0-9_-]{16,}/g, 'sk_[REDACTED]');
  // JSON or key=value apiKey / api_key / directApiKey / bearer token
  out = out.replace(
    /(?<![A-Za-z0-9_])((?:direct)?api[_-]?key|secret|token)(["']?\s*[:=]\s*["']?)([^\s"',}]+)(["']?)/gi,
    (_m, k, sep, val, q) => {
      if (val.length < 8 || val.includes('[REDACTED]') || val.startsWith('***')) {
        return `${k}${sep}${val}${q}`;
      }
      return `${k}${sep}[REDACTED]${q}`;
    },
  );
  return out;
}

/**
 * UTF-8 safe bounded tail reader:
 * Reads at most `maxBytes` from the end of `filePath`, advances past any truncated
 * leading UTF-8 continuation bytes, drops the partial first line when truncated,
 * and applies secret redaction before returning.
 */
export function readSafeTailLog(filePath, { maxBytes = 32768, maxLines = 120 } = {}) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { lines: [], truncated: false, bytesRead: 0, totalBytes: 0 };
  }

  const stat = fs.statSync(filePath);
  const totalBytes = stat.size;
  if (totalBytes === 0) {
    return { lines: [], truncated: false, bytesRead: 0, totalBytes: 0 };
  }

  const cappedBytes = Math.min(Math.max(Number(maxBytes) || 32768, 1024), 131072);
  const startOffset = Math.max(0, totalBytes - cappedBytes);
  const readLen = totalBytes - startOffset;
  const buf = Buffer.allocUnsafe(readLen);

  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, buf, 0, readLen, startOffset);
  } finally {
    fs.closeSync(fd);
  }

  // Advance past UTF-8 continuation bytes (10xxxxxx) if we cut mid-character
  let sliceStart = 0;
  if (startOffset > 0) {
    while (sliceStart < buf.length && (buf[sliceStart] & 0xc0) === 0x80) {
      sliceStart++;
    }
  }

  let text = buf.subarray(sliceStart).toString('utf8');
  const truncated = startOffset > 0;

  // Drop partial leading line when truncated
  if (truncated) {
    const nl = text.indexOf('\n');
    if (nl !== -1) text = text.slice(nl + 1);
  }

  const redacted = redactLogText(text);
  const allLines = redacted.split(/\r?\n/).filter((l) => l.length > 0);
  const cappedLines = allLines.slice(-Math.min(Math.max(Number(maxLines) || 120, 10), 400));

  return {
    lines: cappedLines,
    truncated,
    bytesRead: readLen,
    totalBytes,
  };
}
