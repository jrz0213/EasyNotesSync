/** Apply a Git pack delta with explicit bounds before allocating its result. */
export function applyGitDelta(base: Uint8Array, delta: Uint8Array, maxResultBytes: number): Uint8Array {
  if (!Number.isSafeInteger(maxResultBytes) || maxResultBytes < 0) throw new Error('Git 对象大小限制无效');
  let position = 0;
  const byte = () => {
    if (position >= delta.length) throw new Error('Git 增量数据不完整');
    return delta[position++];
  };
  const variable = () => {
    let value = 0, multiplier = 1;
    for (let i = 0; i < 8; i++) {
      const next = byte(); value += (next & 0x7f) * multiplier;
      if (!Number.isSafeInteger(value)) throw new Error('Git 增量大小无效');
      if (!(next & 0x80)) return value;
      multiplier *= 128;
    }
    throw new Error('Git 增量大小无效');
  };
  if (variable() !== base.length) throw new Error('Git 增量基础对象大小不匹配');
  const size = variable();
  if (size > maxResultBytes) throw new Error('Git 对象超过安全读取大小');
  const result = new Uint8Array(size); let written = 0;
  while (position < delta.length) {
    const opcode = byte();
    if (opcode & 0x80) {
      let start = 0, length = 0;
      for (let i = 0; i < 4; i++) if (opcode & (1 << i)) start += byte() * 2 ** (8 * i);
      for (let i = 0; i < 3; i++) if (opcode & (0x10 << i)) length += byte() * 2 ** (8 * i);
      if (length === 0) length = 65536;
      if (start + length > base.length || written + length > size) throw new Error('Git 增量复制范围无效');
      result.set(base.subarray(start, start + length), written); written += length;
    } else {
      if (!opcode || position + opcode > delta.length || written + opcode > size) throw new Error('Git 增量插入范围无效');
      result.set(delta.subarray(position, position + opcode), written); position += opcode; written += opcode;
    }
  }
  if (written !== size) throw new Error('Git 增量结果大小不匹配');
  return result;
}
