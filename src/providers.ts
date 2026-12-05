import git from 'isomorphic-git';
import { repositoryName } from './github';
import { gitHttp, type Request } from './network';

export type ProviderId = 'github' | 'codeup' | 'gitlab' | 'gitee' | 'gitcode' | 'bitbucket' | 'generic';
export interface ConnectionSettings { provider?: ProviderId; repository: string; gitUsername?: string }
export const providers = {
  generic: { name: '通用 Git', hosts: [] as string[], username: '',
    help: 'https://git-scm.com/docs/gitcredentials', hint: '填写 HTTPS 仓库地址、Git 账号和访问令牌。' },
  github: { name: 'GitHub', hosts: ['github.com'], username: 'x-access-token',
    help: 'https://docs.github.com/zh/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens',
    hint: '使用有仓库读写权限的访问令牌。' },
  codeup: { name: '阿里云 Codeup', hosts: ['codeup.aliyun.com'], username: '',
    help: 'https://help.aliyun.com/zh/yunxiao/user-guide/personal-authentication-settings/',
    tokenPage: 'https://account-devops.aliyun.com/settings/',
    hint: '在云效个人设置中创建有代码读写权限的令牌，并查看 HTTPS 克隆账号。' },
  gitlab: { name: 'GitLab', hosts: ['gitlab.com'], username: 'oauth2',
    help: 'https://docs.gitlab.com/user/profile/personal_access_tokens/',
    tokenPage: 'https://gitlab.com/-/user_settings/personal_access_tokens?name=EasyNotesSync&scopes=read_repository%2Cwrite_repository',
    hint: '使用具有 read_repository 和 write_repository 权限的个人访问令牌。支持多层群组路径。' },
  gitee: { name: 'Gitee', hosts: ['gitee.com'], username: '',
    help: 'https://help.gitee.com/enterprise/code-manage/代码托管/代码仓库',
    tokenPage: 'https://gitee.com/profile/personal_access_tokens',
    hint: '填写 Gitee 账号和具有仓库读写权限的个人访问令牌。' },
  gitcode: { name: 'GitCode / AtomGit', hosts: ['gitcode.com', 'atomgit.com'], username: '',
    help: 'https://docs.gitcode.com/docs/help/home/user_center/security_management/user_pat/',
    hint: '从仓库页面复制 HTTPS 克隆地址，填写账号和具有代码读写权限的访问令牌。' },
  bitbucket: { name: 'Bitbucket', hosts: ['bitbucket.org'], username: 'x-bitbucket-api-token-auth',
    help: 'https://support.atlassian.com/bitbucket-cloud/docs/using-api-tokens/',
    tokenPage: 'https://id.atlassian.com/manage-profile/security/api-tokens',
    hint: '使用具有 Bitbucket 仓库读写权限的 API token。Git 连接使用平台规定的固定用户名。' },
} satisfies Record<ProviderId, { name: string; hosts: string[]; username: string; help: string; hint: string; tokenPage?: string }>;

export function providerFor(settings: Pick<ConnectionSettings, 'provider'>) {
  const id = settings.provider ?? 'github';
  if (!Object.hasOwn(providers, id)) throw new Error('请选择支持的代码托管平台');
  return { id, ...providers[id] };
}

export function remoteConnection(settings: ConnectionSettings) {
  const provider = providerFor(settings);
  let value = settings.repository.trim();
  if (provider.id === 'generic') {
    let url: URL;
    try { url = new URL(value); } catch { throw new Error('请填写完整的 HTTPS 仓库地址'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !url.hostname || url.pathname === '/' || /[\x00-\x1f\x7f\\]/.test(value)) throw new Error('请填写不含凭据或参数的 HTTPS 仓库地址');
    const username = settings.gitUsername?.trim() || '';
    if (/[\r\n:]/.test(username)) throw new Error('Git 账号格式不正确');
    url.pathname = url.pathname.replace(/\/+$/, '');
    return { provider, repository: url.pathname.slice(1), username, url: url.toString() };
  }
  let host = provider.hosts[0];
  const cloneUrl = /^https:\/\//i.test(value);
  if (cloneUrl) {
    const match = /^https:\/\/([^/?#]+)\/([^?#]+)$/i.exec(value);
    if (!match || !provider.hosts.includes(match[1].toLowerCase())) throw new Error(`请填写 ${provider.name} 的 HTTPS 克隆地址`);
    host = match[1].toLowerCase(); value = match[2];
  }
  value = value.replace(/\/$/, '');
  let parts: string[];
  try { parts = value.split('/').map(decodeURIComponent); }
  catch { throw new Error('仓库地址中的字符编码不正确，请重新复制 HTTPS 克隆地址'); }
  if (provider.id !== 'github' || cloneUrl) parts[parts.length - 1] = parts[parts.length - 1].replace(/\.git$/, '');
  if (parts.length < 2 || parts.some(part => !/^[\p{L}\p{N}_.-]+$/u.test(part) || part === '.' || part === '..')) {
    throw new Error('仓库地址格式不正确，请从仓库页面复制 HTTPS 克隆地址');
  }
  value = parts.join('/');
  if (provider.id === 'github') value = repositoryName(value);
  const username = provider.username || settings.gitUsername?.trim() || '';
  if (/[\r\n:]/.test(username)) throw new Error('Git 账号格式不正确');
  return { provider, repository: value, username, url: `https://${host}/${value.split('/').map(encodeURIComponent).join('/')}.git` };
}

export function validBranch(branch: string) {
  return Boolean(branch) && !/[\s~^:?*\[\\\x00-\x1f\x7f]|\.\.|@\{|\/$|^\/|\/\/|\.$/.test(branch)
    && branch !== '@' && branch !== 'HEAD' && !branch.startsWith('-')
    && branch.split('/').every(part => !part.startsWith('.') && !part.endsWith('.lock'));
}

export async function remoteRefs(send: Request, settings: ConnectionSettings, password: string) {
  const connection = remoteConnection(settings);
  if (!password || !connection.username) throw new Error(`请先填写 ${connection.provider.name} 的 Git 账号和访问凭据`);
  const refs = await git.listServerRefs({ http: gitHttp(send, connection.url), url: connection.url, prefix: 'refs/heads/',
    onAuth: () => ({ username: connection.username, password }) });
  return refs.filter(ref => ref.ref.startsWith('refs/heads/'));
}
