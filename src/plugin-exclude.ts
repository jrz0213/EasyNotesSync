import type * as Fs from 'node:fs';
import type * as Path from 'node:path';

export type LocalGitCommand = (args: string[]) => Promise<string>;

/** Git commands run with the vault as their working directory, including in nested vaults. */
export async function protectPluginDirectory(fs: typeof Fs, path: typeof Path, run: LocalGitCommand, directory: string, legacyDirectory?: string) {
  const directories = [directory, ...(legacyDirectory ? [legacyDirectory] : [])];
  if (directories.some(name => !name || name.split(/[\\/]/).some(part => !part || part === '.' || part === '..') || /[\r\n\0:]/.test(name))) throw new Error('插件目录无效');
  const gitDirectory = async () => (await run(['rev-parse', '--absolute-git-dir'])).trimEnd();
  const originalGitDirectory = await gitDirectory();
  const prefix = (await run(['rev-parse', '--show-prefix'])).replace(/\r?\n$/, '');
  const relativePaths = [...new Set(directories.map(name => name.replace(/\\/g, '/')))];
  const ignored = async (probe: string) => {
    try { await run(['check-ignore', '--no-index', '-q', '--', probe]); return true; }
    catch (error) { if ((error as { code?: number }).code === 1) return false; throw error; }
  };
  for (const relative of relativePaths) {
    if (await ignored(relative + '/')) continue;
    const exclude = (await run(['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'])).trimEnd();
    const rule = '/' + (prefix + relative).replace(/[\\*?\[\] ]/g, '\\$&') + '/';
    await fs.promises.mkdir(path.dirname(exclude), { recursive: true });
    let previous = '';
    try { previous = await fs.promises.readFile(exclude, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (!previous.split(/\r?\n/).includes(rule)) await fs.promises.appendFile(exclude, (previous && !previous.endsWith('\n') ? '\n' : '') + rule + '\n');
    if (!await ignored(relative + '/')) throw new Error('仓库中的忽略规则覆盖了插件目录排除项，请检查 .gitignore');
  }
  let ignoreCase = false;
  try { ignoreCase = (await run(['config', '--bool', '--get', 'core.ignorecase'])).trim() === 'true'; }
  catch (error) { if ((error as { code?: number }).code !== 1) throw error; }
  const directorySpecs = relativePaths.map(relative => (ignoreCase ? ':(icase,literal)' : ':(literal)') + relative + '/');
  const tracked = Boolean(await run(['ls-files', '-z', '--', ...directorySpecs]));
  return { tracked, directories: relativePaths, async untrack() {
    if (await gitDirectory() !== originalGitDirectory) throw new Error('仓库已变化，请重新检查');
    await run(['rm', '-r', '--cached', '--ignore-unmatch', '--', ...directorySpecs]);
  } };
}
