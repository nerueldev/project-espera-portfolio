const api = process.env.ESPERA_API_URL;
// The site that ESPERA_ALLOWED_ORIGIN names on the Worker under test.
const webOrigin = process.env.ESPERA_WEB_ORIGIN || 'https://web.example.invalid';
const sessionCookie = process.env.ESPERA_SESSION_COOKIE;
if (!api) {
  console.error('ESPERA_API_URL is required');
  process.exit(2);
}

async function request(path, init = {}) {
  const headers = { ...(init.headers || {}), ...(sessionCookie ? { cookie: sessionCookie } : {}) };
  const response = await fetch(`${api}${path}`, { ...init, headers });
  const text = await response.text();
  let body = {};
  try { body = text ? JSON.parse(text) : {}; } catch { body = { text }; }
  if (!response.ok) throw new Error(`${init.method || 'GET'} ${path} returned ${response.status}: ${body.error || text}`);
  return { response, body };
}

let projectId;
let connectionId;
let conversationId;
try {
  const health = await request('/api/health');
  if (health.body.status !== 'ok') throw new Error('health endpoint did not report ok');

  const cors = await fetch(`${api}/api/health`, { headers: { Origin: webOrigin } });
  if (cors.headers.get('access-control-allow-origin') !== webOrigin) throw new Error('production CORS origin mismatch');

  if (!sessionCookie) {
    const protectedResponse = await fetch(`${api}/api/projects`);
    if (protectedResponse.status !== 401) throw new Error(`protected API returned ${protectedResponse.status} without a session`);
    console.log(JSON.stringify({ health: health.response.status, cors: cors.status, authenticationBoundary: true, authenticatedChecks: 'skipped_without_ESPERA_SESSION_COOKIE' }));
    process.exit(0);
  }

  const project = await request('/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: `Smoke ${Date.now()}`, description: 'automated production smoke scope' }) });
  projectId = project.body.project.id;

  const connection = await request('/api/providers/connections', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: `Smoke ${Date.now()}`, providerId: 'openai-compatible', baseUrl: 'https://gateway.example/v1', apiKey: 'must-not-persist', models: [{ id: 'smoke-model', name: 'Smoke Model', contextWindow: 4096, supportsStreaming: true }] }) });
  connectionId = connection.body.connection.id;
  const listed = await request('/api/providers/connections');
  if (JSON.stringify(listed.body).includes('must-not-persist')) throw new Error('credential appeared in metadata response');

  const chat = await request('/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: 'What is this project?', providerId: 'mock', modelId: 'mock-model-a', projectId, stream: false }) });
  conversationId = chat.body.conversationId;
  const inspector = await request(`/api/inspector/${conversationId}`);
  if (!inspector.body.contextRun.assembledPrompt.includes('automated production smoke scope')) throw new Error('project context was not included');
  console.log(JSON.stringify({ health: health.response.status, cors: cors.status, projectContext: true, credentialRedacted: true }));
} finally {
  const headers = sessionCookie ? { cookie: sessionCookie } : {};
  if (conversationId) await fetch(`${api}/api/conversations/${conversationId}`, { method: 'DELETE', headers });
  if (connectionId) await fetch(`${api}/api/providers/connections/${connectionId}`, { method: 'DELETE', headers });
  if (projectId) await fetch(`${api}/api/projects/${projectId}`, { method: 'DELETE', headers });
}
