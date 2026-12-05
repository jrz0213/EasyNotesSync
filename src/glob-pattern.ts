import picomatch from 'picomatch';

/** Match a vault-relative path using a portable, case-insensitive Glob. */
export function compileGlob(pattern: string): RegExp {
  if (!pattern || pattern.length > 1024 || pattern.includes('\\') || pattern.includes('\0')) throw new Error('Glob 规则格式有误');
  let bracket = false; let braces = 0;
  for (const character of pattern) {
    if (character === '[' && !bracket) bracket = true;
    else if (character === ']' && bracket) bracket = false;
    else if (!bracket && character === '{') braces++;
    else if (!bracket && character === '}' && --braces < 0) throw new Error('Glob 规则格式有误');
  }
  if (bracket || braces || /\{[^{}]*\.\.[^{}]*\}/.test(pattern)) throw new Error('Glob 规则格式有误');
  return picomatch.makeRe(pattern, { dot: true, nocase: true, windows: false, noext: true });
}
