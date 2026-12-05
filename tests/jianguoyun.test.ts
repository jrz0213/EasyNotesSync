import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DOMParser } from '@xmldom/xmldom';
import type { ResponseData } from '../src/network';
import { Jianguoyun, testWebDavTransfer, verifyWebDavDirectory } from '../src/jianguoyun';

Object.assign(globalThis, { DOMParser });
const xml = (text: string) => ({ status: 207, headers: {}, body: new TextEncoder().encode(text) });
const entry = (href: string, props: string) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
const folder = '<d:resourcetype><d:collection/></d:resourcetype>';
test('WebDAV transfer probe verifies bytes and deletes only its own revision', async () => {
  for (const mode of ['success', 'collision', 'changed', 'no-etag', 'corrupt']) {
    const calls: string[] = [];
    let stored = new Uint8Array(), path = '';
    const run = testWebDavTransfer(async (url, method, headers, body): Promise<ResponseData> => {
      calls.push(method!);
      if (method === 'PUT') {
        assert.match(url, /^https:\/\/example\.test\/group%20A\/EasyNotesSync-test-[\da-f-]+\.txt$/);
        assert.equal(headers?.['If-None-Match'], '*');
        path = url; stored = Uint8Array.from(body as Uint8Array);
        return { status: mode === 'collision' ? 412 : 201, body: new Uint8Array(), headers: {} };
      }
      assert.equal(url, path);
      if (method === 'GET') return { status: 200, body: mode === 'corrupt' ? new Uint8Array() : stored,
        headers: mode === 'no-etag' ? {} : { ETag: '"a"' } };
      assert.equal(method, 'DELETE'); assert.equal(headers?.['If-Match'], '"a"');
      return { status: mode === 'changed' ? 412 : 204, body: new Uint8Array(), headers: {} };
    }, 'https://example.test/group%20A', 'account', 'password');
    if (mode === 'success') await run;
    else await assert.rejects(run, /EasyNotesSync-test-/);
    assert.deepEqual(calls, mode === 'collision' ? ['PUT'] : ['corrupt', 'no-etag'].includes(mode) ? ['PUT', 'GET'] : ['PUT', 'GET', 'DELETE']);
  }
});
const file = '<d:resourcetype/><d:getcontentlength>4</d:getcontentlength><d:getetag>"v1"</d:getetag>';

test('坚果云 confirms an existing directory after MKCOL refuses creation', async () => {
  let properties = folder;
  const calls: string[] = [];
  const api = new Jianguoyun(async (url, method, headers) => {
    assert.equal(url, 'https://dav.jianguoyun.com/dav/Notes/');
    calls.push(method!);
    if (method === 'MKCOL') return { status: 405, headers: {}, body: new Uint8Array() };
    assert.equal(headers?.Depth, '0');
    return xml(`<d:multistatus xmlns:d="DAV:">${entry('/dav/Notes/', properties)}</d:multistatus>`);
  }, 'user', 'password');
  await api.mkdir('Notes');
  properties = file;
  await assert.rejects(api.mkdir('Notes'), /目录验证失败/);
  assert.deepEqual(calls, ['MKCOL', 'PROPFIND', 'MKCOL', 'PROPFIND']);
});

test('WebDAV connection verifies the selected directory without listing children', async () => {
  const url = 'https://test.invalid/notes/';
  let response = xml(`<d:multistatus xmlns:d="DAV:">${entry('/notes/', folder)}</d:multistatus>`);
  const send = async (address: string, method?: string, headers?: Record<string, string>) => {
    assert.equal(address, url); assert.equal(method, 'PROPFIND'); assert.equal(headers?.Depth, '0');
    return response;
  };
  const check = () => verifyWebDavDirectory(send, url, 'user', 'password');
  await check();
  for (const row of [entry('/notes/', file), entry('/different/', folder), entry('/notes/', folder).replace('200 OK', '403 Forbidden')]) {
    response = xml(`<d:multistatus xmlns:d="DAV:">${row}</d:multistatus>`);
    await assert.rejects(check(), /目录验证失败/);
  }
  for (const status of [401, 404, 503]) {
    response.status = status; await assert.rejects(check(), new RegExp(String(status)));
  }
});

