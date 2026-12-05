import { createHash } from 'node:crypto';
import { mergeText, textFile } from '../src/merge';

export interface Version {
  account: string; library: string; epoch: string; revision: string; schema: number;
  files: Record<string, Buffer>;
}
export interface FileChoice {
  path: string; reason: string; local: Buffer | null; remote: Buffer | null;
  choices: string[]; localHash: string | null; remoteHash: string | null;
}
export interface Comparison {
  local: Version; remote: Version; files: Record<string, Buffer>; conflicts: FileChoice[];
  boundary: string[]; blocked: string[];
}
export const hash = (bytes: Uint8Array | null) => bytes === null ? null : createHash('sha256').update(bytes).digest('hex');
const same = (a: Buffer | null, b: Buffer | null) => hash(a) === hash(b);

// Preflight produces a reviewable plan. It does not change either side.
export function compareVersions(local: Version, remote: Version, base: Version | null): Comparison {
  const result: Comparison = { local, remote, files: {}, conflicts: [], boundary: [], blocked: [] };
  if (local.schema !== 1 || remote.schema !== 1) result.blocked.push('同步格式版本不兼容，需要更新插件');
  if (local.account !== remote.account) result.boundary.push('网盘账号不同，需要确认切换账号');
  if (local.library !== remote.library) result.boundary.push('笔记库编号不同，需要确认导入或合并');
  if (local.epoch !== remote.epoch) result.boundary.push('整理代次不同，需要确认新基准');
  const names = [...new Set([...Object.keys(local.files), ...Object.keys(remote.files)])];
  const folded = new Map<string, string>();
  for (const name of names) {
    if (name.includes('\\') || name.split('/').some(part => !part || part === '.' || part === '..')) result.blocked.push(`路径无效：${name}`);
    const key = name.toLowerCase();
    if (folded.has(key) && folded.get(key) !== name) result.blocked.push(`跨设备大小写冲突：${name}`);
    folded.set(key, name);
    if (names.some(other => other !== name && other.startsWith(name + '/'))) result.blocked.push(`文件与目录路径冲突：${name}`);
  }
  const common = base && base.library === local.library && base.library === remote.library
    && base.epoch === local.epoch && base.epoch === remote.epoch;
  for (const path of new Set([...Object.keys(local.files), ...Object.keys(remote.files), ...Object.keys(base?.files ?? {})])) {
    const a = local.files[path] ?? null; const b = remote.files[path] ?? null;
    const previous = common ? base!.files[path] ?? null : null;
    let desired: Buffer | null = a;
    let reason = '';
    if (same(a, b)) desired = a;
    else if (!common) reason = result.boundary.length ? '连接或整理基准不同' : '共同基准缺失';
    else if (same(a, previous)) desired = b;
    else if (same(b, previous)) desired = a;
    else if (!a || !b) reason = '删除与修改冲突';
    else if (previous && textFile(previous) && textFile(a) && textFile(b)) {
      const merged = mergeText([previous.toString(), a.toString(), b.toString()]);
      if (merged.cleanMerge) desired = Buffer.from(merged.mergedText); else reason = '同一段落双方修改';
    } else reason = previous ? '二进制附件双方修改' : '同名新增内容不同';
    if (reason) result.conflicts.push({ path, reason, local: a, remote: b,
      choices: a && b ? ['保留本机', '保留云端', '保留两份', ...(textFile(a) && textFile(b) ? ['编辑后保存'] : [])] : ['保留本机', '保留云端'],
      localHash: hash(a), remoteHash: hash(b) });
    else if (desired) result.files[path] = desired;
  }
  return result;
}

export function choose(plan: Comparison, path: string, choice: string, currentLocal: Buffer | null,
  currentRemote: Buffer | null, edited?: Buffer) {
  if (plan.blocked.length) throw new Error(plan.blocked.join('；'));
  const item = plan.conflicts.find(item => item.path === path);
  if (!item) throw new Error('未找到冲突文件');
  if (hash(currentLocal) !== item.localHash || hash(currentRemote) !== item.remoteHash) throw new Error('预览后版本发生变化，请重新比较');
  if (!item.choices.includes(choice)) throw new Error('该冲突不支持此操作');
  if (choice === '保留两份') {
    if (item.local) plan.files[path] = item.local;
    let copy = path + '.remote'; let suffix = 1;
    while (plan.files[copy] || plan.local.files[copy] || plan.remote.files[copy]) copy = path + `.remote-${suffix++}`;
    plan.files[copy] = item.remote!;
  } else {
    const selected = choice === '保留本机' ? item.local : choice === '保留云端' ? item.remote : edited;
    if (selected === undefined) throw new Error('缺少编辑结果');
    if (selected) plan.files[path] = selected; else delete plan.files[path];
  }
  plan.conflicts = plan.conflicts.filter(conflict => conflict !== item);
}
