import type { DecodedPackObject } from './pack-entry';

/** Read parent IDs only after the object reader has verified the commit hash. */
export function packedCommitParents(object: DecodedPackObject | undefined): string[] | undefined {
  if (!object || object.type !== 'commit') return undefined;
  const data = object.bytes;
  let end = -1;
  for (let i = 0; i + 1 < data.length; i++) if (data[i] === 10 && data[i + 1] === 10) { end = i; break; }
  if (end < 0) return undefined;
  const header = new TextDecoder().decode(data.subarray(0, end));
  if (!/^tree [0-9a-f]{40}\n/.test(header + '\n')) return undefined;
  const parents: string[] = [];
  for (const line of header.split('\n')) {
    if (!line.startsWith('parent ')) continue;
    if (!/^parent [0-9a-f]{40}$/.test(line)) return undefined;
    parents.push(line.slice(7));
  }
  return parents;
}

type ReadObject = (oid: string) => Promise<DecodedPackObject | undefined>;
type TreeEntry = { oid: string; mode: number };

async function rootTree(commitOid: string, read: ReadObject) {
  const commit = await read(commitOid);
  if (!commit || commit.type !== 'commit') return undefined;
  const header = new TextDecoder().decode(commit.bytes.subarray(0, 128));
  return /^tree ([0-9a-f]{40})\n/.exec(header)?.[1];
}

const treeDecoder = new TextDecoder('utf-8', { fatal: true });
function isDirectory(mode: number) { return (mode & 0o170000) === 0o040000; }

async function readDirectory(oid: string, read: ReadObject, prefix: string, filepath?: string) {
  const object = await read(oid);
  if (!object || object.type !== 'tree') throw new Error('Missing Git tree');
  const entries = new Map<string, TreeEntry>();
  const data = object.bytes;
  for (let pos = 0; pos < data.length;) {
    const space = data.indexOf(32, pos), zero = data.indexOf(0, space + 1);
    if (space < pos || zero <= space + 1 || zero + 21 > data.length) throw new Error('Invalid Git tree entry');
    const rawMode = treeDecoder.decode(data.subarray(pos, space));
    const name = treeDecoder.decode(data.subarray(space + 1, zero));
    if (!/^[0-7]{5,6}$/.test(rawMode) || name === '.' || name === '..' || /[\/\\\x00-\x1f]/.test(name)) throw new Error('Invalid Git tree entry');
    const mode = parseInt(rawMode, 8), path = prefix + name;
    pos = zero + 21;
    if (filepath && !(isDirectory(mode) ? filepath.startsWith(path + '/') : filepath === path)) continue;
    if (entries.has(path)) throw new Error('Duplicate Git tree entry');
    const child = [...data.subarray(zero + 1, pos)].map(x => x.toString(16).padStart(2, '0')).join('');
    entries.set(path, { oid: child, mode });
  }
  return entries;
}

/** Return undefined when a tree needed for the requested path or listing is unavailable. */
export async function packedTree(commitOid: string, read: ReadObject, filepath?: string, signal?: AbortSignal) {
  const entries = new Map<string, TreeEntry>();
  const visit = async (oid: string, prefix: string, depth: number) => {
    signal?.throwIfAborted();
    if (depth > 256 || entries.size > 1000000) throw new Error('Git tree exceeds listing limit');
    for (const [path, entry] of await readDirectory(oid, read, prefix, filepath)) {
      if (isDirectory(entry.mode)) await visit(entry.oid, path + '/', depth + 1);
      else entries.set(path, entry);
    }
  };
  try {
    signal?.throwIfAborted();
    const root = await rootTree(commitOid, read);
    signal?.throwIfAborted();
    if (!root) return undefined;
    await visit(root, '', 0);
    signal?.throwIfAborted();
    return entries;
  } catch { signal?.throwIfAborted(); return undefined; }
}

export async function packedChangedTrees(previous: string, current: string, read: ReadObject) {
  const before = new Map<string, TreeEntry>(), after = new Map<string, TreeEntry>();
  const visit = async (oldOid: string | undefined, newOid: string | undefined, prefix: string, depth: number) => {
    if (oldOid === newOid) return;
    if (depth > 256 || Math.max(before.size, after.size) > 1000000) throw new Error('Git tree exceeds listing limit');
    const left = oldOid ? await readDirectory(oldOid, read, prefix) : new Map<string, TreeEntry>();
    const right = newOid ? await readDirectory(newOid, read, prefix) : new Map<string, TreeEntry>();
    for (const path of new Set([...left.keys(), ...right.keys()])) {
      const old = left.get(path), next = right.get(path);
      if (old && next && old.mode === next.mode && old.oid === next.oid) continue;
      const oldDir = old && isDirectory(old.mode), newDir = next && isDirectory(next.mode);
      if (old && !oldDir) before.set(path, old);
      if (next && !newDir) after.set(path, next);
      if (oldDir || newDir) await visit(oldDir ? old.oid : undefined, newDir ? next.oid : undefined, path + '/', depth + 1);
    }
  };
  try {
    const left = await rootTree(previous, read), right = await rootTree(current, read);
    if (!left || !right) return undefined;
    await visit(left, right, '', 0);
    return { before, after };
  } catch { return undefined; }
}
