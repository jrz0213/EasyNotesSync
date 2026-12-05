import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { Transfers, type Transfer } from '../src/transfers';
import type { Storage } from '../src/storage';
function fixture(initial: Transfer[] = [], credentials: () => Iterable<string> = () => []) {
  let rows = initial; let writes = 0; let reads = 0;
  const storage = { json: async () => { reads++; return structuredClone(rows); }, atomicJson: async (_path: string, value: Transfer[]) => { rows = structuredClone(value); writes++; } } as unknown as Storage;
  return { transfers: new Transfers(storage, () => {}, credentials), get writes() { return writes; }, get reads() { return reads; } };
}

test('a broken view notification cannot prevent an upload from starting', async () => {
  let rows: Transfer[] = [];
  const storage = { json: async () => rows, atomicJson: async (_path: string, value: Transfer[]) => { rows = structuredClone(value); } } as unknown as Storage;
  const transfers = new Transfers(storage, () => { throw new Error('view failed'); });
  assert.equal(await transfers.run('cloud', 'note.md', 1, async () => 'sent'), 'sent');
  assert.equal((await transfers.list())[0].status, '完成');
});

test('damaged history is preserved without blocking a new transfer', async () => {
  const history = '.easy-github/transfers.json';
  const damaged = '\u0000'.repeat(10);
  const files = new Map([[history, damaged]]);
  const storage = {
    json: async (path: string) => JSON.parse(files.get(path) ?? 'null'),
    atomicJson: async (path: string, value: unknown) => { files.set(path, JSON.stringify(value)); },
    adapter: {
      exists: async (path: string) => files.has(path),
      rename: async (from: string, to: string) => { files.set(to, files.get(from)!); files.delete(from); },
    },
  } as unknown as Storage;
  const transfers = new Transfers(storage, () => {});
  assert.equal(await transfers.run('cloud', 'settings.json', 1, async () => 'restored'), 'restored');
  assert.equal((await transfers.list())[0].status, '完成');
  assert.ok([...files].some(([name, value]) => name.startsWith(history + '.damaged-') && value === damaged));
});

test('a broken view notification cannot strand the network request counter', async () => {
  const storage = { json: async () => [], atomicJson: async () => {} } as unknown as Storage;
  const transfers = new Transfers(storage, () => { throw new Error('view failed'); });
  assert.equal(await transfers.network(async () => 42), 42);
  assert.equal(transfers.requests, 0);
});

test('a broken view notification does not stop pause and resume', async () => {
  const storage = { json: async () => [], atomicJson: async () => {} } as unknown as Storage;
  const transfers = new Transfers(storage, () => { throw new Error('view failed'); });
  transfers.pause(); let started = false;
  const pending = transfers.network(async () => { started = true; });
  await delay(0); assert.equal(started, false);
  transfers.resume(); await pending; assert.equal(started, true);
});

test('a broken view notification does not hide the underlying transfer error', async () => {
  let rows: Transfer[] = [];
  const storage = { json: async () => rows, atomicJson: async (_path: string, value: Transfer[]) => { rows = structuredClone(value); } } as unknown as Storage;
  const transfers = new Transfers(storage, () => { throw new Error('view failed'); });
  await assert.rejects(transfers.run('cloud', 'note.md', 1, async () => { throw new Error('network failed'); }), /network failed/);
  assert.equal((await transfers.list())[0].status, '失败');
});

test('a broken view notification does not prevent stopping a paused transfer', async () => {
  const storage = { json: async () => [], atomicJson: async () => {} } as unknown as Storage;
  const transfers = new Transfers(storage, () => { throw new Error('view failed'); });
  transfers.pause(); const pending = transfers.wait(); transfers.stop();
  await assert.rejects(pending, /中断/);
});
test('transfer failures remove opaque connection credentials before recording', async () => {
  const { transfers } = fixture([], () => ['opaque-cloud-secret']);
  await assert.rejects(transfers.run('cloud', 'note.md', 10, async () => { throw new Error('provider failed: opaque-cloud-secret'); }));
  assert.doesNotMatch((await transfers.list())[0].error!, /opaque-cloud-secret/);
});
test('non-Error failures keep the original cause and create a readable record', async () => {
  const { transfers } = fixture();
  await assert.rejects(transfers.run('cloud', 'note.md', 10, async () => { throw 'network interrupted'; }), error => error === 'network interrupted');
  const [row] = await transfers.list();
  assert.equal(row.status, '失败'); assert.equal(row.error, 'network interrupted');
});
test('a failure to save the transfer error does not mask the original network failure', async () => {
  let rows: Transfer[] = [], writes = 0, attempts = 0;
  const storage = { json: async () => rows, atomicJson: async (_path: string, next: Transfer[]) => {
    if (++writes === 2) throw new Error('storage unavailable'); rows = structuredClone(next);
  } } as unknown as Storage;
  const transfers = new Transfers(storage, () => {});
  await assert.rejects(transfers.run('cloud', 'note.md', 10, async report => {
    attempts++; await report(4); throw new Error('network unavailable');
  }), /network unavailable/);
  assert.equal(rows[0].status, '上传中');
  assert.equal(transfers.historySavePending, true);
  const [failed] = await transfers.list('saved');
  assert.equal(failed.status, '失败');
  assert.equal(failed.error, 'network unavailable');
  assert.equal(failed.completedBytes, 4);
  await transfers.retryHistorySave();
  assert.equal(transfers.historySavePending, false);
  assert.equal(attempts, 1);
  assert.deepEqual(rows[0], failed);
});

