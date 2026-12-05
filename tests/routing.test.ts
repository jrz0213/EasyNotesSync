import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gitRoutingSignature, compileRules, legacyPresetRules, migrateRule, presetRules, routeFile, routeWithMargin, validateRule } from '../src/routing';
test('routing combines size and path, preserves order and matches uppercase extensions', () => {
  const rules = legacyPresetRules();
  assert.equal(routeFile('附件/IMAGE.PNG', 12, compileRules(rules))?.id, 'images');
  assert.equal(routeFile('附件/IMAGE.PNG', 100 * 1048576 + 1, compileRules(rules))?.channel, 'ignore');
  assert.equal(routeFile('video.mp4', 12, compileRules(rules))?.channel, 'cloud');
  assert.equal(routeFile('document.pdf', 12, compileRules(rules))?.channel, 'cloud');
  assert.equal(routeFile('附件/IMAGE.PNG', 100 * 1048576, compileRules(rules))?.channel, 'git');
  assert.equal(routeFile('附件/IMAGE.PNG', 100 * 1048576, compileRules(rules))?.channel, 'git');
  for (const path of ['note.md', 'src/main.py', 'src/main.c', 'src/main.cpp', 'src/Dockerfile', 'Makefile', 'app.graphql', 'photo.HEIC']) assert.equal(routeFile(path, 1, compileRules(rules))?.channel, 'git');
  for (const path of ['report.pdf', 'report.docx', 'sheet.xlsx', 'data.csv', 'book.epub', 'table.xlsb', 'movie.avi', 'sound.opus']) assert.equal(routeFile(path, 1, compileRules(rules))?.channel, 'cloud');
  assert.equal(routeFile('.obsidian/app.json', 1, compileRules(rules))?.channel, 'ignore');
  assert.notEqual(routeFile('.obsidian/plugins/easy-github/data.json', 1, compileRules(rules))?.id, 'obsidian-config');
  assert.equal(routeFile('other.zip', 10 * 1048576 - 1, compileRules(rules))?.channel, 'git');
  assert.equal(routeFile('other.zip', 10 * 1048576, compileRules(rules))?.channel, 'manual');
  rules.unshift({ id: 'ignore', name: '临时', pattern: 'tmp/**', maximumMB: 1, channel: 'ignore', enabled: true });
  assert.equal(routeFile('tmp/a.md', 100, compileRules(rules))?.channel, 'ignore');
  assert.equal(routeFile('tmp/a.md', 2 * 1048576, compileRules(rules))?.channel, 'git');
});
test('invalid routing drafts are rejected', () => {
  const rule = presetRules().find(item => item.id === 'obsidian-config')!;
  assert.throws(() => validateRule({ ...rule, pattern: '[' }), /Glob/);
  assert.throws(() => validateRule({ ...rule, minimumMB: 100, maximumMB: 1 }), /最小/);
});

test('multiline paths use alternatives and size comparisons use intersection', () => {
  const rule = { id: 'video', name: '视频', pattern: '**/*.mp4\n视频/**', sizeCondition: '(20,100)', channel: 'cloud' as const, enabled: true };
  const rules = compileRules([rule]);
  const mb = 1048576;
  assert.equal(routeFile('movie.MP4', 30 * mb, rules)?.channel, 'cloud');
  assert.equal(routeFile('视频/readme.md', 30 * mb, rules)?.channel, 'cloud');
  assert.equal(routeFile('else/readme.md', 30 * mb, rules), undefined);
  assert.equal(routeFile('movie.mp4', 20 * mb, rules), undefined);
  assert.equal(routeFile('movie.mp4', 100 * mb, rules), undefined);
  assert.equal(routeFile('movie.mp4', 20 * mb + 1, rules)?.id, 'video');
  assert.equal(routeFile('movie.mp4', 100 * mb - 1, rules)?.id, 'video');
  const all = compileRules([{ ...rule, pattern: '\n ', sizeCondition: '' }]);
  assert.equal(routeFile('anything.bin', 0, all)?.id, 'video');
  assert.equal(routeFile('anything.bin', 1024 * mb, all)?.id, 'video');
});