test('WebDAV compares equivalent encoded paths while preserving separators and origin', async () => {
  const url = 'https://test.invalid/笔记/A/';
  const check = (href: string) => verifyWebDavDirectory(async () =>
    xml(`<d:multistatus xmlns:d="DAV:">${entry(href, folder)}</d:multistatus>`), url, 'user', 'password');
  await check('/%e7%ac%94%e8%ae%b0/%41');
  await assert.rejects(check('/笔记%2FA'), /目录验证失败/);
  await assert.rejects(check('https://other.invalid/笔记/A/'), /目录验证失败/);
});

test('坚果云 rejects a child name that decodes into multiple path segments', async () => {
  const api = new Jianguoyun(async () => xml(`<d:multistatus xmlns:d="DAV:">${entry('/dav/Notes/sub%2Ffile', file)}</d:multistatus>`),
    'user', 'password', 'Notes');
  await assert.rejects(api.list(), /文件名无效/);
});

test('坚果云目录列表 parses names and only sends credentials to official endpoint', async () => {
  const api = new Jianguoyun(async (url, method, headers) => {
    assert.equal(url, 'https://dav.jianguoyun.com/dav/Notes/'); assert.equal(method, 'PROPFIND');
    assert.match(headers?.Authorization ?? '', /^Basic /);
    return xml(`<d:multistatus xmlns:d="DAV:">${entry('/dav/Notes/', folder)}${entry('/dav/Notes/%E7%AC%94%E8%AE%B0.md', file)}</d:multistatus>`);
  }, 'user@example.com', 'password', 'Notes');
  assert.deepEqual(await api.list(), [{ name: '笔记.md', directory: false, size: 4, etag: '"v1"' }]);
  await assert.rejects(api.list('../other'), /路径无效/);
});

test('坚果云 rejects incomplete listings and refuses to replace remote files', async () => {
  let count = 0;
  const api = new Jianguoyun(async (_url, method, headers) => {
    if (method === 'PROPFIND') return xml(`<d:multistatus xmlns:d="DAV:">${Array.from({ length: 750 }, (_, i) => entry(`/dav/Notes/${i}`, file)).join('')}</d:multistatus>`);
    count++; assert.equal(headers?.['If-None-Match'], '*'); return { status: 412, headers: {}, body: new Uint8Array() };
  }, 'user@example.com', 'password', 'Notes');
  await assert.rejects(api.list(), /不完整/);
  await assert.rejects(api.putNew('file', new Uint8Array([1])), /已存在/);
  assert.equal(count, 1);
});

test('坚果云 reads separately reported successful properties and rejects an unreadable directory', async () => {
  const root = entry('/dav/Notes/', folder);
  const group = (property: string, status: number) =>
    `<d:propstat><d:prop>${property}</d:prop><d:status>HTTP/1.1 ${status}</d:status></d:propstat>`;
  const child = '<d:response><d:href>/dav/Notes/n.md</d:href>' + group('<d:getetag/>', 404)
    + group('<d:getcontentlength>4</d:getcontentlength>', 200) + group('<d:resourcetype/>', 200) + '</d:response>';
  let rows = child + root;
  const api = new Jianguoyun(async () => xml(`<d:multistatus xmlns:d="DAV:">${rows}</d:multistatus>`), 'user', 'password', 'Notes');
  assert.deepEqual(await api.list(), [{ name: 'n.md', directory: false, size: 4, etag: undefined }]);
  rows = root.replace('200 OK', '403 Forbidden');
  await assert.rejects(api.list(), /属性读取失败/);
  rows = child;
  await assert.rejects(api.list(), /目录响应无效/);
});
