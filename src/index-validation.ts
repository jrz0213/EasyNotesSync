import { Buffer } from 'buffer';

const sparseWorktree = '当前仓库使用稀疏检出或 skip-worktree 标记，请先恢复完整工作区再同步';

/** Refuse to replace an index whose format or unresolved entries we cannot preserve. */
export async function assertNoUnmergedIndex(bytes: Uint8Array, options: { requireFullWorktree?: boolean } = {}) {
  const data = Buffer.from(bytes);
  if (data.length < 32 || data.toString('ascii', 0, 4) !== 'DIRC') throw new Error('Git 暂存区格式无效');
  const checksum = new Uint8Array(await crypto.subtle.digest('SHA-1', new Uint8Array(data.subarray(0, -20)).buffer));
  if (!Buffer.from(checksum).equals(data.subarray(-20))) throw new Error('Git 暂存区校验失败，请先检查仓库');
  const version = data.readUInt32BE(4); const count = data.readUInt32BE(8);
  if (version !== 2 && version !== 3) throw new Error('Git 暂存区版本暂不支持');
  let offset = 12; let emptyName = false;
  for (let index = 0; index < count; index++) {
    if (offset + 62 > data.length - 20) throw new Error('Git 暂存区格式无效');
    const flags = data.readUInt16BE(offset + 60);
    if (flags & 0x3000) throw new Error('Git 暂存区存在未解决的冲突，请先在 Git 中处理');
    const name = offset + 62 + (flags & 0x4000 ? 2 : 0);
    if (name >= data.length - 20) throw new Error('Git 暂存区格式无效');
    // A Desktop snapshot treats missing tracked paths as deletions. A parent
    // commit can preserve unrelated flags because it uses explicit pathspecs.
    if (options.requireFullWorktree) {
      const extended = flags & 0x4000 ? data.readUInt16BE(offset + 62) : 0;
      if (extended & 0x4000) throw new Error(sparseWorktree);
      if (flags & 0x8000) throw new Error('Git 暂存区包含 assume-unchanged 标记，请先清除此标记再同步');
    }
    const end = data.indexOf(0, name);
    if (end < name || end >= data.length - 20) throw new Error('Git 暂存区格式无效');
    if (end === name) emptyName = true;
    offset += Math.ceil((end - offset + 1) / 8) * 8;
  }
  if (offset > data.length - 20) throw new Error('Git 暂存区格式无效');
  while (offset < data.length - 20) {
    if (offset + 8 > data.length - 20) throw new Error('Git 暂存区格式无效');
    const signature = data.toString('ascii', offset, offset + 4);
    const size = data.readUInt32BE(offset + 4);
    if (size > data.length - 20 - offset - 8) throw new Error('Git 暂存区格式无效');
    if (options.requireFullWorktree && signature === 'sdir') throw new Error(sparseWorktree);
    if (signature === 'link' || signature === 'sdir' || /^[a-z]/.test(signature)) throw new Error('Git 暂存区格式暂不支持，请先在 Git 中转换为普通暂存区');
    offset += 8 + size;
  }
  if (emptyName) throw new Error('Git 暂存区格式无效');
}
