import ignore from 'ignore';

export const ROUTING_IGNORE_START = '# BEGIN easy-github routing';
export const ROUTING_IGNORE_END = '# END easy-github routing';
const CLOUD_START = '# BEGIN easy-github cloud paths';
const CLOUD_END = '# END easy-github cloud paths';
const KEEP_START = '# BEGIN easy-github local copies';
const KEEP_END = '# END easy-github local copies';
const SUFFIX_START = '# BEGIN easynotessync suffix rules';
const SUFFIX_END = '# END easynotessync suffix rules';
const DEFAULTS_START = '# EasyNotesSync defaults';
const ALLOW_START = '# BEGIN EasyNotesSync Git allowlist';
const ALLOW_END = '# END EasyNotesSync Git allowlist';
type Destination = 'cloud' | 'ignore';

// A trailing escaped space belongs to the pattern. Never trim existing rules.
export function appendIgnoreRules(original: string, rules: string[]) {
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  const separator = original && !original.endsWith('\n') ? newline : '';
  return original + separator + rules.join(newline) + newline;
}

export function sharedIgnoreDefaults(original: string) {
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  if (original.split(/\r?\n/).includes(DEFAULTS_START)) return original;
  const lines = [DEFAULTS_START, '.DS_Store', 'Thumbs.db', 'Desktop.ini', '/.easy-github/',
    '/.obsidian/plugins/easynotessync/', '/.obsidian/plugins/easy-github/', ''];
  return lines.join(newline) + (original ? newline + original : '');
}

function section(lines: string[], start: string, end: string, prefix: string) {
  const first = lines.indexOf(start), last = lines.indexOf(end);
  if ((first < 0) !== (last < 0) || first >= 0 && (first >= last || first !== lines.lastIndexOf(start) || last !== lines.lastIndexOf(end)))
    throw new Error('Git 忽略文件中的插件规则区域不完整，请先检查');
  const starts = first < 0 ? [] : [first], ends = last < 0 ? [] : [last];
  const values = first < 0 ? [] : lines.slice(first + 1, last).filter(Boolean);
  if (values.some(line => !line.startsWith(prefix)) || new Set(values).size !== values.length) throw new Error('Git 忽略文件中的插件规则区域有无法识别的内容');
  return { start, end, starts, ends, values };
}

function generatedBlocks(lines: string[]) {
  const blocks = [
    section(lines, ALLOW_START, ALLOW_END, ''),
    section(lines, ROUTING_IGNORE_START, ROUTING_IGNORE_END, '/'),
    section(lines, CLOUD_START, CLOUD_END, '# /'),
  ].filter(block => block.starts.length).sort((a, b) => a.starts[0] - b.starts[0]);
  for (let i = 1; i < blocks.length; i++) {
    if (blocks[i].starts[0] <= blocks[i - 1].ends[0]) throw new Error('插件规则区域互相重叠');
  }
  return blocks;
}

export function onlyGeneratedIgnoreChanges(contents: string[]) {
  try {
    const [base, local, remote] = contents.map(text => {
      const lines = text.split(/\r?\n/);
      for (const { starts: [start], ends: [end] } of generatedBlocks(lines).reverse()) {
        lines.splice(start, end - start + 1);
      }
      return lines.join('\n');
    });
    return base === local && base === remote;
  } catch { return false; }
}

/** For large files, select whole independent sections without a line-by-line diff. */
export function mergeLargeGeneratedIgnore(contents: string[]) {
  if (contents.some(text => text.length > 16 * 1048576 || /[\u0000\uFFFD]/.test(text))) return;
  try {
    const [base, local, remote] = contents.map(text => {
      const newline = text.includes('\r\n') ? '\r\n' : '\n';
      const lines = text.split(newline);
      if (lines.some(line => /[\r\n]/.test(line))) throw new Error('换行格式不一致');
      let from = 0;
      const blocks = generatedBlocks(lines).map(block => {
        const start = block.starts[0], end = block.ends[0];
        const before = lines.slice(from, start + 1).join(newline);
        const content = end > start + 1 ? lines.slice(start + 1, end).join(newline) + newline : '';
        from = end;
        return { id: block.start, before, content, values: block.values };
      });
      return { newline, blocks, tail: lines.slice(from).join(newline) };
    });
    if (!base.blocks.length || [local, remote].some(side =>
      side.newline !== base.newline || side.tail !== base.tail || side.blocks.length !== base.blocks.length)) return;
    const chosen = [];
    for (let i = 0; i < base.blocks.length; i++) {
      const before = base.blocks[i], ours = local.blocks[i], theirs = remote.blocks[i];
      if (ours.id !== before.id || theirs.id !== before.id || ours.before !== before.before || theirs.before !== before.before) return;
      if (ours.content === before.content) chosen.push(theirs);
      else if (theirs.content === before.content || ours.content === theirs.content) chosen.push(ours);
      else return;
    }
    const routed = new Set(chosen.find(block => block.id === ROUTING_IGNORE_START)?.values);
    if (chosen.find(block => block.id === CLOUD_START)?.values.some(path => !routed.has(path.slice(2)))) return;
    return chosen.map(block => block.before + base.newline + block.content).join('') + base.tail;
  } catch { return undefined; }
}

