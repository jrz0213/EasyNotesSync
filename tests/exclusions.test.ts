import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultRegexExclusions, exclusionRegexes } from '../src/exclusions';

test('default regex rules match common temporary files while keeping ordinary notes', () => {
  const rules = exclusionRegexes(defaultRegexExclusions);
  for (const file of ['local.TMP', 'draft.bak', 'dir/.DS_Store', 'Thumbs.db', 'desktop.ini', '~$lock.docx', 'note.md~']) {
    assert.ok(rules.some(rule => rule.matches(file)), file);
  }
  for (const file of ['note.md', 'image.png', 'backup.md', 'tmp-notes.md']) assert.ok(!rules.some(rule => rule.matches(file)), file);
});
test('regex literals reset global state and report the invalid line', () => {
  const [rule] = exclusionRegexes('# comment\n/\\.log$/gi');
  assert.equal(rule.matches('one.LOG'), true); assert.equal(rule.matches('two.log'), true);
  assert.throws(() => exclusionRegexes('# line one\n('), /第 2 行/);
});
