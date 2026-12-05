import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conflictPlan, assembleConflict, conflictFingerprint } from '../src/conflicts';
import { pointerBytes } from '../src/lfs';
const bytes = (text: string) => new TextEncoder().encode(text);

test('per-region choices preserve independent edits, CRLF and missing final newline', () => {
  const versions = {
    base: bytes('title\r\nbase one\r\ncommon\r\nbase two\r\ntail'),
    local: bytes('local title\r\nleft one\r\ncommon\r\nleft two\r\ntail'),
    remote: bytes('title\r\nright one\r\ncommon\r\nright two\r\nremote tail'), merged: null,
  };
  const plan = conflictPlan(versions);
  assert.equal(plan.wholeFile, false); assert.equal(plan.blocks.length, 2);
  assert.throws(() => assembleConflict(plan, ['local']), /每一处冲突/);
  assert.equal(assembleConflict(plan, ['local', 'remote']), 'local title\r\nleft one\r\ncommon\r\nright two\r\nremote tail');
});
test('binary, deletion and LFS require a whole-file choice', () => {
  const base = bytes('base');
  for (const local of [null, new Uint8Array([0, 1]), pointerBytes({ size: 50, oid: 'a'.repeat(64) })]) {
    assert.equal(conflictPlan({ local, remote: bytes('remote'), base, merged: null }).wholeFile, true);
  }
});
test('a missing or empty base shows only distinct text hunks and preserves shared lines', () => {
  const local = bytes('same header\nleft 1\nsame middle\nleft 2\nsame footer');
  const remote = bytes('same header\nright 1\nsame middle\nright 2\nsame footer');
  for (const base of [undefined, null]) {
    const plan = conflictPlan({ local, remote, base, merged: null });
    assert.equal(plan.wholeFile, false);
    assert.deepEqual(plan.blocks.map(block => block.local), ['left 1\n', 'left 2\n']);
    assert.deepEqual(plan.blocks.map(block => block.remote), ['right 1\n', 'right 2\n']);
    assert.equal(assembleConflict(plan, ['local', 'remote']), 'same header\nleft 1\nsame middle\nright 2\nsame footer');
  }
});
test('conflict fingerprints distinguish absent base, deleted base and changed sessions', async () => {
  const versions = { local: bytes('local'), remote: bytes('remote'), merged: null };
  assert.notEqual(await conflictFingerprint(versions), await conflictFingerprint({ ...versions, base: null }));
  assert.notEqual(await conflictFingerprint(versions), await conflictFingerprint({ ...versions, revision: 'new' }));
});

test('region choices retain a UTF-8 BOM from the common file header', () => {
  const plan = conflictPlan({ base: bytes('\ufefftitle\nbase\n'), local: bytes('\ufefftitle\nlocal\n'), remote: bytes('\ufefftitle\nremote\n'), merged: null });
  assert.equal(assembleConflict(plan, ['remote']), '\ufefftitle\nremote\n');
});

test('large unrelated revisions fall back to a single byte-exact choice', () => {
  for (const lines of [2_000, 80_000]) {
    const local = '\ufeff' + 'left\r\n'.repeat(lines) + 'end';
    const remote = 'right\n'.repeat(lines);
    const plan = conflictPlan({ base: bytes('base\n'.repeat(lines)), local: bytes(local), remote: bytes(remote), merged: null });
    assert.equal(plan.blocks.length, 1);
    assert.equal(assembleConflict(plan, ['local']), local);
    assert.equal(assembleConflict(plan, ['remote']), remote);
  }
});

test('long notes with sparse changes retain automatic three-way edits', () => {
  const lines = Array.from({ length: 2000 }, (_, i) => 'line ' + i + '\n');
  const local = [...lines], remote = [...lines];
  local[50] = 'local independent\n';
  local[1000] = 'local conflict\n';
  remote[1000] = 'remote conflict\n';
  remote[1900] = 'remote independent\n';
  const plan = conflictPlan({ base: bytes(lines.join('')), local: bytes(local.join('')), remote: bytes(remote.join('')), merged: null });
  assert.equal(plan.blocks.length, 1);
  remote[50] = local[50];
  assert.equal(assembleConflict(plan, ['remote']), remote.join(''));
});
