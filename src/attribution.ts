import git from 'isomorphic-git';
import { diffArrays } from 'diff';
import type { Engine } from './engine';
import { textFile } from './merge';
import { parsePointer } from './lfs';

export interface LineOrigin { line: number; text: string; oid: string | null; author: string; timestamp: number; message: string }

function unchangedLines(before: string[], after: string[]): Map<number, number> {
  const mapping = new Map<number, number>();
  let previous = 0;
  let current = 0;
  for (const part of diffArrays(before, after)) {
    if (part.added) current += part.value.length;
    else if (part.removed) previous += part.value.length;
    else for (let index = 0; index < part.value.length; index++) mapping.set(current++, previous++);
  }
  return mapping;
}

export async function lineHistory(engine: Engine, path: string, text: string, first: number, last: number, signal?: AbortSignal): Promise<LineOrigin[]> {
  const lines = text.split(/\r?\n/);
  if (first < 0 || last < first || last >= lines.length) throw new Error('选中的行范围无效');
  const head = await engine.head();
  const nodes = new Map<string, { commit: Awaited<ReturnType<typeof git.readCommit>>['commit']; lines: string[]; attachment: boolean; parents: Map<string, Map<number, number>> }>();
  const load = async (oid: string) => {
    let node = nodes.get(oid);
    if (node) return node;
    signal?.throwIfAborted();
    const { commit } = await git.readCommit({ ...engine.options, oid });
    const blob = await engine.blob(oid, path);
    const attachment = Boolean(blob && (!textFile(blob) || parsePointer(blob)));
    node = { commit, lines: blob && !attachment ? new TextDecoder().decode(blob).split(/\r?\n/) : [], attachment, parents: new Map() };
    nodes.set(oid, node);
    return node;
  };
  const initial = head ? await load(head) : null;
  if (initial?.attachment) throw new Error('此版本为附件，请在文件历史中查看');
  const working = unchangedLines(initial?.lines ?? [], lines);
  const origins: LineOrigin[] = [];
  for (let line = first; line <= last; line++) {
    signal?.throwIfAborted();
    let oid = head;
    let position = working.get(line);
    if (position === undefined || !oid) {
      origins.push({ line: line + 1, text: lines[line], oid: null, author: '本机尚未保存到历史', timestamp: 0, message: '本地修改' });
      continue;
    }
    while (oid) {
      signal?.throwIfAborted();
      const node = await load(oid);
      let inherited: { oid: string; position: number } | undefined;
      for (const parent of node.commit.parent) {
        let mapping = node.parents.get(parent);
        if (!mapping) {
          mapping = unchangedLines((await load(parent)).lines, node.lines);
          node.parents.set(parent, mapping);
        }
        const previous = mapping.get(position);
        if (previous !== undefined) { inherited = { oid: parent, position: previous }; break; }
      }
      if (inherited) { oid = inherited.oid; position = inherited.position; continue; }
      origins.push({ line: line + 1, text: lines[line], oid, author: node.commit.author.name,
        timestamp: node.commit.author.timestamp * 1000, message: node.commit.message.trim() });
      break;
    }
  }
  return origins;
}
