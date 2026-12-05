import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileGlob } from '../src/glob-pattern';

test('Glob matches root and nested files, groups, ranges and hidden paths', () => {
  const audio = compileGlob('**/*.{mp3,mp4}');
  for (const path of ['a.mp3', 'one/two.MP4']) assert.equal(audio.test(path), true);
  assert.equal(audio.test('one/a.pdf'), false);
  assert.equal(compileGlob('视频/**').test('视频/a/b.mp4'), true);
  assert.equal(compileGlob('**/.*/**').test('123/.cache/a.txt'), true);
  assert.equal(compileGlob('**/123[0-9]').test('folder/1235'), true);
  assert.equal(compileGlob('**/123[0-9]').test('folder/12345'), false);
  for (const invalid of ['a/[', 'a/{b,c', 'a/}', 'a\\b', '{1..20}']) assert.throws(() => compileGlob(invalid));
});
