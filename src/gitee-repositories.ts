import { decodeJson, type Request } from './network';
export interface GiteeRepository { path: string; url: string; branch: string }

export async function giteeRepositories(send: Request, token: string): Promise<GiteeRepository[]> {
  if (!token) throw new Error('请先填写 Gitee 访问令牌');
  const result: GiteeRepository[] = [];
  for (let page = 1; page <= 50; page++) {
    const response = await send(`https://gitee.com/api/v5/user/repos?per_page=100&page=${page}`, 'GET', { Authorization: `token ${token}`, Accept: 'application/json' });
    const entries = decodeJson<unknown>(response, 'Gitee');
    if (!Array.isArray(entries)) throw new Error('Gitee 仓库列表格式有误');
    for (const item of entries) {
      if (!item || typeof item.full_name !== 'string' || typeof item.html_url !== 'string') throw new Error('Gitee 仓库信息不完整');
      const url = new URL(item.html_url);
      if (url.protocol !== 'https:' || url.hostname !== 'gitee.com' || url.username || url.password || url.port || url.search || url.hash) throw new Error('Gitee 仓库地址有误');
      result.push({ path: item.full_name, url: url.toString(), branch: typeof item.default_branch === 'string' ? item.default_branch : '' });
    }
    if (entries.length < 100) return result;
  }
  throw new Error('Gitee 仓库过多，请缩小查询范围');
}