test('a failed history write after a successful transfer does not turn it into a failed upload', async () => {
  let rows: Transfer[] = [], writes = 0;
  const storage = { json: async () => rows, atomicJson: async (_path: string, next: Transfer[]) => {
    if (++writes === 2) throw new Error('storage unavailable');
    rows = structuredClone(next);
  } } as unknown as Storage;
  const transfers = new Transfers(storage, () => {});
  assert.equal(await transfers.run('cloud', 'sent.md', 10, async () => 'uploaded'), 'uploaded');
  assert.equal(rows[0].status, '上传中');
  assert.equal((await transfers.list('saved'))[0].status, '完成');
  assert.equal(transfers.historySavePending, true);
  await transfers.run('cloud', 'another.md', 10, async () => {});
  assert.equal(transfers.historySavePending, false);
  assert.deepEqual(rows.map(row => [row.path, row.status]), [['sent.md', '完成'], ['another.md', '完成']]);
});

test('retrying a pending history save writes the completed result without rerunning the transfer', async () => {
  let rows: Transfer[] = [], writes = 0, fail = false, uploads = 0;
  const storage = { json: async () => rows, atomicJson: async (_path: string, next: Transfer[]) => {
    writes++;
    if (fail) throw new Error('storage unavailable');
    rows = structuredClone(next);
  } } as unknown as Storage;
  const transfers = new Transfers(storage, () => {});
  await transfers.run('cloud', 'sent.md', 10, async () => { uploads++; fail = true; });
  await transfers.retryHistorySave();
  assert.equal(transfers.historySavePending, true);
  fail = false;
  await Promise.all([transfers.retryHistorySave(), transfers.retryHistorySave()]);
  assert.equal(transfers.historySavePending, false);
  assert.equal(uploads, 1);
  assert.equal(writes, 4);
  assert.equal(rows[0].status, '完成');
});
test('previous transfer records are filtered again when displayed', async () => {
  const previous: Transfer = { id: 'old', path: 'note.md', connection: 'cloud', size: 1, status: '失败', startedAt: 1, error: 'failure opaque-cloud-secret' };
  let lookups = 0;
  const credentials = () => { lookups++; return ['opaque-cloud-secret']; };
  const healthy = fixture([{ ...previous, status: '完成', error: undefined }], credentials);
  await healthy.transfers.list('saved'); await healthy.transfers.list('saved');
  assert.equal(lookups, 0); assert.equal(healthy.reads, 1);
  const { transfers } = fixture([previous, { ...previous, id: 'another' }], credentials);
  for (const row of await transfers.list()) assert.doesNotMatch(row.error!, /opaque-cloud-secret/);
  assert.equal(lookups, 1);
});
test('pausing during batch dispatch keeps the remaining file operations queued', async () => {
  const { transfers } = fixture();
  const started: number[] = [];
  const batch = transfers.parallel([1, 2, 3], async item => {
    started.push(item);
    if (item === 1) transfers.pause();
  });
  await delay(0);
  assert.deepEqual(started, [1]);
  transfers.resume();
  await batch;
  assert.deepEqual(started, [1, 2, 3]);
});
test('a file queued while paused does not appear as uploading or create a record on unload', async () => {
  const data = fixture();
  data.transfers.pause();
  const queued = data.transfers.run('cloud', 'waiting.bin', 42, async () => assert.fail('unexpected upload'));
  await delay(0);
  assert.deepEqual(await data.transfers.list(), []);
  data.transfers.stop();
  await assert.rejects(queued, /中断/);
  assert.equal(data.writes, 0);
});
test('queued network requests observe pause and unload before dispatch', async () => {
  const { transfers } = fixture();
  let calls = 0;
  const queued = transfers.network(async () => ++calls);
  transfers.pause();
  await delay(0);
  assert.equal(calls, 0);
  transfers.resume();
  transfers.stop();
  await assert.rejects(queued, /中断/);
  assert.equal(calls, 0);
  assert.equal(transfers.requests, 0);
});
test('an active operation that returns after unload is recorded as interrupted', async () => {
  const { transfers } = fixture();
  let release!: () => void;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const operation = transfers.run('cloud', 'late.bin', 12, async () => {
    started();
    await new Promise<void>(resolve => { release = resolve; });
  });
  await ready;
  transfers.stop();
  release();
  await assert.rejects(operation, /中断/);
  assert.equal((await transfers.list())[0].status, '中断');
});
test('pause finishes the current request and blocks subsequent requests until resume', async () => {
  const { transfers } = fixture(); let release!: () => void; let calls = 0;
  const first = transfers.request(async () => { calls++; await new Promise<void>(resolve => { release = resolve; }); return { status: 200, headers: {}, body: new Uint8Array() }; }, 'https://example.com');
  await delay(0); assert.equal(transfers.requests, 1); transfers.pause();
  const second = transfers.request(async () => { calls++; return { status: 200, headers: {}, body: new Uint8Array() }; }, 'https://example.com');
  release(); await first; await delay(0);
  assert.equal(calls, 1); assert.equal(transfers.requests, 0);
  transfers.resume(); await second; assert.equal(calls, 2); assert.equal(transfers.requests, 0);
});
test('active uploads survive history pruning and enter history in completion order', async () => {
  const { transfers } = fixture();
  let release!: () => void;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const slow = transfers.run('cloud', 'slow.bin', 100, async () => {
    started();
    await new Promise<void>(resolve => { release = resolve; });
  });
  await ready;
  try {
    for (let i = 0; i < 51; i++) await transfers.run('cloud', String(i), 1, async () => {});
    const rows = await transfers.list();
    assert.equal(rows.length, 51);
    assert.equal(rows.find(row => row.path === 'slow.bin')?.status, '上传中');
    assert.deepEqual(rows.filter(row => row.status === '完成').map(row => row.path),
      Array.from({ length: 50 }, (_, i) => String(50 - i)));
  } finally { release(); await slow; }
  const history = await transfers.list();
  assert.equal(history.length, 50);
  assert.equal(history[0].path, 'slow.bin');
  assert.equal(history[0].status, '完成');
});
test('download progress stays visible in memory and only start and finish write history', async () => {
  const data = fixture();
  const result = await data.transfers.run('夸克 / Notes', 'video.mp4', 1000, async progress => {
    for (let n = 1; n <= 100; n++) await progress(n);
    const [active] = await data.transfers.list('saved');
    assert.equal(active.completedBytes, 100);
    assert.equal(data.writes, 1);
    return new Uint8Array([1]);
  }, { direction: 'download' });
  assert.equal(result[0], 1);
  const [row] = await data.transfers.list();
  assert.equal(row.direction, 'download'); assert.equal(row.source, '夸克 / Notes'); assert.equal(row.destination, '本机');
  assert.equal(row.status, '完成'); assert.equal(row.completedBytes, 1000); assert.equal(data.writes, 2);
});
test('failed transfers persist the latest displayed progress together with the error', async () => {
  const data = fixture();
  await assert.rejects(data.transfers.run('cloud', 'note.md', 100, async progress => {
    await progress(25);
    await progress(38);
    throw new Error('offline');
  }), /offline/);
  const [record] = await data.transfers.list('saved');
  assert.equal(record.completedBytes, 38);
  assert.equal(record.status, '失败');
  assert.equal(record.error, 'offline');
  assert.equal(data.writes, 2);
});
test('manual upload records retain the destination identity and source modification time', async () => {
  const { transfers } = fixture();
  await transfers.run('cloud', 'paper.pdf', 12, async () => {}, { manual: true, connectionId: 'connection-id', manualSourceMtime: 123 });
  const [row] = await transfers.list('saved');
  assert.equal(row.status, '完成');
  assert.equal(row.connectionId, 'connection-id');
  assert.equal(row.manualSourceMtime, 123);
});
test('Git progress uses object counts and stopping releases paused waiters', async () => {
  const { transfers } = fixture();
  await transfers.run('GitHub / notes', 'Git', 0, async progress => { await progress(0, { phase: 'Receiving objects', loaded: 2, total: 3 }); }, { kind: 'git', direction: 'download' });
  const [row] = await transfers.list(); assert.equal(row.completedBytes, undefined); assert.equal(row.loaded, 2); assert.equal(row.total, 3);
  transfers.pause(); const waiting = transfers.wait(); transfers.stop(); await assert.rejects(waiting, /已中断/);
});

