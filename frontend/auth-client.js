/* Beast Wars Viewer auth client.
   Minimal drop-in for @neondatabase/neon-js/auth that uses plain fetch —
   no CDN import, so sign-in works on LAN addresses with no internet route.
   Endpoint shapes match the Neon Auth (better-auth) server:
     GET  get-session   -> { user, session } | null
     POST sign-in/email
     POST sign-up/email
     POST sign-out                                     */

function authBase() {
  // Same origin as the page; overridable with ?auth= for advanced setups.
  const override = new URLSearchParams(location.search).get('auth');
  return override ? new URL(override, location.origin).toString().replace(/\/+$/, '')
                  : `${location.origin}/api/neon-auth`;
}

async function call(path, { method = 'POST', body } = {}) {
  const res = await fetch(`${authBase()}/${path}`, {
    method,
    credentials: 'include',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON error body */ }
  return {
    data,
    error: res.ok ? null : { message: data?.message || `Request failed (${res.status})`, status: res.status },
  };
}

export function createAuthClient() {
  return {
    async getSession() {
      const { data } = await call('get-session', { method: 'GET' });
      const user = data?.user ?? null;
      const session = data?.session ?? (user ? { user } : null);
      return { data: session ? { session, user } : null };
    },
    signIn: {
      async email(args) { return call('sign-in/email', { body: args }); },
    },
    signUp: {
      async email(args) { return call('sign-up/email', { body: args }); },
    },
    async signOut() { return call('sign-out'); },
  };
}
