import type { HistoryPage } from './native-history';
import type { ReadCommitResult } from 'isomorphic-git';
import type { DecodedPackObject } from './pack-entry';

export function parsePackedCommit(oid: string, object: DecodedPackObject, decoder: TextDecoder): ReadCommitResult | undefined {
  if (object.type !== 'commit' || object.bytes.length > 256 * 1024) return undefined;
  const payload = decoder.decode(object.bytes), separator = payload.indexOf('\n\n');
  if (separator < 0) return undefined;
  const lines = payload.slice(0, separator).split('\n');
  const signatureIndex = lines.findIndex(line => line.startsWith('gpgsig '));
  let gpgsig: string | undefined;
  if (signatureIndex >= 0) {
    let end = signatureIndex + 1;
    while (end < lines.length && lines[end].startsWith(' ')) end++;
    const block = lines.splice(signatureIndex, end - signatureIndex);
    const signature = [block[0].slice(7), ...block.slice(1).map(line => line.slice(1))];
    const armor = /^-----BEGIN (PGP|SSH) SIGNATURE-----$/.exec(signature[0]);
    gpgsig = signature.join('\n');
    if (!signatureIndex || !armor || !gpgsig.trimEnd().endsWith(`\n-----END ${armor[1]} SIGNATURE-----`)) return undefined;
  }
  const tree = /^tree ([0-9a-f]{40})$/.exec(lines[0])?.[1];
  const parents = lines.filter(line => line.startsWith('parent ')).map(line => /^parent ([0-9a-f]{40})$/.exec(line)?.[1]);
  if (!tree || parents.some(parent => !parent) || parents.length > 64 || parents.includes(oid) || lines.some((line, index) => index > 0 && !/^(parent|author|committer) /.test(line))) return undefined;
  const parsePerson = (prefix: string) => {
    const matches = lines.filter(line => line.startsWith(prefix + ' '));
    if (matches.length !== 1) return undefined;
    const match = new RegExp(`^${prefix} (.*) <([^<>]*)> (\\d+) ([+-])(\\d{2})(\\d{2})$`).exec(matches[0]);
    if (!match || Number(match[5]) > 23 || Number(match[6]) > 59 || !Number.isSafeInteger(Number(match[3]))) return undefined;
    return { name: match[1], email: match[2], timestamp: Number(match[3]), timezoneOffset: (match[4] === '+' ? -1 : 1) * (Number(match[5]) * 60 + Number(match[6])) };
  };
  const author = parsePerson('author'), committer = parsePerson('committer');
  if (!author || !committer) return undefined;
  const entry = { oid, payload, commit: { tree, parent: parents as string[], author, committer, message: payload.slice(separator + 2), ...(gpgsig ? { gpgsig } : {}) } };
  return entry;
}

export function historyFromHead(head: string, limit: number, shallow: ReadonlySet<string>,
  reader: () => (oid: string) => Promise<ReadCommitResult>, excluded?: ReadonlySet<string>): Promise<HistoryPage> {
  async function page(count: number, frontier: ReadCommitResult[], seen: Set<string>): Promise<HistoryPage> {
    if (!Number.isSafeInteger(count) || count < 1 || count > 10000) throw new Error('历史加载数量无效');
    const read = reader();
    if (!seen.size) { frontier.push(await read(head)); seen.add(head); }
    const entries: ReadCommitResult[] = [];
    while (frontier.length && entries.length < count) {
      const entry = frontier.shift()!;
      entries.push(entry);
      if (shallow.has(entry.oid)) continue;
      for (const parent of entry.commit.parent) {
        if (seen.has(parent) || excluded?.has(parent)) continue;
        frontier.push(await read(parent));
        seen.add(parent);
      }
      frontier.sort((a, b) => b.commit.committer.timestamp - a.commit.committer.timestamp);
    }
    if (!frontier.length) return { entries, hasMore: false };
    // Copies keep the cursor retryable if a later page fails halfway through.
    return { entries, hasMore: true, nextPage: next => page(next, frontier.slice(), new Set(seen)) };
  }
  return page(limit, [], new Set());
}
