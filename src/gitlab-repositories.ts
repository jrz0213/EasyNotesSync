import { decodeJson, type Request } from './network';

export interface GitLabRepository { path: string; url: string; branch: string }

export async function gitLabRepositories(send: Request, token: string): Promise<GitLabRepository[]> {
  if (!token) throw new Error('请先填写 GitLab 访问令牌');
  const repositories: GitLabRepository[] = [];
  for (let page = 1; page <= 50; page++) {
    const response = await send(`https://gitlab.com/api/v4/projects?membership=true&per_page=100&page=${page}`, 'GET', { Authorization: `Bearer ${token}`, Accept: 'application/json' });
    const entries = decodeJson<unknown>(response, 'GitLab');
    if (!Array.isArray(entries)) throw new Error('GitLab 仓库列表格式有误');
    for (const item of entries) {
      if (!item || typeof item.path_with_namespace !== 'string' || typeof item.http_url_to_repo !== 'string') throw new Error('GitLab 仓库信息不完整');
      const url = new URL(item.http_url_to_repo);
      if (url.protocol !== 'https:' || url.hostname !== 'gitlab.com' || url.username || url.password || url.search || url.hash || url.port) throw new Error('GitLab 仓库地址有误');
      repositories.push({ path: item.path_with_namespace, url: url.toString(), branch: typeof item.default_branch === 'string' && item.default_branch ? item.default_branch : 'main' });
    }
    if (entries.length < 100) return repositories;
  }
  throw new Error('GitLab 仓库过多，请缩小查询范围');
}
