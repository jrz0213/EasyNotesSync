import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NotePriority, unresolvedAttachment } from '../src/priority';

function fixture() {
  let now = 0; let next = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const priority = new NotePriority(path => [`${path}.png`, `${path}.pdf`], callback => {
    const id = ++next; timers.set(id, { at: now + 10000, run: callback }); return id;
  }, id => { timers.delete(id as number); });
  return { priority, advance(ms: number) {
    now += ms;
    for (const [id, timer] of timers) if (timer.at <= now) { timers.delete(id); timer.run(); }
  }, timers };
}

test('priority changes only after ten seconds on one note and quick switches retain prior ordering', () => {
  const { priority, advance } = fixture();
  priority.focus('a'); advance(9999); assert.equal(priority.rank('a.png'), 2);
  priority.focus('b'); advance(1); assert.equal(priority.rank('a.png'), 2);
  advance(9999); assert.equal(priority.rank('b'), 0); assert.equal(priority.rank('b.png'), 1);
  priority.focus('c'); advance(5000); priority.focus('d'); advance(9999);
  assert.equal(priority.rank('b.png'), 1); assert.equal(priority.rank('d.png'), 2);
  advance(1); assert.equal(priority.rank('d.png'), 1); assert.equal(priority.rank('b.png'), 2);
});

test('pending transfers reorder after dwell while required deletion order stays first', () => {
  const { priority, advance } = fixture();
  const order = priority.ordered(['remove', 'other', 'a.pdf', 'a', 'a.png'], path => path, path => path === 'remove' ? 0 : 1);
  assert.equal(order.next().value, 'remove');
  priority.focus('a'); advance(10000);
  assert.deepEqual([...order], ['a', 'a.pdf', 'a.png', 'other']);
});

test('repeated focus events keep the original deadline and unload cancels pending changes', () => {
  const { priority, advance, timers } = fixture();
  priority.focus('a'); advance(5000); priority.focus('a'); advance(5000);
  assert.equal(priority.rank('a'), 0);
  priority.focus('b'); priority.stop(); advance(20000);
  assert.equal(priority.rank('b'), 2); assert.equal(timers.size, 0);
  priority.focus(null); assert.equal(timers.size, 0);
});

test('reference changes refresh the settled note without bypassing the dwell delay for a new note', () => {
  let refs = ['old.png']; let timer: (() => void) | undefined;
  const priority = new NotePriority(() => refs, callback => { timer = callback; return 1; }, () => { timer = undefined; });
  priority.focus('a'); timer!();
  const pending = priority.ordered(['old.png', 'new.png', 'other'], path => path);
  refs = ['new.png']; priority.refresh('a');
  assert.deepEqual([...pending], ['new.png', 'old.png', 'other']);
  priority.focus('b'); refs = ['b.png']; priority.refresh('b');
  assert.equal(priority.rank('b.png'), 2);
  timer!(); assert.equal(priority.rank('b.png'), 1);
  refs = ['stale.png']; priority.refresh('a'); assert.equal(priority.rank('b.png'), 1);
});

test('missing referenced attachments receive priority before they exist locally', () => {
  let timer: (() => void) | undefined;
  const refs = ['../assets/photo%20one.png', 'video/clip.mp4', 'document.pdf#page=2', '100% done.png', 'https://example.com/image.png', 'other-note'];
  const priority = new NotePriority(() => refs.flatMap(link => {
    const ref = unresolvedAttachment('notes/current.md', link); return ref ? [ref] : [];
  }), callback => { timer = callback; return 1; });
  priority.focus('notes/current.md'); timer!();
  assert.equal(priority.rank('assets/photo one.png'), 1);
  assert.equal(priority.rank('notes/video/clip.mp4'), 1);
  assert.equal(priority.rank('media/video/clip.mp4'), 1);
  assert.equal(priority.rank('files/document.pdf'), 1);
  assert.equal(priority.rank('images/100% done.png'), 1);
  assert.equal(priority.rank('example.com/image.png'), 2);
  assert.equal(priority.rank('other-note.md'), 2);
});