export function routingIgnored(original: string) {
  const lines = original.split(/\r?\n/);
  const main = section(lines, ROUTING_IGNORE_START, ROUTING_IGNORE_END, '/');
  const cloud = section(lines, CLOUD_START, CLOUD_END, '# /');
  return destinations(main.values, cloud.values);
}

function destinations(paths: string[], cloudPaths: string[]) {
  const cloudRules = new Set(cloudPaths.map(value => value.slice(2)));
  const entries = new Map<string, Destination>();
  for (const path of paths) entries.set(path, cloudRules.has(path) ? 'cloud' : 'ignore');
  return entries;
}

export function locallyPreserved(original: string) {
  const keep = section(original.split(/\r?\n/), KEEP_START, KEEP_END, '# /');
  return new Set(keep.values.map(value => value.slice(2)));
}

export function updateLocallyPreserved(original: string, add: string[], remove: (rule: string) => boolean = () => false) {
  let lines = original.split(/\r?\n/);
  const keep = section(lines, KEEP_START, KEEP_END, '# /');
  const values = new Set(keep.values.map(value => value.slice(2)).filter(rule => !remove(rule)));
  for (const rule of add) {
    if (!rule.startsWith('/') || /[\r\n]/.test(rule)) throw new Error('Git 忽略路径无效');
    values.add(rule);
  }
  const sorted = [...values].sort().map(rule => `# ${rule}`);
  if (keep.values.join('\n') === sorted.join('\n')) return original;
  const block = sorted.length ? [KEEP_START, ...sorted, KEEP_END] : [];
  if (keep.starts.length) lines = lines.slice(0, keep.starts[0]).concat(block, lines.slice(keep.ends[0] + 1));
  else if (block.length) { if (lines.at(-1) === '') lines.pop(); lines = lines.concat(block); }
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  const result = lines.join(newline);
  return result && !result.endsWith('\n') ? result + newline : result;
}

/** Preserve manually written Git rules while updating only this plugin's exact-path rules. */
export function routingSuffixPattern(suffix: string) {
  return '/**/*.' + suffix.replace(/[a-z]/g, letter => `[${letter}${letter.toUpperCase()}]`);
}

export function hasRoutingSuffixes(original: string) {
  return original.split(/\r?\n/).some(line => line === SUFFIX_START || line === ALLOW_START);
}

export function updateGitAllowlist(original: string, suffixes: ReadonlySet<string> | undefined, configFolder: string, hideFolders = false) {
  const lines = original.split(/\r?\n/);
  const block = section(lines, ALLOW_START, ALLOW_END, '');
  const next = suffixes ? ['*', '!*/', '!.gitignore', '!.gitattributes',
    ...[...suffixes].sort().map(suffix => suffix.startsWith('=')
      ? '!/**/' + suffix.slice(1).replace(/[a-z]/g, c => `[${c}${c.toUpperCase()}]`) : '!' + routingSuffixPattern(suffix)),
    '.easy-github/', '.obsidian/', '.trash/', configFolder, ...(hideFolders ? ['.*/'] : [])] : [];
  if (block.values.join('\n') === next.join('\n')) return original;
  if (block.starts.length) lines.splice(block.starts[0], block.ends[0] - block.starts[0] + 1);
  if (next.length) lines.unshift(ALLOW_START, ...next, ALLOW_END);
  return lines.join(original.includes('\r\n') ? '\r\n' : '\n');
}

