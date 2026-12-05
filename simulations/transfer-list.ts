import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { Drive } from './cloud-sync';

export interface UploadRow {
  id: string; connection: string; file: string; remote: string; size: number;
  progress: number; status: string; error: string; attempts: number;
}
export class TransferList implements Drive {
  readonly rows: UploadRow[] = [];
  failFile = '';
  private serial = Promise.resolve();
  constructor(private readonly drive: Drive, readonly connection: string, private readonly record: string) {}
  private async persist() {
    this.serial = this.serial.then(async () => {
      await fs.mkdir(path.dirname(this.record), { recursive: true });
      await fs.writeFile(this.record + '.tmp', JSON.stringify(this.rows, null, 2));
      await fs.rename(this.record + '.tmp', this.record);
    });
    await this.serial;
  }
  async load() {
    try { this.rows.splice(0, this.rows.length, ...JSON.parse(await fs.readFile(this.record, 'utf8'))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  list(prefix: string) { return this.drive.list(prefix); }
  download(name: string) { return this.drive.download(name); }
  move(from: string, to: string) { return this.drive.move(from, to); }
  async upload(name: string, bytes: Uint8Array, displayName?: string) {
    if (!displayName) return this.drive.upload(name, bytes);
    const id = `${this.connection}/${name}/${displayName}`;
    let row = this.rows.find(item => item.id === id);
    if (row?.status === '完成') return;
    if (!row) {
      row = { id, connection: this.connection, file: displayName, remote: name, size: bytes.length,
        progress: 0, status: '等待上传', error: '', attempts: 0 };
      this.rows.push(row); await this.persist();
    }
    row.attempts++; row.error = ''; row.status = '上传中'; row.progress = 0; await this.persist();
    try {
      // Deterministic simulated progress. Real chunk transport is not implemented here.
      row.progress = 50; await this.persist();
      if (this.failFile === displayName) { this.failFile = ''; throw new Error('模拟网络中断，可重试'); }
      await this.drive.upload(name, bytes);
      row.progress = 95; row.status = '校验中'; await this.persist();
      const received = await this.drive.download(name);
      const digest = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
      if (digest(received) !== digest(bytes)) throw new Error('上传校验失败');
      row.status = '完成'; row.progress = 100; await this.persist();
    } catch (error) {
      row.status = '失败待重试'; row.error = (error as Error).message; await this.persist(); throw error;
    }
  }
}

export async function renderUploads(file: string, rows: UploadRow[]) {
  const escape = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
  const cards = rows.map(row => `<article><div class="line"><strong>${escape(row.file)}</strong><span>${escape(row.status)}</span></div><div class="muted">${escape(row.connection)} · ${(row.size / 1024).toFixed(1)} KB · 第 ${row.attempts} 次尝试</div><div class="line"><progress max="100" value="${row.progress}"></progress><span>${row.progress}%</span></div>${row.error ? `<p class="error">${escape(row.error)}</p>` : ''}</article>`).join('');
  await fs.writeFile(file, `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>上传列表模拟</title><style>body{font:15px system-ui,sans-serif;background:#202020;color:#ddd;margin:0;padding:24px}main{max-width:760px;margin:auto}h1{font-size:21px}.muted{color:#aaa;font-size:13px;margin:9px 0}.line{display:flex;justify-content:space-between;align-items:center;gap:16px}.line strong{overflow-wrap:anywhere}.line span{white-space:nowrap;font-size:13px}article{padding:20px 0;border-bottom:1px solid #444}progress{flex:1;width:0;height:7px;accent-color:#9b8dcc}.error{color:#e9a5a5;font-size:13px}@media(max-width:480px){body{padding:16px}}</style><main><h1>上传</h1><p class="muted">${rows.length} 个文件 · 本地模拟结果</p>${cards}</main></html>`);
}
