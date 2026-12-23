export const API_URL =
  (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, '') || '';

export const DEVICE_ID = 'haz-futes';

export const HEARTBEAT_INTERVALS = [5, 10, 15, 20, 25, 30] as const;

/**
 * Opcionális API kulcs. Production-ben NE építsd a bundle-be egy publikus kulcsot:
 * inkább ugyanazon az originen szolgáld ki a frontendet és a backend a proxy/auth rétegen
 * keresztül kezelje a hozzáférést. Fejlesztéshez/local használathoz beállítható.
 */
export const API_KEY = ((import.meta.env.VITE_API_KEY as string | undefined) || '').trim();

export function authHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  if (API_KEY) {
    headers.set('Authorization', `Bearer ${API_KEY}`);
  }
  return headers;
}

export async function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const headers = authHeaders(init.headers);
  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return fetch(input, { ...init, headers });
}
