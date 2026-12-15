// Demo is a separate Vite build. Never fall through to a network request
// when an endpoint has not been implemented by the local simulator.
export async function apiFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  if (import.meta.env.MODE !== 'demo') return fetch(input, init);
  // A Windows file URL would resolve /api/... to /C:/api/... . This origin
  // only normalizes local route names. No demo request reaches fetch().
  const origin = location.protocol === 'file:' ? 'https://espera.invalid' : location.origin;
  const req = new Request(typeof input === 'string' ? new URL(input, origin) : input, init);
  const url = new URL(req.url);
  if (url.origin !== origin || !url.pathname.startsWith('/api/')) {
    return Response.json({ error: 'demo_only' }, { status: 403 });
  }
  const { handle } = await import('../demo/transport.js');
  const text = req.body ? await req.text() : '';
  let body: unknown;
  try { if (text) body = JSON.parse(text); }
  catch { return Response.json({ error: 'invalid_json' }, { status: 400 }); }
  return handle(req.method, url, body);
}

type Stream = Pick<EventSource, 'onopen' | 'onerror' | 'close' | 'addEventListener' | 'readyState'>;

export function openStream(path: string): Stream {
  if (import.meta.env.MODE !== 'demo') return new EventSource(path, { withCredentials: true });
  const events = new EventTarget();
  let unsubscribe: (() => void) | undefined;
  let closed = false;
  const stream: Stream = {
    onopen: null, onerror: null,
    get readyState() { return closed ? EventSource.CLOSED : unsubscribe ? EventSource.OPEN : EventSource.CONNECTING; },
    addEventListener: events.addEventListener.bind(events) as Stream['addEventListener'],
    close() { closed = true; unsubscribe?.(); },
  };
  void import('../demo/engine.js').then(({ subscribe }) => {
    if (closed) return;
    unsubscribe = subscribe(path, (type, data) => {
      if (!closed) events.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
    });
    if (closed) return unsubscribe();
    stream.onopen?.call(stream as EventSource, new Event('open'));
  }).catch(() => {
    if (closed) return;
    stream.close();
    stream.onerror?.call(stream as EventSource, new Event('error'));
  });
  return stream;
}