test('pausing the queue lets an active external Git request report progress and finish', async () => {
  const { transfers } = fixture();
  let start!: () => void;
  let finish!: () => void;
  const running = new Promise<void>(resolve => { start = resolve; });
  const endProcess = new Promise<void>(resolve => { finish = resolve; });
  let nextStarted = false;
  const git = transfers.run('GitHub', 'Git', 0, (_progress, observe) => transfers.network(async () => {
    start();
    await endProcess;
    await observe({ phase: 'Writing objects', loaded: 3, total: 3 });
  }), { kind: 'git' });
  await running;
  transfers.pause();
  const next = transfers.network(async () => { nextStarted = true; });
  finish();
  try {
    await git;
    const [record] = await transfers.list('saved');
    assert.equal(transfers.requests, 0);
    assert.equal(record.status, '完成');
    assert.equal(record.loaded, 3);
    assert.equal(nextStarted, false);
  } finally { transfers.resume(); await next; }
  assert.equal(nextStarted, true);
});

test('repeated Git completion events preserve the last phase without intermediate writes', async () => {
  const data = fixture();
  await data.transfers.run('GitHub', 'Git', 0, async progress => {
    for (const phase of ['Receiving objects', 'Resolving deltas']) {
      for (let i = 0; i < 50; i++) await progress(0, { phase, loaded: 10, total: 10 });
    }
  }, { kind: 'git' });
  assert.equal(data.writes, 2);
  const [record] = await data.transfers.list();
  assert.equal(record.phase, 'Resolving deltas');
  assert.equal(record.status, '完成');
});

