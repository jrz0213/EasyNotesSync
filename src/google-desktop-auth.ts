import type { Request } from './network';

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const encoded = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Desktop OAuth with PKCE and a loopback listener bound only to this device. */
export async function googleDesktopLogin(clientId: string, send: Request, http: typeof import('node:http'), open: (url: string) => void, signal: AbortSignal) {
  clientId = clientId.trim();
  if (!/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(clientId)) throw new Error('请填写有效的 Google Client ID');
  signal.throwIfAborted();
  const state = encoded(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = encoded(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = encoded(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  signal.throwIfAborted();
  const server = http.createServer();
  let code: { code: string; redirect: string };
  try {
    code = await new Promise<{ code: string; redirect: string }>((resolve, reject) => {
      let finished = false;
      const timer = setTimeout(() => finish(new Error('Google 登录超时，请重试')), 5 * 60 * 1000);
      const abort = () => finish(new Error('Google 登录已取消'));
      const finish = (error?: Error, value?: { code: string; redirect: string }) => {
        if (finished) return; finished = true; clearTimeout(timer); signal.removeEventListener('abort', abort);
        if (error) reject(error); else resolve(value!);
      };
      signal.addEventListener('abort', abort, { once: true });
      server.on('error', () => finish(new Error('无法启动本机登录接口')));
      server.on('request', (req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        if (url.pathname !== '/oauth2callback' || url.searchParams.get('state') !== state) { res.writeHead(400); res.end('Invalid request'); return; }
        const result = url.searchParams.get('code');
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(result ? 'Authorization received. You may close this window.' : 'Authorization was not completed.');
        const address = server.address();
        if (!result || !address || typeof address === 'string') return finish(new Error('Google 授权未完成'));
        finish(undefined, { code: result, redirect: `http://127.0.0.1:${address.port}/oauth2callback` });
      });
      server.listen(0, '127.0.0.1', () => {
        if (signal.aborted) return abort();
        const address = server.address(); if (!address || typeof address === 'string') return finish(new Error('无法启动本机登录接口'));
        const redirect = `http://127.0.0.1:${address.port}/oauth2callback`;
        const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
        url.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: 'code', scope: SCOPE,
          code_challenge: challenge, code_challenge_method: 'S256', state, access_type: 'offline', prompt: 'consent' }).toString();
        try { open(url.href); } catch { finish(new Error('无法打开浏览器')); }
      });
    });
  } finally { server.close(); }
  signal.throwIfAborted();
  const response = await send('https://oauth2.googleapis.com/token', 'POST', { 'Content-Type': 'application/x-www-form-urlencoded' },
    new URLSearchParams({ client_id: clientId, code: code.code, redirect_uri: code.redirect, code_verifier: verifier, grant_type: 'authorization_code' }).toString());
  signal.throwIfAborted();
  let data: Record<string, unknown>; try { data = JSON.parse(new TextDecoder().decode(response.body)); } catch { throw new Error('Google 授权结果无效'); }
  if (response.status < 200 || response.status >= 300) throw new Error(`Google 授权失败（${response.status}）：${typeof data.error === 'string' ? data.error : '未知错误'}`);
  if (typeof data.access_token !== 'string' || !data.access_token || typeof data.refresh_token !== 'string' || !data.refresh_token ||
      typeof data.expires_in !== 'number' || !Number.isFinite(data.expires_in) || data.expires_in <= 0 ||
      typeof data.scope !== 'string' || !data.scope.split(/\s+/).includes(SCOPE)) throw new Error('Google 授权结果不完整');
  return { accessToken: data.access_token, refreshToken: data.refresh_token, expiresAt: Date.now() + data.expires_in * 1000, clientId };
}
