import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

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

export function atomicWriteTextSync(filePath, content, { mode } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  try {
    const useMode = process.platform !== 'win32' && typeof mode === 'number';
    fs.writeFileSync(tmp, content, useMode ? { encoding: 'utf8', mode } : 'utf8');
    if (useMode) {
      try {
        fs.chmodSync(tmp, mode);
      } catch {
        // ignore chmod failures on filesystems without POSIX mode bits
      }
    }
    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(tmp, filePath);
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
  } catch (err) {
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
    throw err;
  }
}