// info/exclude is relative to the repository root. Isolate each vault's generated block.
export function localRoutingBlock(original: string, prefix: string) {
  const key = encodeURIComponent(prefix || '.');
  const start = '# BEGIN EasyNotesSync local routing ' + key;
  const end = '# END EasyNotesSync local routing ' + key;
  const lines = original.split(/\r?\n/);
  const from = lines.indexOf(start), to = lines.indexOf(end);
  if ((from < 0) !== (to < 0) || to < from || lines.lastIndexOf(start) !== from || lines.lastIndexOf(end) !== to)
    throw new Error('本机 Git 忽略规则区块不完整');
  const root = prefix ? '/' + prefix.replace(/[!*?\[\]# ]/g, c => '\\' + c) : '';
  const specials = ['*', '!*/', '!.gitignore', '!.gitattributes', '.easy-github/', '.obsidian/', '.trash/', '.*/'];
  const qualify = (line: string) => {
    if (!root || !line || line.startsWith('#')) return line;
    const neg = line.startsWith('!') ? '!' : '';
    const pattern = line.slice(neg.length);
    return neg + root + (pattern.startsWith('/') ? pattern : '/**/' + pattern);
  };
  const decode = (line: string) => {
    if (!root || !line || line.startsWith('#')) return line;
    const known = specials.find(pattern => qualify(pattern) === line);
    if (known) return known;
    const neg = line.startsWith('!') ? '!' : '';
    if (!line.slice(neg.length).startsWith(root + '/')) throw new Error('本机规则超出笔记库范围');
    return neg + line.slice(neg.length + root.length);
  };
  const text = from < 0 ? '' : lines.slice(from + 1, to).map(decode).join('\n') + '\n';
  return { text, replace(next: string) {
    if (next === text) return original;
    const kept = [...lines];
    if (from >= 0) kept.splice(from, to - from + 1);
    const block = next.trimEnd() ? [start, ...next.trimEnd().split(/\r?\n/).map(qualify), end] : [];
    return [...block, ...kept].join(original.includes('\r\n') ? '\r\n' : '\n');
  } };
}

export function routingIgnore(original: string, decisions: ReadonlyMap<string, boolean | Destination>, suffixes?: ReadonlySet<string>) {
  let lines = original.split(/\r?\n/);
  const main = section(lines, ROUTING_IGNORE_START, ROUTING_IGNORE_END, '/');
  const cloud = section(lines, CLOUD_START, CLOUD_END, '# /');
  if (main.starts.length && cloud.starts.length && main.starts[0] < cloud.ends[0] && cloud.starts[0] < main.ends[0]) throw new Error('Git 忽略文件中的插件规则区域互相重叠');
  const entries = destinations(main.values, cloud.values);
  for (const [rule, ignored] of decisions) {
    if (!rule.startsWith('/') || /[\r\n]/.test(rule)) throw new Error('Git 忽略路径无效');
    if (ignored) entries.set(rule, ignored === 'cloud' ? 'cloud' : 'ignore'); else entries.delete(rule);
  }
  const sorted = [...entries.keys()].sort();
  const nextCloud = sorted.filter(rule => entries.get(rule) === 'cloud').map(rule => `# ${rule}`);
  const suffixBlock = suffixes && section(lines, SUFFIX_START, SUFFIX_END, '');
  if (suffixBlock?.starts.length) {
    const [start] = suffixBlock.starts;
    const [end] = suffixBlock.ends;
    if ([main, cloud].some(item => item.starts.length && start < item.ends[0] && item.starts[0] < end)) {
      throw new Error('Git 忽略文件中的插件规则区域互相重叠');
    }
    if (suffixBlock.values.length % 2 || suffixBlock.values.some((line, index) => index % 2
      ? line !== '!' + suffixBlock.values[index - 1] + '/'
      : !/^\/\*\*\/\*\.(?:\[[a-z][A-Z]\]|[0-9])+$/u.test(line))) {
      throw new Error('Git 忽略文件中的插件规则区域有无法识别的内容');
    }
  }
  const nextSuffix = suffixes && [...suffixes].sort().flatMap(suffix => {
    const pattern = routingSuffixPattern(suffix);
    return [pattern, '!' + pattern + '/'];
  });
  if (main.values.join('\n') === sorted.join('\n') && cloud.values.join('\n') === nextCloud.join('\n')
    && (!suffixBlock || suffixBlock.values.join('\n') === nextSuffix?.join('\n'))) return original;
  const sections = [{ ...main, next: sorted }, { ...cloud, next: nextCloud }];
  if (suffixBlock && nextSuffix && suffixBlock.starts.length) sections.push({ ...suffixBlock, next: nextSuffix });
  for (const item of sections.filter(item => item.starts.length).sort((a, b) => b.starts[0] - a.starts[0])) {
    const block = item.next.length ? [item.start, ...item.next, item.end] : [];
    lines = lines.slice(0, item.starts[0]).concat(block, lines.slice(item.ends[0] + 1));
  }
  for (const item of sections.filter(item => !item.starts.length && item.next.length)) {
    if (lines.at(-1) === '') lines.pop();
    lines = lines.concat(item.start, item.next, item.end);
  }
  if (suffixBlock && !suffixBlock.starts.length && nextSuffix?.length) lines = [SUFFIX_START, ...nextSuffix, SUFFIX_END].concat(lines);
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  const result = lines.join(newline);
  return result && !result.endsWith('\n') ? result + newline : result;
}
function rootIgnoreMatchers(exclude: string, text: string, ignoreCase: boolean) {
  // Small rule files are cheaper to compile once than to partition.
  if (text.length < 256 * 1024) {
    const rules = ignore({ ignorecase: ignoreCase }).add(exclude).add(text);
    return (_path: string) => rules;
  }
  type Rule = { line: string; index: number };
  const common: Rule[] = [];
  const groups = new Map<string, Rule[]>();
  const literals = new Map<string, Rule[]>();
  const prefix = /^!?\/([a-zA-Z0-9_. \-\u4e00-\u9fff]+)\/(?:([a-zA-Z0-9_. \-\u4e00-\u9fff]+)\/)?/;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line || line.startsWith('#')) continue;
    if (/^\/[^\\!*?\[\]\r\n]+(?<!\s)$/.test(line)) {
      const path = line.slice(1).replace(/\/$/, '');
      const key = ignoreCase ? path.toLowerCase() : path;
      const rules = literals.get(key) ?? [];
      rules.push({ line, index }); literals.set(key, rules); continue;
    }
    const match = prefix.exec(line);
    if (!match) { common.push({ line, index }); continue; }
    const key = (match[2] ? match[1] + '/' + match[2] : match[1]).toLowerCase();
    const group = groups.get(key) ?? [];
    group.push({ line, index });
    groups.set(key, group);
  }
  const compiled = new Map<string, ReturnType<typeof ignore>>();
  return (path: string) => {
    const [first, second] = path.toLowerCase().split('/', 2);
    const folder = groups.get(first);
    const nestedKey = second ? first + '/' + second : '';
    const nested = nestedKey ? groups.get(nestedKey) : undefined;
    const components = (ignoreCase ? path.toLowerCase() : path).split('/').filter(Boolean);
    const direct: Rule[] = [];
    for (let index = 1; index <= components.length; index++) direct.push(...literals.get(components.slice(0, index).join('/')) ?? []);
    const key = (nested ? nestedKey : folder ? first : '') + '|' + direct.map(rule => rule.index).join(',');
    const existing = compiled.get(key);
    if (existing) return existing;
    const ordered = [...common, ...(folder ?? []), ...(nested ?? []), ...direct].sort((a, b) => a.index - b.index);
    const rules = ignore({ ignorecase: ignoreCase }).add(exclude).add(ordered.map(rule => rule.line));
    compiled.set(key, rules);
    return rules;
  };
}

