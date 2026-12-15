import { demoRequest } from './engine.js';
import { supportRequest } from './support.js';

export function handle(method: string, url: URL, body: unknown): Response {
  return demoRequest(method, url, body) ?? supportRequest(method, url, body)
    ?? Response.json({ error: 'demo_unsupported', message: '데모에서는 이 기능을 사용할 수 없습니다.' }, { status: 404 });
}
