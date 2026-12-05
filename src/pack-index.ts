import createHash from 'sha.js';

/** Git pack index v2. This module locates objects without loading the pack. */
export class PackIndex {
  private constructor(private readonly bytes: Uint8Array, private readonly count: number,
    private readonly names: number, private readonly offsets: number, private readonly large: number) {}

  static async open(bytes: Uint8Array): Promise<PackIndex> {
    if (bytes.byteLength < 8 + 1024 + 40) throw new Error('Git 索引文件不完整');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0) !== 0xff744f63 || view.getUint32(4) !== 2) throw new Error('不支持此 Git 索引格式');
    let last = 0;
    for (let i = 0; i < 256; i++) {
      const next = view.getUint32(8 + i * 4);
      if (next < last) throw new Error('Git 索引目录损坏');
      last = next;
    }
    const count = last, names = 1032, offsets = names + count * 24, large = offsets + count * 4;
    if (!Number.isSafeInteger(large) || large + 40 > bytes.length) throw new Error('Git 索引文件不完整');
    const largeBytes = bytes.length - large - 40;
    if (largeBytes % 8) throw new Error('Git 索引偏移表损坏');
    const digest = createHash('sha1').update(bytes.subarray(0, bytes.length - 20)).digest('hex');
    const expected = [...bytes.subarray(bytes.length - 20)].map(value => value.toString(16).padStart(2, '0')).join('');
    if (digest !== expected) throw new Error('Git 索引校验失败');
    return new PackIndex(bytes, count, names, offsets, large);
  }

  get packChecksum(): string {
    return [...this.bytes.subarray(this.bytes.length - 40, this.bytes.length - 20)].map(x => x.toString(16).padStart(2, '0')).join('');
  }

  /** Compact offset directory; object names remain in the original index. */
  layout(packSize: number) {
    if (!Number.isSafeInteger(packSize) || packSize < 32) throw new Error('Git 数据包大小无效');
    const view = new DataView(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength);
    const offsets = new Float64Array(this.count); const ordinal = new Map<number, number>();
    for (let i = 0; i < this.count; i++) {
      const value = view.getUint32(this.offsets + i * 4); let start = value;
      if (value & 0x80000000) {
        const p = this.large + (value & 0x7fffffff) * 8;
        if (p + 8 > this.bytes.length - 40) throw new Error('Git 索引偏移表损坏');
        const large = view.getBigUint64(p);
        if (large > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Git 对象偏移超出支持范围');
        start = Number(large);
      }
      if (start < 12 || start >= packSize - 20 || ordinal.has(start)) throw new Error('Git 对象偏移无效');
      offsets[i] = start; ordinal.set(start, i);
    }
    offsets.sort();
    const at = (start: number) => {
      const i = ordinal.get(start); if (i === undefined) return undefined;
      let low = 0, high = offsets.length;
      while (low < high) { const mid = Math.floor((low + high) / 2); if (offsets[mid] < start) low = mid + 1; else high = mid; }
      const oid = [...this.bytes.subarray(this.names + i * 20, this.names + (i + 1) * 20)].map(x => x.toString(16).padStart(2, '0')).join('');
      return { oid, start, end: offsets[low + 1] ?? packSize - 20 };
    };
    return { count: this.count, at, find: (oid: string) => { const offset = this.find(oid); return offset === null ? undefined : at(offset); } };
  }

  locations(packSize: number): { oid: string; start: number; end: number }[] {
    if (!Number.isSafeInteger(packSize) || packSize < 32) throw new Error('Git 数据包大小无效');
    const view = new DataView(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength);
    const rows = [];
    for (let i = 0; i < this.count; i++) {
      const oid = [...this.bytes.subarray(this.names + i * 20, this.names + (i + 1) * 20)].map(x => x.toString(16).padStart(2, '0')).join('');
      const v = view.getUint32(this.offsets + i * 4);
      let start = v;
      if (v & 0x80000000) {
        const p = this.large + (v & 0x7fffffff) * 8;
        if (p + 8 > this.bytes.length - 40) throw new Error('Git 索引偏移表损坏');
        const large = view.getBigUint64(p);
        if (large > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Git 对象偏移超出支持范围');
        start = Number(large);
      }
      if (start < 12 || start >= packSize - 20) throw new Error('Git 对象偏移无效');
      rows.push({ oid, start, end: 0 });
    }
    rows.sort((a, b) => a.start - b.start);
    for (let i = 0; i < rows.length; i++) {
      rows[i].end = rows[i + 1]?.start ?? packSize - 20;
      if (rows[i].end <= rows[i].start) throw new Error('Git 对象偏移无效');
    }
    return rows;
  }

  /** Return null when absent; reject malformed offsets rather than guessing. */
  find(oid: string): number | null {
    if (!/^[0-9a-f]{40}$/.test(oid)) throw new Error('Git 对象编号无效');
    const key = Uint8Array.from(oid.match(/../g)!, part => parseInt(part, 16));
    const view = new DataView(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength);
    let low = key[0] ? view.getUint32(8 + (key[0] - 1) * 4) : 0;
    let high = view.getUint32(8 + key[0] * 4);
    if (high > this.count || low > high) throw new Error('Git 索引目录损坏');
    while (low < high) {
      const mid = Math.floor((low + high) / 2), start = this.names + mid * 20;
      let cmp = 0;
      for (let i = 0; i < 20 && !cmp; i++) cmp = this.bytes[start + i] - key[i];
      if (cmp < 0) low = mid + 1;
      else if (cmp > 0) high = mid;
      else {
        const value = view.getUint32(this.offsets + mid * 4);
        if (!(value & 0x80000000)) return value;
        const position = this.large + (value & 0x7fffffff) * 8;
        if (position + 8 > this.bytes.length - 40) throw new Error('Git 索引偏移表损坏');
        const offset = view.getBigUint64(position);
        if (offset > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Git 对象偏移超出支持范围');
        return Number(offset);
      }
    }
    return null;
  }
}