test('Glob can match one to three digit filenames using alternatives', () => {
  const rule = { id: 'example', name: '示例', pattern: '**/123[0-9]\n**/123[0-9][0-9]\n**/123[0-9][0-9][0-9]', channel: 'git' as const, enabled: true };
  const rules = compileRules([rule]);
  for (const path of ['1235', 'folder/12342', 'folder/123789']) assert.ok(routeFile(path, 1, rules));
  for (const path of ['123', 'folder/1231234', 'folder/12342.mp3']) assert.equal(routeFile(path, 1, rules), undefined);
});

test('size expressions accept inclusive bounds and reject invalid or empty ranges', () => {
  const rule = { id: 'size', name: '大小', pattern: '', channel: 'lfs' as const, enabled: true };
  const rules = compileRules([{ ...rule, sizeCondition: ' [20,100] ' }]);
  assert.ok(routeFile('a', 20 * 1048576, rules));
  assert.ok(routeFile('a', 100 * 1048576, rules));
  for (const sizeCondition of ['(100,20)', '(20,20]', '(,-1)', 'abc', '100', '[-1,100]', '[,100]', '[20,]', '(20,,100)']) {
    assert.throws(() => validateRule({ ...rule, sizeCondition }), /大小/);
  }
  assert.throws(() => validateRule({ ...rule, pattern: '**/*.mp4\n[' }), /第 2 行/);
});

test('intervals preserve open, closed and unbounded endpoints down to one byte', () => {
  const rule = { id: 'size', name: '大小', pattern: '', channel: 'git' as const, enabled: true };
  const matches = (sizeCondition: string, size: number) => Boolean(routeFile('a', size, compileRules([{ ...rule, sizeCondition }])));
  const mb = 1048576;
  assert.equal(matches('(80,)', 80 * mb), false);
  assert.equal(matches('(80,)', 80 * mb + 1), true);
  assert.equal(matches('[80,)', 80 * mb), true);
  assert.equal(matches('(,80]', 0), true);
  assert.equal(matches('(,80]', 80 * mb), true);
  assert.equal(matches('[20,80)', 20 * mb), true);
  assert.equal(matches('[20,80)', 80 * mb), false);
  assert.equal(matches('[20,20]', 20 * mb), true);
  assert.equal(matches('(,)', 0), true);
  assert.equal(matches('[0.5,1.5]', mb / 2), true);
  assert.equal(presetRules().find(rule => rule.id === 'text')?.sizeCondition, '(,50]');
});

test('default file type and size rules respect exact boundaries', () => {
  const rules = compileRules(presetRules()); const mb = 1048576;
  for (const path of ['note.md', 'main.py', 'photo.png']) {
    assert.equal(routeFile(path, 50 * mb, rules)?.channel, 'git');
    assert.equal(routeFile(path, 50 * mb + 1, rules)?.channel, 'cloud');
    assert.equal(routeFile(path, 200 * mb + 1, rules)?.channel, 'ignore');
  }
  for (const path of ['movie.mp4', 'audio.mp3', 'report.pdf', 'table.csv']) {
    assert.equal(routeFile(path, 0, rules)?.channel, 'cloud');
    assert.equal(routeFile(path, 100 * mb, rules)?.channel, 'cloud');
    assert.equal(routeFile(path, 200 * mb, rules)?.channel, 'cloud');
    assert.equal(routeFile(path, 200 * mb + 1, rules)?.channel, 'ignore');
  }
  assert.equal(routeFile('file.zip', 1, rules)?.channel, 'manual');
  assert.equal(routeFile('file.zip', 200 * mb, rules)?.channel, 'manual');
  assert.equal(routeFile('file.zip', 200 * mb + 1, rules)?.channel, 'ignore');
  assert.equal(routeFile('file.zip', 1024 * mb + 1, rules)?.channel, 'ignore');
  assert.equal(routeFile('.obsidian/app.json', 1, rules)?.channel, 'ignore');
  assert.equal(routeFile('123/.hidden/note.md', 1, rules)?.channel, 'ignore');
  assert.equal(routeFile('.hidden/note.md', 1, rules)?.channel, 'ignore');
  assert.equal(routeFile('123/note.md', 1, rules)?.channel, 'git');
});

