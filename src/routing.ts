import { compileGlob } from './glob-pattern';
export type Channel = 'git' | 'lfs' | 'cloud' | 'manual' | 'ignore';
export interface StorageRule {
  id: string; name: string; pattern: string; sizeCondition?: string; minimumMB?: number; maximumMB?: number;
  channel: Channel; enabled: boolean;
}
export const channelNames: Record<Channel, string> = { git: 'Git', lfs: 'LFS', cloud: '网盘', manual: '手动', ignore: '忽略' };
export function ruleSizeCondition(rule: StorageRule) {
  const condition = rule.sizeCondition ?? [rule.minimumMB === undefined ? '' : `>=${rule.minimumMB}`, rule.maximumMB === undefined ? '' : `<=${rule.maximumMB}`].filter(Boolean).join(',');
  const bounds = /^[[(]/.test(condition.trim()) ? intervalBounds(condition) : legacyBounds(condition);
  if (!bounds.hasMinimum && bounds.maximum === Infinity) return '';
  const lower = bounds.hasMinimum ? String(bounds.minimum / 1048576) : '';
  const upper = bounds.maximum === Infinity ? '' : String(bounds.maximum / 1048576);
  return `${bounds.hasMinimum && bounds.includeMinimum ? '[' : '('}${lower},${upper}${bounds.maximum !== Infinity && bounds.includeMaximum ? ']' : ')'}`;
}
function intervalBounds(condition: string) {
  if (!condition.trim()) return { minimum: 0, maximum: Infinity, includeMinimum: true, includeMaximum: false, hasMinimum: false };
  const match = /^([[(])\s*((?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)?\s*[,，]\s*((?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)?\s*([\])])$/i.exec(condition.trim());
  if (!match) throw new Error('大小区间格式有误，例如 (20,80) 或 [100,)');
  if (!match[2] && match[1] !== '(' || !match[3] && match[4] !== ')') throw new Error('大小无上限或下限时，请使用圆括号');
  const minimum = match[2] ? Number(match[2]) * 1048576 : 0;
  const maximum = match[3] ? Number(match[3]) * 1048576 : Infinity;
  if (!Number.isFinite(minimum) || minimum > Number.MAX_SAFE_INTEGER || match[3] && (!Number.isFinite(maximum) || maximum > Number.MAX_SAFE_INTEGER)) throw new Error('文件大小超出范围');
  const includeMinimum = !match[2] || match[1] === '['; const includeMaximum = match[4] === ']';
  if (minimum > maximum || minimum === maximum && !(includeMinimum && includeMaximum)) throw new Error('大小区间为空');
  return { minimum, maximum, includeMinimum, includeMaximum, hasMinimum: Boolean(match[2]) };
}
// Previous releases stored comparisons and separate inclusive bounds.
function legacyBounds(condition: string) {
  let minimum = 0; let maximum = Infinity; let includeMinimum = true; let includeMaximum = true;
  let hasMinimum = false;
  if (condition.trim()) for (const part of condition.split(/[,，]/)) {
    const match = /^(<=|>=|<|>|=)\s*((?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)\s*(?:MB)?$/i.exec(part.trim());
    if (!match) throw new Error('大小区间格式有误，例如 (20,80) 或 [100,)');
    const value = Number(match[2]) * 1048576;
    if (!Number.isFinite(value) || value > Number.MAX_SAFE_INTEGER) throw new Error('文件大小超出范围');
    const operator = match[1];
    if (operator.startsWith('>') || operator === '=') {
      hasMinimum = true;
      const inclusive = operator !== '>';
      if (value > minimum) { minimum = value; includeMinimum = inclusive; }
      else if (value === minimum) includeMinimum = includeMinimum && inclusive;
    }
    if (operator.startsWith('<') || operator === '=') {
      const inclusive = operator !== '<';
      if (value < maximum) { maximum = value; includeMaximum = inclusive; }
      else if (value === maximum) includeMaximum = includeMaximum && inclusive;
    }
  }
  if (minimum > maximum || minimum === maximum && !(includeMinimum && includeMaximum)) throw new Error('大小条件没有交集');
  return { minimum, maximum, includeMinimum, includeMaximum, hasMinimum };
}
export function validateRule(rule: StorageRule) {
  if (!rule || typeof rule.id !== 'string' || !rule.id || typeof rule.name !== 'string' || typeof rule.pattern !== 'string' || typeof rule.enabled !== 'boolean') throw new Error('规则格式有误');
  if (!rule.name.trim()) throw new Error('请填写规则名称');
  if (typeof rule.channel !== 'string' || !Object.hasOwn(channelNames, rule.channel)) throw new Error('请选择上传渠道');
  if (rule.sizeCondition !== undefined && typeof rule.sizeCondition !== 'string') throw new Error('大小格式有误');
  const expressions = rule.pattern.split(/\r\n?|\n/).map((line, index) => {
    if (!line.trim()) return null;
    try { return compileGlob(line.trim()); } catch { throw new Error(`第 ${index + 1} 行 Glob 语法有误`); }
  }).filter((expression): expression is RegExp => expression !== null);
  for (const size of [rule.minimumMB, rule.maximumMB]) {
    if (size !== undefined && (!Number.isFinite(size) || size < 0)) throw new Error('文件大小应为非负数字');
  }
  if (rule.minimumMB !== undefined && rule.maximumMB !== undefined && rule.minimumMB > rule.maximumMB) throw new Error('最小值不能大于最大值');
  return { expressions, bounds: intervalBounds(ruleSizeCondition(rule)) };
}
export function migrateRule(rule: StorageRule): StorageRule {
  validateRule(rule);
  const migrated = { ...rule, sizeCondition: ruleSizeCondition(rule) };
  delete migrated.minimumMB; delete migrated.maximumMB;
  return migrated;
}
export function compileRules(rules: StorageRule[]) {
  return rules.filter(rule => rule.enabled).map(rule => ({ rule, ...validateRule(rule) }));
}

/** A catch-all is safe only if every potential Git destination can be opened by suffix. */
export function allowedGitSuffixes(rules: ReturnType<typeof compileRules>) {
  const git = rules.filter(({ rule }) => rule.channel === 'git' || rule.channel === 'lfs');
  if (!rules.length) return undefined;
  const suffixes = new Set<string>();
  for (const { rule } of git) {
    const patterns = rule.pattern.trim().split(/\s*\r?\n\s*/);
    for (const pattern of patterns) {
      const match = /^(?:\*\*\/)?\*\.([a-z0-9]+|\{[a-z0-9]+(?:,[a-z0-9]+)*\})$/i.exec(pattern);
      if (!match) {
        const names = /^(?:\*\*\/)?(?:([a-z0-9_-]+(?:\.[a-z0-9_-]+)*)|\{([a-z0-9_.-]+(?:,[a-z0-9_.-]+)+)\})$/i.exec(pattern);
        if (!names) return undefined;
        for (const name of (names[1] ?? names[2]).toLowerCase().split(',')) suffixes.add('=' + name);
        continue;
      }
      for (const suffix of match[1].toLowerCase().replace(/[{}]/g, '').split(',')) suffixes.add(suffix);
    }
  }
  return suffixes;
}

/** Only emit a suffix if no enabled Git rule can select that suffix at any size. */
export function nonGitSuffixes(rules: ReturnType<typeof compileRules>): Set<string> {
  const candidates = new Set<string>();
  const git = new Set<string>();
  for (const { rule } of rules) {
    const usesGit = rule.channel === 'git' || rule.channel === 'lfs';
    const patterns = rule.pattern.split(/\r\n?|\n/).map(value => value.trim()).filter(Boolean);
    if (!patterns.length && usesGit) return new Set();
    for (const pattern of patterns) {
      const name = pattern.replace(/^\*\*\//, '');
      const suffix = /^\*\.([a-z0-9]+|\{[a-z0-9]+(?:,[a-z0-9]+)*\})$/i.exec(name);
      if (suffix) {
        for (const item of suffix[1].replace(/[{}]/g, '').toLowerCase().split(',')) (usesGit ? git : candidates).add(item);
      } else if (usesGit) {
        if (!/^(?:[a-z0-9_.-]+|\{[a-z0-9_.-]+(?:,[a-z0-9_.-]+)*\})$/i.test(name)) return new Set();
        for (const literal of name.replace(/[{}]/g, '').toLowerCase().split(',')) git.add(literal.split('.').at(-1)!);
      }
    }
  }
  return new Set([...candidates].filter(suffix => !git.has(suffix)));
}
export function mayIgnoreGit(rules: ReturnType<typeof compileRules>) {
  if (!rules.length) return false;
  return rules.some(({ rule }) => rule.channel === 'cloud' || rule.channel === 'ignore' || rule.channel === 'manual')
    || !rules.some(({ expressions, bounds }) => !expressions.length && !bounds.hasMinimum && bounds.maximum === Infinity);
}
export function routeFile(path: string, size: number, rules: ReturnType<typeof compileRules>) {
  return rules.find(({ rule, expressions, bounds }) => !(rule.id === 'obsidian-config' && /^\.obsidian\/plugins\/(?:easynotessync|easy-github)(?:\/|$)/i.test(path))
    && (!expressions.length || expressions.some(expression => expression.test(path)))
    && (bounds.includeMinimum ? size >= bounds.minimum : size > bounds.minimum)
    && (bounds.includeMaximum ? size <= bounds.maximum : size < bounds.maximum))?.rule;
}
/** Keep an existing Git/cloud owner near a size boundary, never overriding manual or ignore rules. */
export function routeWithMargin(path: string, size: number, rules: ReturnType<typeof compileRules>, owner: 'git' | 'cloud' | undefined, marginMB: number) {
  const selected = routeFile(path, size, rules);
  if (!owner || !selected || !['git', 'cloud'].includes(selected.channel) || selected.channel === owner || !Number.isFinite(marginMB) || marginMB <= 0) return selected;
  const shifted = owner === 'git' ? Math.max(0, size - marginMB * 1048576) : size + marginMB * 1048576 + 1;
  const previous = routeFile(path, shifted, rules);
  return previous?.channel === owner ? previous : selected;
}
export function previousPresetRules(): StorageRule[] { return makePresetRules(100, 200); }
export function formerPresetRules(): StorageRule[] {
  return [{ id: 'hidden-folders', name: '隐藏文件夹', pattern: '**/.*/**', channel: 'ignore', enabled: true }, ...makePresetRules(50, 100)];
}
export function priorTypePreset(): StorageRule[] {
  const legacy = legacyPresetRules();
  const category = (id: string) => ({ ...legacy.find(rule => rule.id === id)! });
  return [
    { id: 'hidden-folders', name: '隐藏文件夹', pattern: '**/.*/**', channel: 'ignore', enabled: true },
    category('obsidian-config'),
    { id: 'large', name: '超过 1 GiB', pattern: '', sizeCondition: '(1024,)', channel: 'ignore', enabled: true },
    ...['text', 'code', 'images'].map(id => ({ ...category(id), sizeCondition: '(,50]' })),
    ...['documents', 'media', 'data'].map(id => ({ ...category(id), sizeCondition: '(,100]' })),
    { id: 'git-large', name: '大笔记、代码和图片', pattern: ['text', 'code', 'images'].map(id => category(id).pattern).join('\n'), sizeCondition: '(50,1024]', channel: 'manual', enabled: true },
    { id: 'other-cloud', name: '其他文件', pattern: '', sizeCondition: '(,100]', channel: 'cloud', enabled: true },
    { id: 'manual-large', name: '大文件手动传输', pattern: '', sizeCondition: '(,1024]', channel: 'manual', enabled: true },
  ];
}
export function formerSplitTypePreset(): StorageRule[] {
  return priorTypePreset().filter(rule => rule.id !== 'other-cloud').map(rule => {
    if (['documents', 'media', 'data'].includes(rule.id)) return { ...rule, sizeCondition: '(,200]' };
    if (rule.id === 'git-large') return { ...rule, sizeCondition: '(50,200]', channel: 'cloud', name: '大笔记、代码和图片' };
    if (rule.id === 'manual-large') return { ...rule, name: '其他文件手动传输' };
    return rule;
  });
}

export function presetRules(_threshold = 100): StorageRule[] {
  const split = formerSplitTypePreset();
  const rule = (id: string) => split.find(item => item.id === id)!;
  const patterns = (...ids: string[]) => ids.map(id => rule(id).pattern).join('\n');
  return [
    rule('hidden-folders'), rule('obsidian-config'), { ...rule('large'), name: '超过 200 MiB', sizeCondition: '(200,)' },
    { ...rule('text'), name: '笔记、代码和图片', pattern: patterns('text', 'code', 'images') },
    rule('git-large'),
    { ...rule('media'), name: '文档、电子书、音视频和数据', pattern: patterns('documents', 'media', 'data') },
    { ...rule('manual-large'), name: '其余文件手动传输', sizeCondition: '(,200]' },
  ];
}

/** Rule order matters up to the last enabled Git destination. Non-Git destinations are equivalent here. */
export function gitRoutingSignature(rules: StorageRule[]) {
  const enabled = rules.filter(rule => rule.enabled);
  const last = enabled.map(rule => rule.channel === 'git' || rule.channel === 'lfs').lastIndexOf(true);
  return JSON.stringify([enabled.length === 0, enabled.slice(0, last + 1).map(rule =>
    [rule.pattern.trim(), ruleSizeCondition(rule), rule.channel === 'git' || rule.channel === 'lfs'])]);
}
function makePresetRules(relatedLimit: number, mediaLimit: number): StorageRule[] {
  const legacy = legacyPresetRules();
  const category = (id: string) => ({ ...legacy.find(rule => rule.id === id)! });
  const related = ['text', 'code', 'images', 'documents'].map(id => category(id));
  const media = category('media');
  return [
    category('obsidian-config'),
    { id: 'related-large', name: '大笔记、代码、文档和图片', pattern: related.map(rule => rule.pattern).join('\n'), sizeCondition: `(${relatedLimit},)`, channel: 'manual', enabled: true },
    { id: 'media-large', name: '大音视频', pattern: media.pattern, sizeCondition: `(${mediaLimit},)`, channel: 'manual', enabled: true },
    { id: 'large', name: '其他超过 200 MiB', pattern: '', sizeCondition: '(200,)', channel: 'ignore', enabled: true },
    ...related.map(rule => ({ ...rule, channel: 'git' as const, sizeCondition: `(,${relatedLimit}]` })),
    { ...media, channel: 'cloud', sizeCondition: `(,${mediaLimit}]` },
    ...legacy.filter(rule => ['data', 'other'].includes(rule.id)).map(rule => ({ ...rule, enabled: false })),
    { id: 'small', name: '其他不超过 50 MiB', pattern: '', sizeCondition: '(,50]', channel: 'git', enabled: true },
    { id: 'cloud', name: '其他 50–200 MiB', pattern: '', sizeCondition: '(50,200]', channel: 'cloud', enabled: true },
  ];
}
export function sizePresetRules(): StorageRule[] {
  return [
    { id: 'obsidian-config', name: 'Obsidian（除去本插件）', pattern: '.obsidian/**', channel: 'ignore', enabled: true },
    { id: 'large', name: '超过 200 MiB', pattern: '', sizeCondition: '(200,)', channel: 'ignore', enabled: true },
    ...legacyPresetRules().filter(rule => !['obsidian-config', 'large', 'small'].includes(rule.id)).map(rule => ({ ...rule, enabled: false })),
    { id: 'cloud', name: '50–200 MiB', pattern: '', sizeCondition: '(50,200]', channel: 'cloud', enabled: true },
    { id: 'small', name: '不超过 50 MiB', pattern: '', sizeCondition: '(,50]', channel: 'git', enabled: true },
  ];
}
export function legacyPresetRules(threshold = 100): StorageRule[] {
  const create = (id: string, name: string, pattern: string, channel: Channel): StorageRule => ({ id, name, pattern, channel, enabled: true });
  return [
    create('obsidian-config', 'Obsidian（除去本插件）', '.obsidian/**', 'ignore'),
    { ...create('large', '大文件', '', 'ignore'), sizeCondition: `(${threshold},)` },
    create('text', '笔记', '**/*.{md,markdown,mdx,txt,rst,adoc,tex,bib}', 'git'),
    create('code', '代码', '**/*.{json,jsonc,jsonl,yaml,yml,toml,ini,conf,xml,xsd,html,htm,css,scss,sass,less,js,jsx,mjs,cjs,ts,tsx,py,pyi,c,h,cc,cpp,cxx,hpp,hxx,java,kt,kts,go,rs,rb,php,swift,sh,bash,zsh,fish,ps1,psm1,bat,cmd,sql,lua,r,ipynb,vue,svelte,dart,cs,fs,ex,exs,erl,hrl,hs,scala,sc,gradle,cmake,pl,pm,vbs,vb,f90,f95,jl,m,mm,proto,graphql,gql,tf,nix,dockerfile,properties,diff,patch}\n**/{makefile,cmakelists.txt,dockerfile,containerfile,justfile}', 'git'),
    create('images', '图片', '**/*.{png,jpg,jpeg,gif,webp,svg,bmp,avif,tif,tiff,ico,heic,heif,apng}', 'git'),
    create('media', '音视频', '**/*.{mp3,mp4,mpeg,mpg,mpe,wav,wave,m4a,m4v,mov,ogg,oga,ogv,opus,flac,aac,aif,aiff,wma,alac,webm,mkv,avi,wmv,flv,m2ts,mts,3gp,3g2}', 'cloud'),
    create('documents', '文档', '**/*.{pdf,doc,docx,docm,dot,dotx,dotm,xls,xlsx,xlsm,xlsb,xlt,xltx,xltm,ppt,pptx,pptm,pot,potx,potm,pps,ppsx,ppsm,odt,ods,odp,odg,rtf,wps,et,dps,epub,mobi,azw3,pages,numbers}', 'cloud'),
    create('data', '数据', '**/*.{csv,tsv,parquet,arrow,feather,h5,hdf5,npy,npz,sqlite,sqlite3,db}', 'cloud'),
    { ...create('small', '小文件', '', 'git'), sizeCondition: '(,10)' },
    create('other', '其他文件', '', 'manual'),
  ];
}
