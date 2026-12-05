import type { Request } from './network';
import { decodeJson } from './network';
import { MAX_CONFIG_PACKAGE_BYTES } from './config-package';
import { Buffer } from 'buffer';
import createHash from 'sha.js';

export interface Repository { full_name: string; name: string; default_branch: string; private: boolean; permissions?: { push?: boolean } }
export interface GitHubUser { login: string; name: string | null; id: number }

export function repositoryName(input: string): string {
  const trimmed = input.trim().replace(/\/$/, '');
  const value = /^https:\/\/github\.com\//i.test(trimmed)
    ? trimmed.replace(/^https:\/\/github\.com\//i, '').replace(/\.git$/, '') : trimmed;
  if (!/^[a-z\d](?:[a-z\d-]*[a-z\d])?\/[a-z\d_.-]+$/i.test(value) || ['.', '..'].includes(value.split('/')[1])) throw new Error('请输入 owner/repository 格式的 GitHub 仓库名称');
  return value;
}

export class GitHub {
  constructor(private send: Request, public token: () => string) {}
  async api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const token = this.token();
    if (!token) throw new Error('请先连接 GitHub');
    const result = await this.send(`https://api.github.com${path}`, method, {
      Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json', 'X-GitHub-Api-Version': '2022-11-28',
    }, body === undefined ? undefined : JSON.stringify(body));
    if (this.token() !== token) throw new Error(method === 'GET' ? 'GitHub 连接已变化，请重试' : 'GitHub 连接已变化；操作可能已执行，请先在 GitHub 检查');
    return decodeJson<T>(result);
  }
  user() { return this.api<GitHubUser>('/user'); }
  async repositories(): Promise<Repository[]> {
    const token = this.token();
    if (!token) throw new Error('请先连接 GitHub');
    const all: Repository[] = [];
    for (let page = 1; ; page++) {
      if (this.token() !== token) throw new Error('GitHub 连接已变化，请重试');
      const items = await this.api<Repository[]>(`/user/repos?per_page=100&sort=updated&page=${page}`);
      if (this.token() !== token) throw new Error('GitHub 连接已变化，请重试');
      all.push(...items);
      if (items.length < 100) return all;
    }
  }
  repository(name: string) { return this.api<Repository>(`/repos/${repositoryName(name)}`); }
  create(name: string, privateRepo: boolean) {
    if (!/^[a-z\d_.-]+$/i.test(name)) throw new Error('仓库名称请使用英文字母、数字、短横线或下划线');
    return this.api<Repository>('/user/repos', 'POST', { name, private: privateRepo, auto_init: false, description: 'Obsidian 笔记' });
  }
  addKey(title: string, key: string) { return this.api<{ id: number }>('/user/keys', 'POST', { title, key }); }

  async configPackage(name: string, bytes?: Uint8Array, checkBinding = () => {}) {
    const base = `/repos/${repositoryName(name)}`;
    const token = this.token();
    const checkConnection = () => {
      checkBinding();
      if (this.token() !== token) throw new Error('GitHub 连接已变化，请重试');
    };
    const read = async <T>(path: string) => {
      checkConnection();
      const data = await this.api<T>(path);
      checkConnection();
      return data;
    };
    const write = <T>(path: string, method: 'POST' | 'PATCH', body: unknown) => {
      checkConnection();
      return this.api<T>(path, method, body);
    };
    const repo = await read<Repository>(base);
    if (!repo.private) throw new Error('配置备份只能存入私有 GitHub 仓库');
    const branch = 'easy-github-config-backup';
    const path = `${base}/git/ref/heads/${branch}`;
    let head: string | undefined;
    try { head = (await read<{ object: { sha: string } }>(path)).object.sha; }
    catch (error) {
      if (!(error instanceof Error)) throw error;
      if (error.message.includes('（409）')) throw new Error(bytes ? '请先在 GitHub 仓库完成首次提交，再导出配置' : '暂无配置备份');
      if (!error.message.includes('（404）')) throw error;
      if (!bytes) throw new Error('暂无配置备份');
    }
    let file: { path: string; type: string; sha: string; size: number } | undefined;
    if (head) {
      const commit = await read<{ tree: { sha: string } }>(`${base}/git/commits/${head}`);
      const tree = await read<{ tree: { path: string; type: string; sha: string; size: number }[] }>(`${base}/git/trees/${commit.tree.sha}`);
      if (tree.tree.length !== 1 || !['obsidian-config.json', 'obsidian-config.ens-config'].includes(tree.tree[0].path) || tree.tree[0].type !== 'blob') {
        throw new Error('Git 备份分支已包含其他文件');
      }
      file = tree.tree[0];
    }
    if (!bytes) {
      if (!file) throw new Error('Git 配置包不存在');
      if (!Number.isSafeInteger(file.size) || file.size < 0) throw new Error('无法确认 Git 配置包大小');
      if (file.size > MAX_CONFIG_PACKAGE_BYTES) throw new Error('Git 配置包超过 24 MiB');
      const blob = await read<{ content: string; encoding: string; size: number; sha: string }>(`${base}/git/blobs/${file.sha}`);
      if (blob.encoding !== 'base64' || typeof blob.content !== 'string') throw new Error('Git 配置包编码无效');
      const content = blob.content.replace(/[\r\n]/g, '');
      if (blob.size !== file.size || blob.sha !== file.sha || content.length !== Math.ceil(file.size / 3) * 4)
        throw new Error('Git 配置包校验失败');
      const data = Buffer.from(content, 'base64');
      const actual = createHash('sha1').update(new TextEncoder().encode(`blob ${data.length}\0`)).update(data).digest('hex');
      if (data.length !== file.size || actual !== file.sha) throw new Error('Git 配置包校验失败');
      return data;
    }
    const blob = await write<{ sha: string }>(`${base}/git/blobs`, 'POST', { encoding: 'base64', content: Buffer.from(bytes).toString('base64') });
    const tree = await write<{ sha: string }>(`${base}/git/trees`, 'POST', { tree: [{ path: 'obsidian-config.ens-config', mode: '100644', type: 'blob', sha: blob.sha }] });
    const commit = await write<{ sha: string }>(`${base}/git/commits`, 'POST', { message: '备份 Obsidian 配置', tree: tree.sha, parents: head ? [head] : [] });
    if (head) await write(`${base}/git/refs/heads/${branch}`, 'PATCH', { sha: commit.sha, force: false });
    else await write(`${base}/git/refs`, 'POST', { ref: `refs/heads/${branch}`, sha: commit.sha });
    return null;
  }
}
