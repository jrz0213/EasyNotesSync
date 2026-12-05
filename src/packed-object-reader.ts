import { PackIndex } from './pack-index';
import { inflatedPrefix } from './git-size-header';
import { decodePackEntryStream, type DecodedPackObject } from './pack-entry';

type RangeReader = (start: number, end: number) => Promise<Uint8Array>;

/** Reads bounded entries from one pack; callers provide stable random access. */
export class PackedObjectReader {
  private constructor(private readonly read: RangeReader, private readonly layout: ReturnType<PackIndex['layout']>, private readonly maxBytes: number) {}

  static async open(index: PackIndex, size: number, read: RangeReader, maxBytes: number) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > 32 * 1048576) throw new Error('Git 对象读取限制无效');
    const layout = index.layout(size);
    const header = await read(0, 12), trailer = await read(size - 20, size);
    if (header.length !== 12 || new TextDecoder().decode(header.subarray(0, 4)) !== 'PACK') throw new Error('Git 数据包头部损坏');
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    if (![2, 3].includes(view.getUint32(4)) || view.getUint32(8) !== layout.count) throw new Error('Git 数据包与索引不匹配');
    const checksum = [...trailer].map(x => x.toString(16).padStart(2, '0')).join('');
    if (checksum !== index.packChecksum) throw new Error('Git 数据包与索引不匹配');
    return new PackedObjectReader(read, layout, maxBytes);
  }

  async objectSize(oid: string) {
    const row = this.layout.find(oid); if (!row) return undefined;
    const header = await this.read(row.start, Math.min(row.end, row.start + 64));
    let pos = 0, c = header[pos++], size = c & 15, scale = 16;
    const kind = (c >> 4) & 7;
    while (c & 128) {
      if (pos >= header.length) return undefined;
      c = header[pos++]; size += (c & 127) * scale; scale *= 128;
      if (!Number.isSafeInteger(size) || !Number.isSafeInteger(scale)) return undefined;
    }
    if (kind === 3) return size;
    if (kind === 7) pos += 20;
    else if (kind === 6) { while (pos < header.length && header[pos++] & 128) {} }
    else return undefined;
    if (row.start + pos >= row.end) return undefined;
    const delta = await inflatedPrefix(this.read, row.start + pos, row.end);
    let index = 0;
    while (index < delta.length && delta[index++] & 128) {}
    size = 0; scale = 1;
    while (index < delta.length) {
      c = delta[index++]; size += (c & 127) * scale;
      if (!Number.isSafeInteger(size)) return undefined;
      if (!(c & 128)) return size;
      scale *= 128;
    }
    return undefined;
  }

  async object(oid: string, external?: (oid: string, active: Set<string>, depth: number) => Promise<DecodedPackObject | undefined>,
    active = new Set<string>(), initialDepth = 0): Promise<DecodedPackObject | null> {
    const row = this.layout.find(oid); if (!row) return null;
    const visit = async (start: number, depth: number): Promise<DecodedPackObject> => {
      const entry = this.layout.at(start);
      if (!entry || active.has(entry.oid) || depth > 32) throw new Error('Git 增量引用无效或过深');
      active.add(entry.oid);
      try {
        return await decodePackEntryStream(start, entry.end, entry.oid, {
          offset: next => visit(next, depth + 1),
          oid: async next => {
            const found = this.layout.find(next);
            if (found) return visit(found.start, depth + 1);
            if (active.has(next) || depth >= 32) throw new Error('Git 增量引用无效或过深');
            const result = await external?.(next, active, depth + 1);
            if (!result) throw new Error('Git 增量基础对象不可用');
            return result;
          },
        }, this.maxBytes, this.read);
      } finally { active.delete(entry.oid); }
    };
    return visit(row.start, initialDepth);
  }
}
