// =============================================================================
// Stand-in for the CDN Supabase SDK (docs/CHANGE_PLAN.md — PR1)
//
// config.js calls createClient() at import time, so this must exist for the
// module graph to load in Node. Any attempt to actually query through it is a
// test bug: tests must call setDbForTests(createFakeDb(...)) first.
// =============================================================================

const NOT_INJECTED =
  'The CDN Supabase stub was used. Call setDbForTests(createFakeDb(...)) before calling api.js in a test.';

export function createClient() {
  return {
    from() { throw new Error(NOT_INJECTED); },
    rpc() { throw new Error(NOT_INJECTED); },
    channel() { throw new Error(NOT_INJECTED); },
    removeChannel() { throw new Error(NOT_INJECTED); },
    auth: {
      async getSession() { return { data: { session: null }, error: null }; },
      async getUser() { return { data: { user: null }, error: null }; },
      async signInWithPassword() { return { data: { user: null, session: null }, error: null }; },
      async signOut() { return { error: null }; },
      onAuthStateChange() { return { data: { subscription: { unsubscribe() {} } } }; }
    }
  };
}

export default { createClient };
