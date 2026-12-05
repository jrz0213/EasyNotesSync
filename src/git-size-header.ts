// Loose object headers and delta sizes fit in the first few inflated bytes.
export async function inflatedPrefix(read: (start: number, end: number) => Promise<Uint8Array>, start: number, end: number) {
  let offset = start;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (offset === end) { controller.close(); return; }
      const next = Math.min(offset + 512, end);
      controller.enqueue(await read(offset, next)); offset = next;
    },
  });
  const reader = stream.pipeThrough(new DecompressionStream('deflate') as unknown as TransformStream<Uint8Array, Uint8Array>).getReader();
  const bytes = new Uint8Array(64);
  let count = 0;
  try {
    while (count < bytes.length) {
      const part = await reader.read();
      if (part.done) break;
      const n = Math.min(bytes.length - count, part.value.length);
      bytes.set(part.value.subarray(0, n), count); count += n;
    }
    return bytes.subarray(0, count);
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