// A single scan sees one set of rules. The next scan reads them afresh.
export function gitIgnoreScan(read: (path: string) => Promise<string>, gitdir: string, ignoreCase: boolean | (() => Promise<boolean>) = true,
  globalIgnore: () => Promise<string> = async () => '') {
  let caseSetting: Promise<boolean> | undefined;
  const getCase = () => caseSetting ??= typeof ignoreCase === 'function' ? ignoreCase() : Promise.resolve(ignoreCase);
  let root: Promise<ReturnType<typeof rootIgnoreMatchers>> | undefined;
  const rootMatcher = async (path: string) => {
    root ??= Promise.all([globalIgnore(), read(`${gitdir}/info/exclude`), read('.gitignore'), getCase()])
      .then(([global, exclude, text, insensitive]) => rootIgnoreMatchers(global + '\n' + exclude, text, insensitive));
    return (await root)(path);
  };
  const matchers = new Map<string, Promise<ReturnType<typeof ignore>>>();
  const matcher = (directory: string) => {
    const cached = matchers.get(directory);
    if (cached) return cached;
    const pending = Promise.all([read(directory + '.gitignore'), getCase()]).then(([text, insensitive]) => ignore({ ignorecase: insensitive }).add(text));
    matchers.set(directory, pending);
    return pending;
  };
  const matches = async (path: string) => {
    const parts = path.split('/').filter(Boolean);
    let ignored = false;
    let directory = '';
    for (let index = 0; index < parts.length; index++) {
      const rules = directory ? await matcher(directory) : await rootMatcher(path);
      const match = rules.test(path.slice(directory.length));
      ignored = match.ignored || (ignored && !match.unignored);
      directory += parts[index] + '/';
    }
    return ignored;
  };
  const directories = new Map<string, Promise<boolean>>();
  return async (path: string) => {
    const parts = path.split('/').filter(Boolean);
    if (!parts.length || path === '.') return false;
    if (parts.includes('.git')) return true;
    let directory = '';
    const depth = parts.length - (path.endsWith('/') ? 0 : 1);
    for (let index = 0; index < depth; index++) {
      directory += parts[index] + '/';
      let ignored = directories.get(directory);
      if (!ignored) {
        ignored = matches(directory);
        directories.set(directory, ignored);
      }
      if (await ignored) return true;
    }
    return path.endsWith('/') ? false : matches(path);
  };
}

