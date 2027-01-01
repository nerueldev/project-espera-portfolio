import type { ProviderCredential } from '@espera/shared';
import net from 'node:net';

export type ProviderErrorCode = 'invalid_endpoint' | 'endpoint_blocked' | 'dns_resolution_failed' | 'invalid_credential' | 'permission_denied' | 'model_not_found' | 'rate_limited' | 'provider_unavailable' | 'timeout' | 'network_error' | 'invalid_response' | 'stream_interrupted' | 'unknown_error';
export class ProviderError extends Error { constructor(public code: ProviderErrorCode, message: string, public status = 502) { super(message); } }

let configuredEndpointPolicy: string | undefined;
let configuredEndpointHosts: Set<string> | undefined;
export function setEndpointPolicy(policy?: string, allowedHosts?: string): void {
  configuredEndpointPolicy = policy;
  configuredEndpointHosts = allowedHosts
    ? new Set(allowedHosts.split(',').map((host) => host.trim().toLowerCase()).filter(Boolean))
    : undefined;
}

function isLocalHostname(host: string) {
  const normalized = host.toLowerCase().replace(/\.$/, '');
  return normalized === 'metadata' || normalized === 'metadata.google.internal' ||
    ['.localhost', '.local', '.internal', '.home.arpa', '.test', '.invalid', '.example'].some((suffix) => normalized.endsWith(suffix));
}

function blockedIp(host: string) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'metadata.google.internal' || h === 'metadata') return true;
  const version = net.isIP(h);
  if (!version) return false;
  if (version === 4) { const p = h.split('.').map(Number); return p[0] === 0 || p[0] === 10 || p[0] === 127 || (p[0] === 169 && p[1] === 254) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) || p[0] >= 224 || (p[0] === 100 && p[1] >= 64 && p[1] <= 127); }
  // URL parsing rewrites IPv4-mapped addresses to hex (::ffff:7f00:1), so the
  // embedded IPv4 address has to be decoded before it can be checked.
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (mapped) {
    const high = parseInt(mapped[1], 16); const low = parseInt(mapped[2], 16);
    return blockedIp([high >> 8, high & 255, low >> 8, low & 255].join('.'));
  }
  return h === '::1' || h === '::' || /^f[cd]/.test(h) || /^fe[89a-f]/.test(h) || /^ff/.test(h);
}

export function normalizeBaseUrl(value: string | undefined, fallback: string) {
  const raw = (value || fallback).trim().replace(/\/+$/, '');
  if (raw.length > 2048) throw new ProviderError('invalid_endpoint', 'Endpoint URL is too long', 400);
  let url: URL;
  try { url = new URL(raw); } catch { throw new ProviderError('invalid_endpoint', 'Invalid API base URL', 400); }
  if (url.username || url.password) throw new ProviderError('invalid_endpoint', 'URL credentials are not allowed', 400);
  if (url.hash) throw new ProviderError('invalid_endpoint', 'Endpoint fragments are not allowed', 400);
  if (url.search) throw new ProviderError('invalid_endpoint', 'Endpoint query strings are not allowed', 400);
  const policy = configuredEndpointPolicy || process.env.ESPERA_ENDPOINT_POLICY || (process.env.NODE_ENV === 'production' ? 'official-only' : 'development-local');
  const official = ['api.openai.com', 'api.anthropic.com', 'generativelanguage.googleapis.com'].includes(url.hostname);
  // IPv6 hosts keep their brackets in URL.hostname; net.isIP() rejects those.
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  const ipLiteral = net.isIP(hostname) !== 0;
  const local = isLocalHostname(hostname) || (hostname.length > 0 && !hostname.includes('.') && !hostname.includes(':')) || ['localhost', '127.0.0.1', '0.0.0.0', '::1'].includes(hostname) || blockedIp(hostname);
  if (policy === 'official-only' && !official) throw new ProviderError('endpoint_blocked', 'Only official provider endpoints are allowed', 400);
  if (policy === 'allowlisted-https') {
    const allowedHosts = configuredEndpointHosts || new Set((process.env.ESPERA_ALLOWED_ENDPOINT_HOSTS || '').split(',').map((host) => host.trim().toLowerCase()).filter(Boolean));
    if (!allowedHosts.has(url.hostname.toLowerCase())) throw new ProviderError('endpoint_blocked', 'This API host is not enabled on this deployment', 400);
  }
  if (policy !== 'development-local' && url.protocol !== 'https:') throw new ProviderError('endpoint_blocked', 'HTTPS is required by the endpoint policy', 400);
  if (policy !== 'development-local' && (local || ipLiteral)) throw new ProviderError('endpoint_blocked', 'Private, loopback, and IP-literal endpoints are not allowed', 400);
  if (url.protocol !== 'https:' && !(policy === 'development-local' && local)) throw new ProviderError('invalid_endpoint', 'HTTPS is required except for development-local endpoints', 400);
  if (url.port && (policy === 'allowlisted-https' || !['80', '443', '1234', '8000', '8080', '8787'].includes(url.port))) throw new ProviderError('invalid_endpoint', 'Endpoint port is not allowed', 400);
  return url.toString().replace(/\/$/, '');
}
export function endpoint(base: string, path: string) { return `${base.replace(/\/$/, '')}/${path.replace(/^\//, '')}`; }
export function openAIBase(value?: string) {
  // A custom OpenAI-compatible gateway owns its complete path. Do not append
  // /v1: gateways such as /v1/gateway would become /v1/gateway/v1.
  if (value?.trim()) return normalizeBaseUrl(value, '');
  return normalizeBaseUrl(undefined, 'https://api.openai.com/v1');
}
export async function safeFetch(url: string, init: RequestInit, apiKey?: string) { try { const response = await fetch(url, { ...init, redirect: 'manual' }); if (response.status >= 300 && response.status < 400) throw new ProviderError('invalid_endpoint', 'Provider redirects are not allowed', 400); return response; } catch (error) { if (error instanceof ProviderError) throw error; const message = error instanceof Error ? error.message : 'network failure'; throw new ProviderError('network_error', apiKey ? message.replaceAll(apiKey, '[REDACTED]') : message); } }
export function statusError(status: number): ProviderError { if (status === 401) return new ProviderError('invalid_credential', 'Invalid API key', 401); if (status === 403) return new ProviderError('permission_denied', 'Permission denied', 403); if (status === 404) return new ProviderError('model_not_found', 'Endpoint or model not found', 404); if (status === 429) return new ProviderError('rate_limited', 'Rate limit exceeded', 429); return new ProviderError(status >= 500 ? 'provider_unavailable' : 'invalid_response', `Provider request failed (${status})`, status); }
/** An error a provider reports inside a stream that already answered 200. */
export function streamError(error: any): ProviderError {
  const kind = String(error?.type || error?.code || error?.status || '').toLowerCase();
  if (/rate_limit|resource_exhausted|429/.test(kind)) return statusError(429);
  if (/overloaded|unavailable|server_error|api_error|internal|5\d\d/.test(kind)) return statusError(503);
  return new ProviderError('stream_interrupted', 'The provider stopped the response with an error');
}
export function authHeaders(credential: ProviderCredential): Record<string, string> { const headers: Record<string, string> = {}; if (credential.apiKey) headers.Authorization = `Bearer ${credential.apiKey}`; return headers; }
