import { Storage } from './storage';
import { inflatedPrefix } from './git-size-header';
import { PackIndex } from './pack-index';
import { PackedObjectReader } from './packed-object-reader';
import { readResourceRange } from './resource-range';
import type { DecodedPackObject } from './pack-entry';
import createHash from 'sha.js';

export async function deflateGitObject(object: DecodedPackObject): Promise<ArrayBuffer> {
  const raw = new Blob([`${object.type} ${object.bytes.length}\0`, new Uint8Array(object.bytes).buffer]);
  return new Response(raw.stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer();
}

/** Optional read-only fast path; any unsupported situation falls back to Git. */
export class PackedStore {
  private readers?: Promise<Array<{ path: string; size: number; mtime: number; ctime: number; reader: PackedObjectReader }>>;
  private readonly smallObjects = new Map<string, DecodedPackObject>();
  private smallObjectBytes = 0;
  constructor(private readonly storage: Storage, private readonly gitdir: string, private readonly smallPackBudget = 0) {}

  private remember(oid: string, object: DecodedPackObject): DecodedPackObject {
    // This store lives for one status check or sync. Never retain attachment
    // contents; bound both each cached item and the whole temporary cache.
    if ((object.type === 'commit' || object.type === 'tree') && object.bytes.length <= 256 * 1024 &&
        this.smallObjectBytes + object.bytes.length <= 8 * 1048576 && !this.smallObjects.has(oid)) {
      this.smallObjects.set(oid, object); this.smallObjectBytes += object.bytes.length;
    }
    return object;
  }

  private async open() {
    const result: Array<{ path: string; size: number; mtime: number; ctime: number; reader: PackedObjectReader }> = [];
    const resource = this.storage.adapter.getResourcePath;
    const native = this.storage.readNativeRange;
    const folder = `${this.gitdir}/objects/pack`;
    if ((!resource && !native) || typeof DecompressionStream === 'undefined' || !await this.storage.adapter.exists(folder)) return result;
    let remaining = this.smallPackBudget;
    for (const indexPath of (await this.storage.adapter.list(folder)).files.filter(name => name.endsWith('.idx'))) {
      try {
        const indexStat = await this.storage.adapter.stat(indexPath);
        if (!indexStat || indexStat.type !== 'file' || indexStat.size < 1 || indexStat.size > 32 * 1048576) continue;
        // Validate a nonzero offset against the small index before using ranges
        // on a potentially huge pack. Some handlers ignore the requested start.
        const indexBytes = await this.storage.read(indexPath);
        if (indexBytes.length !== indexStat.size) continue;
        const probe = Math.max(0, indexBytes.length - 20);
        const readRange = (path: string, start: number, end: number, size: number) => native
          ? native(path, start, end)
          : readResourceRange(resource!.call(this.storage.adapter, path), start, end, size);
        const sample = await readRange(indexPath, probe, probe + 1, indexStat.size);
        if (sample[0] !== indexBytes[probe]) continue;
        const path = indexPath.slice(0, -4) + '.pack'; const stat = await this.storage.adapter.stat(path);
        if (!stat || stat.type !== 'file' || stat.size < 32) continue;
        const index = await PackIndex.open(indexBytes);
        const read = (start: number, end: number) => readRange(path, start, end, stat.size);
        const snapshot = stat.size <= remaining ? await read(0, stat.size) : undefined;
        if (snapshot) remaining -= snapshot.byteLength;
        const reader = await PackedObjectReader.open(index, stat.size, snapshot
          ? async (start, end) => snapshot.subarray(start, end) : read, 32 * 1048576);
        result.push({ path, size: stat.size, mtime: stat.mtime, ctime: stat.ctime, reader });
      } catch { /* Original Git implementation remains authoritative on failure. */ }
    }
    return result;
  }

  async blobSize(oid: string) {
    if (!/^[a-f0-9]{40}$/.test(oid)) return undefined;
    // A preview can show "size unknown" when the adapter cannot read a header.
    // Never recover by loading the entire object just to determine its size.
    return this.readBlobSize(oid).catch(() => undefined);
  }

  private async readBlobSize(oid: string) {
    const loose = `${this.gitdir}/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;
    const stat = await this.storage.adapter.stat(loose);
    if (stat?.type === 'file') {
      const url = this.storage.adapter.getResourcePath?.(loose);
      const native = this.storage.readNativeRange;
      const bytes = stat.size <= 65536 ? await this.storage.read(loose) : undefined;
      if (!bytes && !native && !url) return undefined;
      const header = await inflatedPrefix((start, end) => {
        if (bytes) return Promise.resolve(bytes.subarray(start, end));
        if (native) return native(loose, start, end);
        return readResourceRange(url!, start, end, stat.size);
      }, 0, stat.size);
      const match = /^blob (\d+)\0/.exec(new TextDecoder().decode(header));
      return match && Number.isSafeInteger(Number(match[1])) ? Number(match[1]) : undefined;
    }
    this.readers ??= this.open();
    for (const pack of await this.readers) {
      const size = await pack.reader.objectSize(oid);
      if (size !== undefined) return size;
    }
    return undefined;
  }

  async object(oid: string): Promise<DecodedPackObject | undefined> {
    return this.resolve(oid, new Set(), 0);
  }

  private async resolve(oid: string, active: Set<string>, depth: number): Promise<DecodedPackObject | undefined> {
    if (active.has(oid) || depth > 32) return undefined;
    if (!/^[0-9a-f]{40}$/.test(oid)) return undefined;
    const cached = this.smallObjects.get(oid); if (cached) return cached;
    // Bound both compressed input and decompressed output before accepting a
    // loose object. A small compressed file can otherwise expand dramatically.
    try {
      const loose = `${this.gitdir}/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;
      const stat = await this.storage.adapter.stat(loose);
      if (stat?.type === 'file' && stat.size <= 4 * 1048576 && typeof DecompressionStream !== 'undefined') {
        const compressed = await this.storage.read(loose);
        const reader = new Blob([new Uint8Array(compressed).buffer]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
        const chunks: Uint8Array[] = []; let length = 0;
        try {
          for (;;) {
            const part = await reader.read(); if (part.done) break;
            length += part.value.length;
            if (length > 32 * 1048576 + 64) throw new Error('Git 对象超过安全读取大小');
            chunks.push(part.value);
          }
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
        const wrapped = new Uint8Array(length); let offset = 0;
        for (const chunk of chunks) { wrapped.set(chunk, offset); offset += chunk.length; }
        const zero = wrapped.indexOf(0); if (zero < 0 || zero > 63) throw new Error('Git 对象头无效');
        const header = new TextDecoder().decode(wrapped.subarray(0, zero));
        const match = /^(commit|tree|blob|tag) (0|[1-9][0-9]*)$/.exec(header);
        if (!match || Number(match[2]) !== wrapped.length - zero - 1) throw new Error('Git 对象大小无效');
        if (createHash('sha1').update(wrapped).digest('hex') === oid) {
          return this.remember(oid, { type: match[1] as DecodedPackObject['type'], bytes: wrapped.subarray(zero + 1) });
        }
      }
    } catch { /* If the object changed, the original Git path will retry. */ }
    if (!this.readers) this.readers = this.open().catch(() => []);
    for (const item of await this.readers) {
      try {
        const before = await this.storage.adapter.stat(item.path);
        if (!before || before.size !== item.size || before.mtime !== item.mtime || before.ctime !== item.ctime) continue;
        const result = await item.reader.object(oid, (base, stack, level) => this.resolve(base, stack, level), active, depth);
        if (!result) continue;
        const after = await this.storage.adapter.stat(item.path);
        if (!after || after.size !== item.size || after.mtime !== item.mtime || after.ctime !== item.ctime) continue;
        return this.remember(oid, result);
      } catch { /* A fresh read through Git handles unsupported or invalid data. */ }
    }
    return undefined;
  }

  async blob(oid: string): Promise<Uint8Array | undefined> {
    const result = await this.object(oid);
    return result?.type === 'blob' ? result.bytes : undefined;
  }
}
