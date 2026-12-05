type MissingReference = { exact: string; suffix?: string };

/** Resolve enough of an absent attachment link to prioritize matching queued paths. */
export function unresolvedAttachment(note: string, link: string): MissingReference | null {
  let path = link.split('#', 1)[0];
  if (!path || /^[a-z][a-z\d+.-]*:/i.test(path) || path.startsWith('//') || path.includes('\\')) return null;
  try { path = decodeURIComponent(path); } catch { /* A literal percent sign is also valid in a file name. */ }
  if (!/\.[^./]+$/.test(path) || /\.md$/i.test(path)) return null;
  const relative = path.startsWith('./') || path.startsWith('../');
  const parts = path.startsWith('/') ? [] : note.split('/').slice(0, -1);
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { if (!parts.length) return null; parts.pop(); }
    else parts.push(part);
  }
  const exact = parts.join('/');
  return exact ? { exact, ...(!relative && !path.startsWith('/') ? { suffix: path } : {}) } : null;
}

/** A note must remain active for ten seconds before changing queued work. */
export class NotePriority {
  private timer?: ReturnType<typeof setTimeout> | number;
  private candidate: string | null = null;
  private ranks = new Map<string, number>();
  private missing: MissingReference[] = [];
  private revision = 0;
  constructor(private references: (path: string) => (string | MissingReference)[],
    private schedule: (callback: () => void) => ReturnType<typeof setTimeout> | number = callback => setTimeout(callback, 10000),
    private cancel: (timer: ReturnType<typeof setTimeout> | number) => void = timer => clearTimeout(timer)) {}
  focus(path: string | null) {
    if (path === this.candidate) return;
    this.candidate = path;
    if (this.timer !== undefined) this.cancel(this.timer);
    this.timer = undefined;
    if (path === null) return;
    this.timer = this.schedule(() => {
      this.timer = undefined;
      this.update(path);
    });
  }
  private update(path: string) {
    const refs = this.references(path);
    this.ranks = new Map(refs.filter((value): value is string => typeof value === 'string').map(value => [value, 1]));
    this.missing = refs.filter((value): value is MissingReference => typeof value !== 'string');
    this.ranks.set(path, 0);
    this.revision++;
  }
  refresh(path: string) {
    if (this.candidate === path && this.timer === undefined && this.ranks.get(path) === 0) this.update(path);
  }
  rank(path: string) { return this.ranks.get(path) ?? (this.missing.some(ref => path === ref.exact || Boolean(ref.suffix && (path === ref.suffix || path.endsWith('/' + ref.suffix)))) ? 1 : 2); }
  *ordered<T>(items: Iterable<T>, path: (item: T) => string, group: (item: T) => number = () => 0): Generator<T> {
    const remaining = [...items].map((item, index) => ({ item, index }));
    let sortedRevision = -1;
    while (remaining.length) {
      if (sortedRevision !== this.revision) {
        remaining.sort((a, b) => group(b.item) - group(a.item) || this.rank(path(b.item)) - this.rank(path(a.item)) || b.index - a.index);
        sortedRevision = this.revision;
      }
      yield remaining.pop()!.item;
    }
  }
  stop() { if (this.timer !== undefined) this.cancel(this.timer); this.timer = undefined; this.candidate = null; }
}