test('a long-running transfer survives rotation of completed records and finishes as the newest entry', async () => {
  const { transfers } = fixture();
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const size = 140 * 1048576;
  const long = transfers.run('cloud', 'video.mp4', size, async progress => {
    await progress(size / 2);
    await waiting;
  });
  try {
    for (let i = 0; i < 60; i++) await transfers.run('cloud', i + '.md', 1, async () => {});
    const rows = await transfers.list();
    assert.equal(rows.length, 51);
    assert.equal(rows[0].path, 'video.mp4');
    assert.equal(rows[0].status, '上传中');
    assert.equal(rows[0].completedBytes, size / 2);
    assert.equal(rows.at(-1)?.path, '10.md');
  } finally { release(); await long; }
  const rows = await transfers.list();
  assert.equal(rows.length, 50);
  assert.equal(rows[0].path, 'video.mp4');
  assert.equal(rows[0].status, '完成');
  assert.equal(rows[0].completedBytes, size);
  assert.equal(rows.at(-1)?.path, '11.md');
});

test('transfer updates reuse one history read and callers cannot mutate cached rows', async () => {
  const data = fixture();
  await Promise.all([data.transfers.list(), data.transfers.list()]);
  await data.transfers.run('cloud', 'note.md', 10, async progress => { await progress(10); });
  for (let index = 0; index < 20; index++) await data.transfers.list();
  const rows = await data.transfers.list(); rows[0].path = 'edited';
  assert.equal((await data.transfers.list())[0].path, 'note.md');
  assert.equal(data.reads, 1);
});

test('the transfer page can read the last saved records while a write is pending', async () => {
  const old: Transfer = { id: 'old', path: 'old.md', connection: 'cloud', size: 1, status: '完成', startedAt: 1 };
  let release!: () => void;
  const writing = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const storage = { json: async () => [old], atomicJson: async () => { started(); await writing; } } as unknown as Storage;
  const transfers = new Transfers(storage, () => {});
  const upload = transfers.run('cloud', 'new.md', 1, async () => {});
  await entered;
  let paths: string[] | undefined;
  const display = transfers.list('saved').then(rows => { paths = rows.map(row => row.path); });
  try {
    await delay(0);
    assert.deepEqual(paths, ['old.md']);
  } finally {
    release(); await upload; await display;
  }
  assert.deepEqual((await transfers.list('saved')).map(row => row.path), ['new.md', 'old.md']);
});
