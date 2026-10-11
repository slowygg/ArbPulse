import { createHash, timingSafeEqual } from 'node:crypto';

const OPERATOR_NAME = 'operator';
const ACTION_HEADER = 'x-arbpulse-operator-action';

// Require a randomly generated 32-byte token. It is supplied by the process
// environment and never returned to the browser or persisted by ArbPulse.
export function operatorCredentialConfigured(token) {
  return typeof token === 'string' && /^[0-9a-f]{64}$/i.test(token);
}

export function requiresOperatorAuthorization(method, pathname, settings) {
  if (settings?.paperMode !== false || settings?.liveTradingEnabled !== true) return false;
  // A real-mode configuration can make other API mutations relevant to a
  // canary (settings, preparation, orientation). Protect the entire mutation
  // boundary so a new route cannot silently bypass operator authorization.
  return pathname.startsWith('/api/') && (method !== 'GET'
    || pathname === '/api/canary' || pathname.startsWith('/api/canary/'));
}

function matchingCredential(header, token) {
  if (typeof header !== 'string' || header.length > 512) return false;
  const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/.exec(header);
  if (!match) return false;
  const encoded = match[1];
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded) return false;
  const credential = bytes.toString('utf8');
  const divider = credential.indexOf(':');
  if (divider < 0 || credential.slice(0, divider) !== OPERATOR_NAME) return false;
  const supplied = credential.slice(divider + 1);
  const expectedHash = createHash('sha256').update(token).digest();
  const suppliedHash = createHash('sha256').update(supplied).digest();
  return timingSafeEqual(expectedHash, suppliedHash);
}

export function authorizeOperatorRequest(request, { token, port }) {
  if (!operatorCredentialConfigured(token)) return { ok: false, status: 503, error: 'OPERATOR_AUTH_NOT_CONFIGURED' };

  const host = String(request?.headers?.host ?? '').toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
    return { ok: false, status: 403, error: 'OPERATOR_HOST_FORBIDDEN' };
  }
  const expectedOrigin = `http://${host}`;
  const site = request.headers['sec-fetch-site'];
  if (site && site !== 'same-origin') return { ok: false, status: 403, error: 'OPERATOR_ORIGIN_FORBIDDEN' };
  if (request.headers.origin && request.headers.origin !== expectedOrigin) {
    return { ok: false, status: 403, error: 'OPERATOR_ORIGIN_FORBIDDEN' };
  }

  if (request.method !== 'GET') {
    if (request.headers.origin !== expectedOrigin
      || request.headers[ACTION_HEADER] !== '1'
      || !/^application\/json(?:\s*;|\s*$)/i.test(String(request.headers['content-type'] ?? ''))) {
      return { ok: false, status: 403, error: 'OPERATOR_ORIGIN_FORBIDDEN' };
    }
  } else if (site !== 'same-origin') {
    return { ok: false, status: 403, error: 'OPERATOR_ORIGIN_FORBIDDEN' };
  }
  if (!matchingCredential(request.headers.authorization, token)) {
    return { ok: false, status: 401, error: 'OPERATOR_AUTH_REQUIRED', challenge: 'Basic realm="ArbPulse Operator", charset="UTF-8"' };
  }
  return { ok: true };
}
