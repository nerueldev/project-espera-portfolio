/**
 * Yields the payload of every `data:` line in a server-sent event stream.
 * Providers differ in framing (Google uses CRLF, others LF) and some close the
 * connection without a trailing newline, so both cases are handled here.
 */
export async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const payload = (line: string) => (line.startsWith('data:') ? line.slice(5).trim() : '');
  let finished = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) {
        const data = payload(line);
        if (data) yield data;
      }
    }
    finished = true;
    const data = payload(buffer + decoder.decode());
    if (data) yield data;
  } finally {
    // Stop the upstream response when the consumer leaves early.
    if (!finished) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Parses one event, or returns null when the payload is not a JSON object. */
export function parseEvent(data: string): any | null {
  try {
    const parsed = JSON.parse(data);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}
