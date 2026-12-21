import fs from 'node:fs';
import path from 'node:path';

/** 原子写入：先写临时文件再 rename，避免进程中断产生半截文件 */
export function safeWriteFileSync(
  filePath: string,
  content: string | Buffer,
  options?: { mode?: number },
): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const tmpPath = `${filePath}.${Date.now()}.${Math.random().toString(36).substring(2, 8)}.tmp`;
  try {
    const writeOpts: fs.WriteFileOptions =
      typeof content === 'string'
        ? { encoding: 'utf8', ...(options?.mode !== undefined ? { mode: options.mode } : {}) }
        : { ...(options?.mode !== undefined ? { mode: options.mode } : {}) };
    fs.writeFileSync(tmpPath, content, writeOpts);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}
