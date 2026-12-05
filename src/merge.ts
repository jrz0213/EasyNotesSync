import diff3 from 'diff3';

export const DEFAULT_DIFF_EXTENSIONS = 'md,markdown,mdx,txt,rst,adoc,tex,bib,json,jsonc,jsonl,yaml,yml,toml,ini,conf,xml,html,css,scss,js,jsx,mjs,cjs,ts,tsx,py,c,h,cc,cpp,hpp,java,kt,go,rs,rb,php,swift,sh,bash,ps1,bat,sql,lua,r,vue,svelte,svg';
export function allowsContentDiff(path: string, extensions = DEFAULT_DIFF_EXTENSIONS): boolean {
  const name = path.split('/').pop() ?? '';
  const dot = name.lastIndexOf('.');
  if (dot < 0 || dot === name.length - 1) return false;
  const extension = name.slice(dot + 1).toLowerCase();
  return extensions.split(/[,，\s]+/).some(item => item.replace(/^\./, '').toLowerCase() === extension);
}

export function textFile(bytes: Uint8Array | null): boolean {
  if (!bytes) return true;
  if (bytes.includes(0)) return false;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const chunkSize = 64 * 1024;
  try {
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      decoder.decode(bytes.subarray(offset, offset + chunkSize), { stream: true });
    }
    decoder.decode();
    return true;
  } catch { return false; }
}
export function mergeSections(contents: string[]) {
  const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+/g) ?? [];
  return diff3(lines(contents[1]), lines(contents[0]), lines(contents[2]));
}
export function mergeText(contents: string[]): { mergedText: string; cleanMerge: boolean } {
  const result = mergeSections(contents);
  let mergedText = ''; let cleanMerge = true;
  for (const section of result) {
    if (section.ok) mergedText += section.ok.join('');
    if (section.conflict) {
      cleanMerge = false;
      const local = section.conflict.a.join(''); const remote = section.conflict.b.join('');
      mergedText += `<<<<<<< 本机\n${local}${local && !local.endsWith('\n') ? '\n' : ''}=======\n${remote}${remote && !remote.endsWith('\n') ? '\n' : ''}>>>>>>> 另一端\n`;
    }
  }
  return { mergedText, cleanMerge };
}
