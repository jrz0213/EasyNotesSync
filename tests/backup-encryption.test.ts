import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decryptBackup, encryptBackup, isEncryptedBackup } from '../src/backup-encryption';

test('password-protected backups authenticate their contents', async () => {
  const input = new TextEncoder().encode('private test content');
  const first = await encryptBackup(input, 'correct');
  const second = await encryptBackup(input, 'correct');
  assert.equal(isEncryptedBackup(first), true);
  assert.notDeepEqual(first, second);
  assert.deepEqual(await decryptBackup(first, 'correct'), input);
  await assert.rejects(decryptBackup(first, 'wrong'), /密码不正确/);
  const record = JSON.parse(new TextDecoder().decode(first));
  record.data = record.data.slice(0, -4) + 'AAAA';
  await assert.rejects(decryptBackup(new TextEncoder().encode(JSON.stringify(record)), 'correct'));
  assert.equal(isEncryptedBackup(input), false);
});
