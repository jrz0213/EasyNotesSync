import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigPackage } from '../src/config-package';
import { applyPortable, exportPortableSettings, parsePortable } from '../src/portable-settings';
import { defaults, type Settings } from '../src/engine';

test('portable JSON moves preferences between devices without transferring repository bindings or credentials', () => {
  const source = { ...defaults, autoSync: false, intervalMinutes: 45, transferConcurrency: 2, syncReadMiBPerSecond: 12,
    repository: 'source/private', branch: 'private-branch', parentBinding: { root: 'private-path', prefix: 'vault', remote: 'origin', remoteBranch: 'main' },
    token: 'private-token', activeRecordId: 'private-operation' };
  const json = JSON.stringify(exportPortableSettings('en', source));
  assert.doesNotMatch(json, /private|parentBinding|activeRecordId|token|repository|branch/);
  const destination = { ...source, repository: 'destination/notes', branch: 'main', transferConcurrency: 1,
    syncReadMiBPerSecond: 64, parentBinding: { ...source.parentBinding, root: 'destination-path' }, token: 'destination-token' };
  const restored = applyPortable(destination, parsePortable(json));
  assert.deepEqual(restored, { ...destination, transferConcurrency: 2, syncReadMiBPerSecond: 12 });
});

test('settings import rejects array-valued storage channels instead of treating them as Git', () => {
  const rule = { id: 'doc', name: 'Docs', pattern: '**/*.md', channel: ['git'], enabled: true };
  const data = { plugin: 'easynotessync', version: 1, language: 'zh',
    settings: { autoSync: false, intervalMinutes: 30, storageRules: [rule] } };
  assert.throws(() => parsePortable(JSON.stringify(data)), /上传渠道/);
});

test('partial settings imports preserve omitted choices and full exports restore explicit defaults', () => {
  const current = { repository: 'writer/notes', autoSync: true, intervalMinutes: 60, routingMarginMB: 17, commitTemplate: 'custom' } as Settings;
  const partial = { plugin: 'easynotessync', version: 1, language: 'zh', settings: { autoSync: false, intervalMinutes: 30 } };
  const merged = applyPortable(current, parsePortable(JSON.stringify(partial)));
  assert.deepEqual(merged, { ...current, ...partial.settings });
  const full = exportPortableSettings('zh', { ...merged, commitTemplate: undefined });
  assert.equal(applyPortable(current, parsePortable(JSON.stringify(full))).commitTemplate, undefined);
  assert.throws(() => parsePortable(JSON.stringify({ ...partial, resetToDefault: ['repository'] })));
});

test('settings import accepts a UTF-8 BOM and directs backup files to their matching controls', () => {
  const own = JSON.stringify({ plugin: 'easynotessync', version: 1, language: 'en', settings: { autoSync: false, intervalMinutes: 30 } });
  assert.equal(parsePortable('\uFEFF' + own).language, 'en');
  assert.throws(() => new ConfigPackage(new TextEncoder().encode(own)), /导入本插件配置/);
  assert.throws(() => parsePortable('{"version":1,"objects":[]}'), /使用「导入配置」/);
  assert.throws(() => parsePortable('incomplete'), /格式或数值无效/);
});

test('backup import rejects truncated base64 before offering a restore', () => {
  const pack = (value: string) => new ConfigPackage(new TextEncoder().encode(JSON.stringify({
    version: 1, objects: [['objects/' + '0'.repeat(64), value]],
  })));
  for (const broken of ['A', 'YQ=', 'YQ===']) assert.throws(() => pack(broken), /配置包内容有误/);
  for (const valid of ['', 'YQ==', 'YWI=', 'YWJj']) assert.doesNotThrow(() => pack(valid));
});

test('configuration packages accept only explicitly supported Git credentials', () => {
  const pack = new ConfigPackage();
  pack.setCredential('github', 'test-token');
  pack.setCredential('ssh-private-key', 'test-key');
  assert.throws(() => pack.setCredential('onedrive', 'cloud-secret'), /凭据格式/);
  assert.throws(() => pack.setCredential('github', 'duplicate'), /凭据格式/);
  const restored = new ConfigPackage(pack.encode());
  assert.deepEqual([...restored.getCredentials()], [['github', 'test-token'], ['ssh-private-key', 'test-key']]);
  assert.equal(new ConfigPackage(new TextEncoder().encode('{"version":1,"objects":[]}')).getCredentials().size, 0);
});
