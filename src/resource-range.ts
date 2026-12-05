/** Read a bounded byte range, cancelling if the resource streams beyond it. */
export async function readResourceRange(url: string, start: number, end: number, total: number,
  send: typeof fetch = fetch): Promise<Uint8Array> {
  if (![start, end, total].every(Number.isSafeInteger) || start < 0 || end <= start || end > total || end - start > 4 * 1048576) throw new Error('读取范围无效');
  const response = await send(url, { headers: { Range: `bytes=${start}-${end - 1}` }, cache: 'no-store' });
  const expected = `bytes ${start}-${end - 1}/${total}`;
  if (response.status !== 206 || response.headers.get('content-range')?.toLowerCase() !== expected || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error('当前设备不支持按范围读取文件');
  }
  const length = end - start;
  const declared = response.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) !== length)) {
    await response.body.cancel().catch(() => {});
    throw new Error('文件读取长度不匹配');
  }
  const result = new Uint8Array(length);
  let bounded: ReadableStreamBYOBReader | undefined;
  try { bounded = response.body.getReader({ mode: 'byob' }); }
  catch (error) { if (!(error instanceof TypeError)) throw error; }
  const regular = bounded ? undefined : response.body.getReader();
  const reader = bounded ?? regular!;
  let offset = 0;
  try {
    for (;;) {
      const part = bounded
        ? await bounded.read(new Uint8Array(Math.min(length - offset, 64 * 1024)))
        : await regular!.read();
      if (part.done) break;
      // Some Android handlers start at the requested offset but keep streaming
      // to EOF despite an exact Content-Range. Consume only the requested bytes.
      if (part.value.length > 4 * 1048576) throw new Error('文件读取数据块过大');
      const take = Math.min(part.value.length, length - offset);
      result.set(part.value.subarray(0, take), offset); offset += take;
      if (offset === length) break;
    }
    if (offset !== length) throw new Error('文件读取长度不匹配');
    return result;
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
