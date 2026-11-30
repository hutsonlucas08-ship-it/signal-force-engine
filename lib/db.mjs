// Minimal Supabase (PostgREST) client using fetch. Server-side only.
const url = () => {
  const u = process.env.SUPABASE_URL;
  if (!u) throw new Error('SUPABASE_URL is not set');
  return u.replace(/\/$/, '') + '/rest/v1';
};
const headers = (extra = {}) => {
  const key = process.env.SUPABASE_SERVICE_KEY;
  if (!key) throw new Error('SUPABASE_SERVICE_KEY is not set');
  // New-style Supabase secret keys (sb_secret_...) go only in the apikey header;
  // legacy service_role JWTs also go in Authorization.
  const auth = key.startsWith('sb_') ? {} : { Authorization: `Bearer ${key}` };
  return { apikey: key, ...auth, 'Content-Type': 'application/json', ...extra };
};

async function req(method, path, body, extraHeaders) {
  const res = await fetch(url() + path, {
    method,
    headers: headers(extraHeaders),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase ${method} ${path.split('?')[0]} failed: ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

export const db = {
  select: (table, query = '') => req('GET', `/${table}?${query}`),
  insert: (table, rows, { ignoreDuplicates = false, onConflict = 'signature,wallet,mint' } = {}) =>
    req('POST', `/${table}${ignoreDuplicates ? `?on_conflict=${onConflict}` : ''}`, rows, {
      Prefer: `return=representation${ignoreDuplicates ? ',resolution=ignore-duplicates' : ''}`,
    }),
  update: (table, query, patch) => req('PATCH', `/${table}?${query}`, patch, { Prefer: 'return=minimal' }),
  rpc: (fn, args = {}) => req('POST', `/rpc/${fn}`, args),
  log: (kind, detail) => req('POST', '/events', { kind, detail }, { Prefer: 'return=minimal' }).catch(() => {}),
};
