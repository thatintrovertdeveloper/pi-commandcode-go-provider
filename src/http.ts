/**
 * Reads a response body as JSON with a hard byte cap, so a hostile or buggy
 * upstream cannot OOM the host process with an unbounded `res.json()`.
 * Falls back to `res.json()` when the response has no streaming reader
 * (e.g. hand-rolled test doubles).
 */
export async function readJsonCapped(res: Response, maxBytes: number): Promise<unknown> {
  const body = res.body;
  if (!body || typeof body.getReader !== "function") {
    return res.json();
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Response body exceeded maximum size (${maxBytes} bytes)`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const text = new TextDecoder().decode(Buffer.concat(chunks.map((c) => Buffer.from(c))));
  return JSON.parse(text) as unknown;
}
