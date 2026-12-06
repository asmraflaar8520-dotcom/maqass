// =============================================================================
// Fake Supabase client for unit tests (docs/CHANGE_PLAN.md — PR1)
//
// Records every query api.js makes and replays scripted responses, so api.js
// can be exercised in Node with no network and no live project.
//
// Usage:
//   const db = createFakeDb({ 'appointments:insert': { data: null, error: null } });
//   setDbForTests(db);
//   ...
//   assert.deepEqual(db.calls[0].payload, {...});
//
// Script keys are `<table>:<action>` (action = select | insert | update | delete)
// or `rpc:<function name>`. Each value is either one response or an array of
// responses consumed in order; the last one repeats for further calls.
//
// A response is { data, error } (missing keys default to null), or
// { throws: err } to simulate a client/network exception instead of a returned
// PostgREST error, or a function (call) => response.
// =============================================================================

const EMPTY = { data: null, error: null };

function normalize(raw, call) {
  const value = typeof raw === 'function' ? raw(call) : raw;
  if (!value) return { ...EMPTY };
  if (value.throws) return { throws: value.throws };
  return { data: value.data ?? null, error: value.error ?? null };
}

export function createFakeDb(script = {}) {
  const calls = [];
  const queues = new Map();

  for (const [key, value] of Object.entries(script)) {
    queues.set(key, Array.isArray(value) ? [...value] : [value]);
  }

  function respond(key, call) {
    const queue = queues.get(key);
    if (!queue || queue.length === 0) return { ...EMPTY };
    const raw = queue.length > 1 ? queue.shift() : queue[0];
    return normalize(raw, call);
  }

  async function execute(call, mode) {
    const snapshot = { ...call, filters: call.filters.map((f) => [...f]), mode };
    calls.push(snapshot);
    const result = respond(`${call.table}:${call.action}`, snapshot);
    if (result.throws) throw result.throws;
    return { data: result.data, error: result.error };
  }

  function from(table) {
    const call = {
      type: 'from',
      table,
      action: null,
      columns: null,
      payload: null,
      filters: [],
      order: null,
      limit: null
    };

    const builder = {
      select(columns = '*') {
        call.columns = columns;
        if (!call.action) call.action = 'select';
        return builder;
      },
      insert(payload) {
        call.payload = payload;
        if (!call.action) call.action = 'insert';
        return builder;
      },
      update(payload) {
        call.payload = payload;
        if (!call.action) call.action = 'update';
        return builder;
      },
      upsert(payload) {
        call.payload = payload;
        if (!call.action) call.action = 'upsert';
        return builder;
      },
      delete() {
        if (!call.action) call.action = 'delete';
        return builder;
      },
      eq(column, value) { call.filters.push([column, value]); return builder; },
      neq(column, value) { call.filters.push([`${column}!`, value]); return builder; },
      gt(column, value) { call.filters.push([`${column}>`, value]); return builder; },
      gte(column, value) { call.filters.push([`${column}>=`, value]); return builder; },
      lt(column, value) { call.filters.push([`${column}<`, value]); return builder; },
      lte(column, value) { call.filters.push([`${column}<=`, value]); return builder; },
      like(column, value) { call.filters.push([`${column} like`, value]); return builder; },
      ilike(column, value) { call.filters.push([`${column} ilike`, value]); return builder; },
      is(column, value) { call.filters.push([`${column} is`, value]); return builder; },
      in(column, value) { call.filters.push([`${column} in`, value]); return builder; },
      or(expression) { call.filters.push(['or', expression]); return builder; },
      not(column, operator, value) { call.filters.push([`not ${column} ${operator}`, value]); return builder; },
      match(object) { call.filters.push(['match', object]); return builder; },
      filter(column, operator, value) { call.filters.push([`${column} ${operator}`, value]); return builder; },
      order(column, options = {}) { call.order = { column, ...options }; return builder; },
      limit(count) { call.limit = count; return builder; },
      range(from_, to_) { call.range = [from_, to_]; return builder; },
      maybeSingle() { return execute(call, 'maybeSingle'); },
      single() { return execute(call, 'single'); },
      csv() { return execute(call, 'csv'); },
      then(onFulfilled, onRejected) { return execute(call, 'await').then(onFulfilled, onRejected); },
      catch(onRejected) { return execute(call, 'await').catch(onRejected); },
      finally(onFinally) { return execute(call, 'await').finally(onFinally); }
    };

    return builder;
  }

  function rpc(name, params = {}) {
    const call = { type: 'rpc', name, params };
    return (async () => {
      calls.push(call);
      const result = respond(`rpc:${name}`, call);
      if (result.throws) throw result.throws;
      return { data: result.data, error: result.error };
    })();
  }

  return {
    calls,
    from,
    rpc,
    auth: {
      async getSession() { return { data: { session: null }, error: null }; },
      async getUser() { return { data: { user: null }, error: null }; },
      async signInWithPassword() { return { data: { user: null, session: null }, error: null }; },
      async signOut() { return { error: null }; },
      onAuthStateChange() { return { data: { subscription: { unsubscribe() {} } } }; }
    },
    channel() {
      const channel = {
        on() { return channel; },
        subscribe() { return channel; },
        unsubscribe() { return Promise.resolve(); }
      };
      return channel;
    },
    removeChannel() { return Promise.resolve(); },
    /** Responses recorded for a table (optionally filtered by action). */
    callsFor(table, action = null) {
      return calls.filter((c) => c.table === table && (!action || c.action === action));
    },
    /** Responses recorded for an RPC. */
    rpcCalls(name = null) {
      return calls.filter((c) => c.type === 'rpc' && (!name || c.name === name));
    },
    /** Adds a response to a script key after creation. */
    on(key, response) {
      const queue = queues.get(key) || [];
      queue.push(response);
      queues.set(key, queue);
      return this;
    }
  };
}
