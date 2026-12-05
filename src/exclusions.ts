export const defaultRegexExclusions = [
  '(^|/)(\\.DS_Store|Thumbs\\.db|desktop\\.ini)$',
  '\\.(tmp|temp|bak|swp|swo)$',
  '(^|/)~\\$[^/]+$',
  '~$',
].join('\n');

export function exclusionRegexes(source: string) {
  return source.split(/\r?\n/).flatMap((line, index) => {
    const pattern = line.trim();
    if (!pattern || pattern.startsWith('#')) return [];
    const literal = /^\/(.*)\/([a-z]*)$/.exec(pattern);
    try {
      const expression = new RegExp(literal ? literal[1] : pattern, literal ? literal[2] : 'i');
      return [{ source: pattern, matches: (path: string) => { expression.lastIndex = 0; return expression.test(path); } }];
    } catch { throw new Error(`第 ${index + 1} 行正则无效`); }
  });
}
