import type { User } from '@espera/shared';
import type { D1Database } from '../db/d1-interface.js';

export type AuthMode = 'required' | 'optional' | 'disabled';

export interface AuthConfig {
  mode?: AuthMode;
  githubClientId?: string;
  githubClientSecret?: string;
  githubRedirectUri?: string;
  frontendOrigin?: string;
  /** GitHub numeric user id allowed to sign in (personal deployment). Unset = anyone. */
  ownerGithubId?: string;
}

export interface AuthenticatedUser extends User {
  avatarUrl?: string | null;
}

export function requestUserId(context: { get(key: string): unknown }): string {
  const value = context.get('userId');
  return typeof value === 'string' && value.length > 0 ? value : 'user_default';
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function cookieValue(header: string | undefined, name: string): string | null {
  if (!header) return null;
  const part = header.split(';').map((item) => item.trim()).find((item) => item.startsWith(`${name}=`));
  if (!part) return null;
  // Cookies are client input: a malformed escape is a missing cookie, not a 500.
  try { return decodeURIComponent(part.slice(name.length + 1)); } catch { return null; }
}

export function cookie(name: string, value: string, options: { maxAge?: number; path?: string; httpOnly?: boolean; sameSite?: string; secure?: boolean } = {}): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${options.path || '/'}`];
  if (options.maxAge !== undefined) parts.push(`Max-Age=${options.maxAge}`);
  if (options.httpOnly !== false) parts.push('HttpOnly');
  parts.push(`SameSite=${options.sameSite || 'Lax'}`);
  if (options.secure !== false) parts.push('Secure');
  return parts.join('; ');
}

export class AuthService {
  readonly mode: AuthMode;
  private readonly ownerUserId?: string;
  constructor(private db: D1Database, private config: AuthConfig = {}) {
    this.mode = config.mode || 'required';
    this.ownerUserId = config.ownerGithubId ? `user_github_${config.ownerGithubId}` : undefined;
  }

  isConfigured(): boolean {
    return Boolean(this.config.githubClientId && this.config.githubClientSecret);
  }

  async currentUser(request: Request): Promise<AuthenticatedUser | null> {
    const raw = cookieValue(request.headers.get('Cookie') || undefined, 'espera_session');
    if (!raw) return null;
    const tokenHash = await sha256(raw);
    const row = await this.db.prepare(`
      SELECT u.id, u.name, u.email, u.avatar_url as avatarUrl, u.created_at as createdAt, u.updated_at as updatedAt,
             s.id as sessionId
      FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > datetime('now')
    `).bind(tokenHash).first<any>();
    if (!row || (this.ownerUserId && row.id !== this.ownerUserId)) return null;
    await this.db.prepare(`UPDATE sessions SET last_seen_at = datetime('now') WHERE id = ?`).bind(row.sessionId).run();
    const { sessionId: _sessionId, ...user } = row;
    return user as AuthenticatedUser;
  }

  async beginGithub(request: Request): Promise<Response> {
    if (!this.isConfigured()) return Response.json({ error: 'GitHub OAuth is not configured' }, { status: 503 });
    const requestUrl = new URL(request.url);
    const redirectUri = this.config.githubRedirectUri || `${requestUrl.origin}/api/auth/github/callback`;
    const state = randomToken();
    await this.db.prepare(`DELETE FROM oauth_handoffs WHERE expires_at <= datetime('now')`).run();
    await this.db.prepare(`DELETE FROM oauth_states WHERE expires_at <= datetime('now')`).run();
    await this.db.prepare(`DELETE FROM sessions WHERE expires_at <= datetime('now')`).run();
    await this.db.prepare(`INSERT INTO oauth_states (state, provider, redirect_uri, expires_at) VALUES (?, 'github', ?, datetime('now', '+10 minutes'))`).bind(state, redirectUri).run();
    const authorize = new URL('https://github.com/login/oauth/authorize');
    authorize.searchParams.set('client_id', this.config.githubClientId!);
    authorize.searchParams.set('redirect_uri', redirectUri);
    authorize.searchParams.set('scope', 'read:user user:email');
    authorize.searchParams.set('state', state);
    return new Response(null, { status: 302, headers: { Location: authorize.toString(), 'Set-Cookie': cookie('espera_oauth_state', state, { maxAge: 600, path: '/api/auth' }) } });
  }

  async finishGithub(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const state = url.searchParams.get('state');
    const code = url.searchParams.get('code');
    const storedState = cookieValue(request.headers.get('Cookie') || undefined, 'espera_oauth_state');
    if (!state || !code || !storedState || state !== storedState) return Response.json({ error: 'invalid_oauth_state' }, { status: 400 });
    const stateRow = await this.db.prepare(`SELECT state, redirect_uri as redirectUri FROM oauth_states WHERE state = ? AND expires_at > datetime('now')`).bind(state).first<{ state: string; redirectUri: string }>();
    if (!stateRow) return Response.json({ error: 'expired_oauth_state' }, { status: 400 });
    await this.db.prepare('DELETE FROM oauth_states WHERE state = ?').bind(state).run();
    if (!this.isConfigured()) return Response.json({ error: 'github_oauth_not_configured' }, { status: 503 });

    const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: this.config.githubClientId, client_secret: this.config.githubClientSecret, code, redirect_uri: stateRow.redirectUri, state }),
    });
    const tokenData = await tokenResponse.json() as { access_token?: string; error?: string };
    if (!tokenResponse.ok || !tokenData.access_token) return Response.json({ error: 'github_token_exchange_failed' }, { status: 502 });
    const headers = {
      Authorization: `Bearer ${tokenData.access_token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'Project-Espera/1.0',
    };
    const profileResponse = await fetch('https://api.github.com/user', { headers });
    if (!profileResponse.ok) return Response.json({ error: 'github_profile_lookup_failed' }, { status: 502 });
    const profile = await profileResponse.json() as { id?: number; login?: string; name?: string; email?: string | null; avatar_url?: string };
    if (!Number.isSafeInteger(profile.id) || !profile.id || typeof profile.login !== 'string') {
      return Response.json({ error: 'github_profile_invalid' }, { status: 502 });
    }
    if (this.config.ownerGithubId && String(profile.id) !== this.config.ownerGithubId) {
      return Response.json({ error: 'not_the_owner', message: '이 Espera는 소유자 계정만 로그인할 수 있습니다.' }, { status: 403 });
    }
    let email = profile.email || null;
    if (!email) {
      const emailsResponse = await fetch('https://api.github.com/user/emails', { headers });
      if (emailsResponse.ok) {
        const emails = await emailsResponse.json() as Array<{ email: string; primary: boolean; verified: boolean }>;
        email = emails.find((item) => item.primary && item.verified)?.email || emails.find((item) => item.verified)?.email || null;
      }
    }
    const userId = `user_github_${profile.id}`;
    await this.db.prepare(`
      INSERT INTO users (id, name, email, auth_provider, provider_subject, avatar_url)
      VALUES (?, ?, ?, 'github', ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, email = excluded.email, avatar_url = excluded.avatar_url, updated_at = datetime('now')
    `).bind(userId, profile.name || profile.login, email, String(profile.id), profile.avatar_url || null).run();
    const handoff = randomToken();
    await this.db.prepare(`INSERT INTO oauth_handoffs (token_hash, user_id, expires_at) VALUES (?, ?, datetime('now', '+2 minutes'))`).bind(await sha256(handoff), userId).run();
    const frontend = new URL(this.config.frontendOrigin || new URL(request.url).origin);
    frontend.pathname = '/';
    frontend.search = '';
    frontend.hash = new URLSearchParams({ espera_handoff: handoff }).toString();
    const response = new Response(null, { status: 302, headers: { Location: frontend.toString() } });
    response.headers.append('Set-Cookie', cookie('espera_oauth_state', '', { maxAge: 0, path: '/api/auth' }));
    return response;
  }

  async exchangeGithubHandoff(request: Request): Promise<Response> {
    const body = await request.json().catch(() => null) as { ticket?: unknown } | null;
    const ticket = body?.ticket;
    if (typeof ticket !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) {
      return Response.json({ error: 'invalid_handoff' }, { status: 400 });
    }

    const handoff = await this.db.prepare(`
      DELETE FROM oauth_handoffs
      WHERE token_hash = ? AND expires_at > datetime('now')
      RETURNING user_id as userId
    `).bind(await sha256(ticket)).first<{ userId: string }>();
    if (!handoff) return Response.json({ error: 'invalid_or_expired_handoff' }, { status: 401 });
    if (this.ownerUserId && handoff.userId !== this.ownerUserId) return Response.json({ error: 'not_the_owner' }, { status: 403 });

    const rawSession = randomToken();
    await this.db.prepare(`INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, datetime('now', '+30 days'))`)
      .bind(`session_${crypto.randomUUID()}`, handoff.userId, await sha256(rawSession)).run();
    return Response.json({ ok: true }, {
      headers: { 'Set-Cookie': cookie('espera_session', rawSession, { maxAge: 60 * 60 * 24 * 30, sameSite: 'Lax' }) },
    });
  }

  async logout(request: Request): Promise<Response> {
    const raw = cookieValue(request.headers.get('Cookie') || undefined, 'espera_session');
    if (raw) await this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(raw)).run();
    return Response.json({ ok: true }, { headers: { 'Set-Cookie': cookie('espera_session', '', { maxAge: 0 }) } });
  }

  /** `cleanup` erases what lives outside D1. It runs first: once the rows are gone, nothing says what else belonged to the user. */
  async deleteAccount(request: Request, cleanup?: (userId: string) => Promise<void>): Promise<Response> {
    const user = await this.currentUser(request);
    if (!user) return Response.json({ error: 'authentication_required' }, { status: 401 });
    try {
      await cleanup?.(user.id);
    } catch (error) {
      console.error('[account] cleanup failed', error instanceof Error ? error.name : 'unknown');
      return Response.json({ error: 'account_cleanup_failed', message: '일부 데이터를 지우지 못해 계정을 삭제하지 않았습니다. 잠시 뒤 다시 시도하세요.' }, { status: 503 });
    }
    await this.db.prepare('DELETE FROM users WHERE id = ?').bind(user.id).run();
    return Response.json({ ok: true }, { headers: { 'Set-Cookie': cookie('espera_session', '', { maxAge: 0 }) } });
  }

  async me(request: Request): Promise<Response> {
    const user = await this.currentUser(request);
    return Response.json({ authenticated: Boolean(user), required: this.mode === 'required', configured: this.isConfigured(), user });
  }
}
