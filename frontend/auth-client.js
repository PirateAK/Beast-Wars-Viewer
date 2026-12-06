/* Beast Wars Viewer auth client.
   Minimal drop-in for @neondatabase/neon-js/auth that uses plain fetch —
   no CDN import, so sign-in works on LAN addresses with no internet route.
   Session cookie handling is left to the browser (same-origin requests). */

function authBase() {
  // Same origin as the page; overridable with ?auth= for advanced setups.
  const override = new URLSearchParams(location.search).get('auth');
  return override ? new URL(override, location.origin).toString().replace(/\/+$/, '')
                  : `${location.origin}/api/neon-auth`;
}

async function call(path, body) {
  const res = await fetch(`${authBase()}/${path}`, {
    method: 'POST',
    credentials: 'include',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON error body */ }
  return { data, error: (res.ok || data) ? null : { message: data?.message || `Request failed (${res.status})`, status: res.status } };
}

export function createAuthClient() {
  return {
    async getSession() {
      const { data, error } = await call('get-session');
      if (error) return { data: null };
      // Neon Auth returns { user: ... } (or { session, user }) on success.
      const user = data?.user ?? null;
      const session = data?.session ?? (user ? { user } : null);
      return { data: session ? { session, user } : null };
    },
    async signIn.email({ email, password }) { return call('sign-in/email', { email, password }); },
    async signUp.email({ email, password, name }) { return call('sign-up/email', { email, password, name }); },
    async signOut() { return call('sign-out'); },
  };
}
