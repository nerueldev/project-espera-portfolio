/** Constant-time comparison for bearer secrets. */
export function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export function bearer(request: Request): string | null {
  const header = request.headers.get('Authorization') || '';
  const match = header.match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

function b64url(bytes: ArrayBuffer): string {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)));
}

/**
 * Per-AI MCP token: `emcp.<agentKey>.<userIdB64>.<hmac>`. Stateless, so
 * rotating ESPERA_MCP_SECRET revokes every token at once.
 */
export async function mintMcpToken(secret: string, userId: string, agentKey: string): Promise<string> {
  const uid = btoa(userId).replace(/=+$/, '');
  return `emcp.${agentKey}.${uid}.${await hmac(secret, `mcp:${agentKey}:${userId}`)}`;
}

export async function verifyMcpToken(secret: string, token: string): Promise<{ userId: string; agentKey: string } | null> {
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'emcp') return null;
  const [, agentKey, uid, sig] = parts;
  if (!['claude', 'gpt', 'gemini'].includes(agentKey)) return null;
  let userId: string;
  try { userId = atob(uid); } catch { return null; }
  const expected = await hmac(secret, `mcp:${agentKey}:${userId}`);
  return timingSafeEqual(sig, expected) ? { userId, agentKey } : null;
}