test('unlisted file types up to 200 MiB default to manual transfer', () => {
  const rules = compileRules(presetRules()); const mb = 1048576;
  assert.equal(routeFile('unknown.custom', 200 * mb, rules)?.channel, 'manual');
});

test('unlisted file types above 200 MiB default to ignore', () => {
  const rules = compileRules(presetRules()); const mb = 1048576;
  assert.equal(routeFile('unknown.custom', 200 * mb + 1, rules)?.channel, 'ignore');
});

test('large Git-friendly files above 200 MiB default to ignore', () => {
  const rules = compileRules(presetRules()); const mb = 1048576;
  assert.equal(routeFile('note.md', 200 * mb + 1, rules)?.channel, 'ignore');
});

test('large cloud-friendly files above 200 MiB default to ignore', () => {
  const rules = compileRules(presetRules()); const mb = 1048576;
  assert.equal(routeFile('paper.pdf', 200 * mb + 1, rules)?.channel, 'ignore');
});

test('cloud-friendly files at 200 MiB remain eligible for cloud sync', () => {
  const rules = compileRules(presetRules()); const mb = 1048576;
  assert.equal(routeFile('paper.pdf', 200 * mb, rules)?.channel, 'cloud');
});

test('storage buffer preserves existing owner at both boundary edges without overriding manual rules', () => {
  const rules = compileRules(presetRules()), mb = 1048576;
  assert.equal(routeWithMargin('photo.png', 60 * mb, rules, 'git', 10)?.channel, 'git');
  assert.equal(routeWithMargin('photo.png', 60 * mb + 1, rules, 'git', 10)?.channel, 'cloud');
  assert.equal(routeWithMargin('photo.png', 40 * mb, rules, 'cloud', 10)?.channel, 'cloud');
  assert.equal(routeWithMargin('photo.png', 40 * mb - 1, rules, 'cloud', 10)?.channel, 'git');
  assert.equal(routeWithMargin('photo.png', 200 * mb + 1, rules, 'git', 10)?.channel, 'ignore');
});

test('old comparison and inclusive numeric bounds migrate to equivalent intervals', () => {
  const rule = { id: 'old', name: '旧规则', pattern: '视频/**', channel: 'cloud' as const, enabled: true };
  for (const [sizeCondition, expected] of [['<100,>20', '(20,100)'], ['>=100', '[100,)'], ['<=80', '(,80]'], ['>0', '(0,)'], [' >=20 MB，<=80 ', '[20,80]']]) {
    const migrated = migrateRule({ ...rule, sizeCondition });
    assert.equal(migrated.sizeCondition, expected); assert.equal(migrated.pattern, rule.pattern);
  }
  const migrated = migrateRule({ ...rule, minimumMB: 20, maximumMB: 80 });
  assert.equal(migrated.sizeCondition, '[20,80]');
  assert.equal('minimumMB' in migrated, false); assert.equal('maximumMB' in migrated, false);
});

test('legacy numeric sizes in scientific notation migrate without blocking startup', () => {
  const rule = { id: 'old', name: '旧规则', pattern: '', channel: 'git' as const, enabled: true };
  const migrated = migrateRule({ ...rule, minimumMB: 0.0000001, maximumMB: 0.000001 });
  const rules = compileRules([migrated]);
  assert.equal(routeFile('small.bin', 0, rules), undefined);
  assert.equal(routeFile('small.bin', 1, rules)?.id, 'old');
  assert.equal(routeFile('small.bin', 2, rules), undefined);
});

test('Git rule prompts depend on destinations and priority, not labels or cloud-only thresholds', () => {
  const rules = presetRules();
  const signature = gitRoutingSignature(rules);
  assert.equal(gitRoutingSignature(rules.map(rule => ({ ...rule, name: 'label' }))), signature);
  assert.equal(gitRoutingSignature(rules.map(rule => rule.id === 'media' ? { ...rule, sizeCondition: '(,300]' } : rule)), signature);
  assert.notEqual(gitRoutingSignature(rules.map(rule => rule.id === 'text' ? { ...rule, sizeCondition: '(,80]' } : rule)), signature);
  const first = { id: 'photos', name: 'skip', pattern: '**/*.png', channel: 'ignore' as const, enabled: true };
  assert.notEqual(gitRoutingSignature([first, ...rules]), signature);
});
