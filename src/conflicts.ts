import { mergeSections, textFile } from './merge';
import { parsePointer } from './lfs';
import { hash } from './storage';
import { diffLines } from 'diff';

export async function localConflictCopyPath(path: string, exists: (path: string) => Promise<boolean>) {
  const dot = path.lastIndexOf('.');
  const split = dot > path.lastIndexOf('/') + 1 ? dot : path.length;
  for (let index = 1; ; index++) {
    const suffix = index === 1 ? '' : ` ${index}`;
    const candidate = `${path.slice(0, split)} (本机副本${suffix})${path.slice(split)}`;
    if (!await exists(candidate)) return candidate;
  }
}

export type ConflictSide = 'local' | 'remote';
export interface ConflictVersions {
  local: Uint8Array | null;
  remote: Uint8Array | null;
  merged: Uint8Array | null;
  base?: Uint8Array | null;
  revision?: string;
}
export interface ConflictBlock {
  local: string;
  remote: string;
  localLine?: number;
  remoteLine?: number;
}
export interface ConflictPlan {
  blocks: ConflictBlock[];
  sections: Array<string | number>;
  wholeFile: boolean;
  identicalText?: boolean;
}
export interface ConflictResolution {
  path: string;
  choice: ConflictSide | 'edit';
  edited?: string;
  fingerprint: string;
}
export async function conflictFingerprint(versions: ConflictVersions): Promise<string> {
  const values = await Promise.all([versions.local, versions.remote, versions.base].map(bytes =>
    bytes === undefined ? 'unknown' : bytes === null ? 'deleted' : hash(bytes)));
  return JSON.stringify([versions.revision, ...values]);
}
const decode = (bytes: Uint8Array | null) => bytes ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes) : '';
const supported = (bytes: Uint8Array | null) => bytes === null
  || (bytes.length <= 1024 * 1024 && textFile(bytes) && !parsePointer(bytes));

export function textConflictPlan(local: Uint8Array | null, remote: Uint8Array | null): ConflictPlan | null {
  if (!local || !remote || !supported(local) || !supported(remote)) return null;
  return textDifference(decode(local), decode(remote));
}

function textDifference(local: string, remote: string, localLine = 1, remoteLine = 1): ConflictPlan {
  if (local === remote) return { blocks: [], sections: [local], wholeFile: false };
  const changes = withinLineLimit(local, 16_384) && withinLineLimit(remote, 16_384)
    ? diffLines(local, remote, { maxEditLength: 256 }) : undefined;
  if (!changes) return { blocks: [{ local, remote, localLine, remoteLine }], sections: [0], wholeFile: false };
  const blocks: ConflictBlock[] = [];
  const sections: Array<string | number> = [];
  let block: ConflictBlock | undefined;
  for (const change of changes) {
    if (!change.added && !change.removed) {
      sections.push(change.value);
      block = undefined;
    } else {
      if (!block) {
        block = { local: '', remote: '', localLine, remoteLine };
        sections.push(blocks.length);
        blocks.push(block);
      }
      if (change.removed) block.local += change.value;
      else block.remote += change.value;
    }
    if (!change.added) localLine += change.count;
    if (!change.removed) remoteLine += change.count;
  }
  return { blocks, sections, wholeFile: false };
}

function withinLineLimit(text: string, limit: number): boolean {
  let offset = 0;
  for (let lines = 0; offset < text.length; lines++) {
    if (lines >= limit) return false;
    const newline = text.indexOf('\n', offset);
    if (newline < 0) break;
    offset = newline + 1;
  }
  return true;
}

// diff3 has no work limit. For longer notes, first establish that both edits are small.
function boundedMergeSections(base: string, local: string, remote: string) {
  const contents = [base, local, remote];
  if (!contents.every(text => withinLineLimit(text, 4096))) return [];
  if (!contents.every(text => withinLineLimit(text, 192))
    && (!diffLines(base, local, { maxEditLength: 64 }) || !diffLines(base, remote, { maxEditLength: 64 }))) return [];
  return mergeSections(contents);
}

export function conflictPlan(versions: ConflictVersions): ConflictPlan {
  const blocks: ConflictBlock[] = [];
  const sections: Array<string | number> = [];
  if (versions.base !== undefined && supported(versions.base)
    && versions.local !== null && supported(versions.local) && versions.remote !== null && supported(versions.remote)) {
    for (const section of boundedMergeSections(decode(versions.base), decode(versions.local), decode(versions.remote))) {
      if (section.ok) sections.push(section.ok.join(''));
      if (section.conflict) {
        const chunk = textDifference(section.conflict.a.join(''), section.conflict.b.join(''),
          section.conflict.aIndex + 1, section.conflict.bIndex + 1);
        const offset = blocks.length;
        sections.push(...chunk.sections.map(part => typeof part === 'number' ? part + offset : part));
        blocks.push(...chunk.blocks);
      }
    }
    if (blocks.length) return { blocks, sections, wholeFile: false };
  }
  const difference = textConflictPlan(versions.local, versions.remote);
  if (difference?.blocks.length) return difference;
  return { blocks: [{ local: '', remote: '' }], sections: [0], wholeFile: true, identicalText: difference !== null };
}
export function assembleConflict(plan: ConflictPlan, choices: Array<ConflictSide | undefined>): string {
  if (plan.blocks.some((_, index) => !choices[index])) throw new Error('请为每一处冲突选择要保留的内容');
  return plan.sections.map(section => typeof section === 'string' ? section : plan.blocks[section][choices[section]!]).join('');
}
