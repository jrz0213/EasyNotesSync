import { test } from 'node:test';
import assert from 'node:assert/strict';
import { historyFromHead, parsePackedCommit } from '../src/packed-history';
const oid = '1'.repeat(40), parent = '2'.repeat(40), tree = '3'.repeat(40);
const object = (headers: string, message = '主题\n', timestamp = 124) => ({ type: 'commit' as const, bytes: new TextEncoder().encode(`tree ${tree}\n${headers ? headers + '\n' : ''}author 姓名 <a@example.com> 123 +0800\ncommitter Name <b@example.com> ${timestamp} -0530\n\n${message}`) });
test('paged merge history matches Git order for equal and skewed parent timestamps', async () => {
  const left = parent, right = '4'.repeat(40), ancestor = '5'.repeat(40);
  for (const rightTime of [15, 30]) {
    const graph = new Map([
      [oid, object(`parent ${left}\nparent ${right}`, 'merge', 50)],
      [left, object(`parent ${ancestor}`, 'left', 30)],
      [right, object(`parent ${ancestor}`, 'right', rightTime)],
      [ancestor, object('', 'ancestor', 20)],
    ]);
    const expected = rightTime === 15 ? [oid, left, ancestor, right] : [oid, left, right, ancestor];
    for (const limit of [2, 3, 4, 5]) {
      const reads: string[] = [];
      const page = await historyFromHead(oid, limit, new Set(), () => async id => {
        reads.push(id);
        return parsePackedCommit(id, graph.get(id)!, new TextDecoder())!;
      });
      assert.deepEqual(page.entries.map(entry => entry.oid), expected.slice(0, limit));
      if (page.nextPage) assert.deepEqual((await page.nextPage(4)).entries.map(entry => entry.oid), expected.slice(limit));
      assert.equal(reads.length, new Set(reads).size);
    }
  }
});
test('packed history parses linear commits and preserves timezone offsets', async () => {
  const data = new Map([[oid, object(`parent ${parent}`)], [parent, object('')]]);
  const { entries: result } = await historyFromHead(oid, 2, new Set(), () => async id => parsePackedCommit(id, data.get(id)!, new TextDecoder())!);
  assert.equal(result?.length, 2); assert.equal(result?.[0].commit.message, '主题\n');
  assert.equal(result?.[0].commit.author.timezoneOffset, -480);
  assert.equal(result?.[0].commit.committer.timezoneOffset, 330);
});
test('packed history preserves multiline PGP and SSH signatures without treating their contents as ancestry', async () => {
  for (const kind of ['PGP', 'SSH']) {
    const signature = `-----BEGIN ${kind} SIGNATURE-----\n\nexample\n-----END ${kind} SIGNATURE-----\n`;
    const signed = object('gpgsig ' + signature.replaceAll('\n', '\n '));
    const entry = parsePackedCommit(oid, signed, new TextDecoder())!;
    assert.equal(entry?.commit.gpgsig, signature);
    assert.deepEqual(entry.commit.parent, []);
  }
});
test('packed commit parsing rejects unsupported signatures and direct cycles', () => {
  for (const value of [object('gpgsig signature\n continuation'), object(`parent ${oid}`)]) {
    assert.equal(parsePackedCommit(oid, value, new TextDecoder()), undefined);
  }
});
test('a failed page can retry missing parents without losing its place', async () => {
  const ancestor = '5'.repeat(40);
  const graph = new Map([[oid, object(`parent ${parent}`)], [parent, object(`parent ${ancestor}`)]]);
  const page = await historyFromHead(oid, 1, new Set(), () => async id => {
    if (!graph.has(id)) throw new Error('missing parent');
    return parsePackedCommit(id, graph.get(id)!, new TextDecoder())!;
  });
  await assert.rejects(page.nextPage!(2), /missing parent/);
  graph.set(ancestor, object(''));
  const rest = await page.nextPage!(2);
  assert.deepEqual(rest.entries.map(entry => entry.oid), [parent, ancestor]);
  assert.equal(rest.hasMore, false);
});
