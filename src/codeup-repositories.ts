import { decodeJson, type Request } from './network';
export interface CodeupRepository { organization: string; id: number; name: string }
const endpoint = 'https://openapi-rdc.aliyuncs.com/oapi/v1';
async function get(send: Request, token: string, path: string): Promise<unknown> {
  const response = await send(`${endpoint}${path}`, 'GET', { 'x-yunxiao-token': token, Accept: 'application/json' });
  if (response.status === 403) throw new Error('云效拒绝访问，请检查个人访问令牌是否具有组织及代码库读取权限');
  if (response.status === 429) throw new Error('云效请求过于频繁，请稍后重试');
  return decodeJson<unknown>(response, '阿里云 Codeup');
}
export async function codeupRepositories(send: Request, token: string): Promise<CodeupRepository[]> {
  if (!token) throw new Error('请先填写云效访问令牌');
  const organizations: unknown[] = [];
  for (let page = 1; page <= 20; page++) {
    const batch = await get(send, token, `/platform/organizations?page=${page}&perPage=100`);
    if (!Array.isArray(batch)) throw new Error('云效组织列表格式有误');
    organizations.push(...batch);
    if (batch.length < 100) break;
    if (page === 20) throw new Error('云效组织过多，请缩小查询范围');
  }
  const result: CodeupRepository[] = [];
  for (const raw of organizations) {
    const org = raw as { id?: unknown };
    if (!org || typeof org.id !== 'string' || !/^[a-z0-9-]{1,128}$/i.test(org.id)) throw new Error('云效组织信息有误');
    for (let page = 1; page <= 50; page++) {
      const entries = await get(send, token, `/codeup/organizations/${org.id}/repositories?page=${page}&perPage=100`);
      if (!Array.isArray(entries)) throw new Error('云效仓库列表格式有误');
      for (const item of entries) {
        if (!item || !Number.isSafeInteger(item.id) || item.id < 1 || typeof item.pathWithNamespace !== 'string') throw new Error('云效仓库信息不完整');
        result.push({ organization: org.id, id: item.id, name: item.pathWithNamespace });
      }
      if (entries.length < 100) break;
      if (page === 50) throw new Error('云效仓库过多，请缩小查询范围');
    }
  }
  return result;
}
export async function codeupRepository(send: Request, token: string, item: CodeupRepository) {
  if (!/^[a-z0-9-]{1,128}$/i.test(item.organization) || !Number.isSafeInteger(item.id) || item.id < 1) throw new Error('云效仓库信息有误');
  const info = await get(send, token, `/codeup/organizations/${item.organization}/repositories/${item.id}`) as { httpUrlToRepo?: unknown; defaultBranch?: unknown };
  if (!info || typeof info.httpUrlToRepo !== 'string') throw new Error('云效仓库地址有误');
  const url = new URL(info.httpUrlToRepo);
  if (url.protocol !== 'https:' || url.hostname !== 'codeup.aliyun.com' || url.port || url.username || url.password || url.search || url.hash) throw new Error('云效仓库地址有误');
  return { url: url.toString(), branch: typeof info.defaultBranch === 'string' ? info.defaultBranch : '' };
}
