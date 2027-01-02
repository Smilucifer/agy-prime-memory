import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_IN_MEMORY = 100;
const MAX_FILE_BYTES = 256 * 1024;
const KEEP_FILE_LINES = 200;

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback spin
    }
  }
}

/**
 * Bounded recall audit trail stored in a dedicated `agy-recall-trace.jsonl` file
 * (never touches DSH's own `trace/` directory).
 */
export class RecallTraceStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.entries = [];
    this.load();
  }

  load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const lines = raw.split(/\r?\n/).filter(Boolean);
      const parsed = [];
      for (const line of lines.slice(-MAX_IN_MEMORY)) {
        try {
          parsed.push(JSON.parse(line));
        } catch {
          // ignore malformed line
        }
      }
      this.entries = parsed;
    } catch {
      this.entries = [];
    }
  }

  append(entry) {
    const record = {
      ts: Date.now(),
      ...entry,
    };
    this.entries.push(record);
    if (this.entries.length > MAX_IN_MEMORY) {
      this.entries = this.entries.slice(-MAX_IN_MEMORY);
    }

    try {
      const useMode = process.platform !== 'win32';
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.appendFileSync(
        this.filePath,
        `${JSON.stringify(record)}\n`,
        useMode ? { encoding: 'utf8', mode: 0o600 } : 'utf8',
      );
      const stat = fs.statSync(this.filePath);
      if (stat.size > MAX_FILE_BYTES) {
        const all = fs.readFileSync(this.filePath, 'utf8').split(/\r?\n/).filter(Boolean);
        const kept = all.slice(-KEEP_FILE_LINES).join('\n') + '\n';
        const tmp = `${this.filePath}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
        try {
          fs.writeFileSync(tmp, kept, useMode ? { encoding: 'utf8', mode: 0o600 } : 'utf8');
          if (useMode) {
            try {
              fs.chmodSync(tmp, 0o600);
            } catch {
              // ignore chmod failures on filesystems without POSIX mode bits
            }
          }
          let lastErr = null;
          for (let attempt = 0; attempt < 5; attempt++) {
            try {
              fs.renameSync(tmp, this.filePath);
              lastErr = null;
              break;
            } catch (err) {
              lastErr = err;
              const code = err?.code;
              if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 4) {
                sleepSync(25 * (attempt + 1));
                continue;
              }
              throw err;
            }
          }
          if (lastErr) throw lastErr;
        } catch {
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
              break;
            } catch (unlinkErr) {
              const code = unlinkErr?.code;
              if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 2) {
                sleepSync(25 * (attempt + 1));
                continue;
              }
              break;
            }
          }
        }
      }
    } catch {
      // non-fatal
    }
  }

  list(limit = 50) {
    const n = Math.min(Math.max(Number(limit) || 50, 1), MAX_IN_MEMORY);
    return this.entries.slice(-n).reverse();
  }
}
