// A minimal stand-in for the supabase-js query builder, for unit tests.
// Supports the read chain used by src/results.js:
//   client.from(table).select(columns).eq(col, v).in(col, list).order(col, opts)
// The builder is thenable like supabase-js: awaiting it calls
// respond(call) once, where call = { table, columns, filters, order }.
// respond may return { data, error }, a promise of it, or throw (a network
// failure surfaced as a rejected fetch). Every call is recorded in `calls`.
export function createSupabaseMock(respond = () => ({ data: [], error: null })) {
  const calls = [];
  const client = {
    calls,
    from(table) {
      const call = { table, columns: null, filters: [], order: [] };
      const builder = {
        select(columns) { call.columns = columns; return builder; },
        eq(column, value) { call.filters.push(['eq', column, value]); return builder; },
        in(column, values) { call.filters.push(['in', column, [...values]]); return builder; },
        order(column, opts = {}) { call.order.push([column, opts.ascending !== false ? 'asc' : 'desc']); return builder; },
        then(resolve, reject) {
          calls.push(call);
          return Promise.resolve().then(() => respond(call)).then(resolve, reject);
        }
      };
      return builder;
    },
    rpc(name) { throw new Error(`unexpected rpc ${name}: the results data layer is read-only`); }
  };
  return client;
}

// A promise that the test resolves later (to order concurrent responses).
export function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// Error shapes returned by supabase-js / PostgREST.
export const ERRORS = {
  missingTable: { code: 'PGRST205', message: "Could not find the table 'public.match_result_games' in the schema cache", details: null, hint: null },
  missingRelation: { code: '42P01', message: 'relation "public.result_player_lines" does not exist' },
  missingColumn: { code: '42703', message: 'column match_result_submissions.created_via does not exist' },
  permission: { code: '42501', message: 'permission denied for table match_result_submissions' },
  network: { code: '', message: 'TypeError: Failed to fetch', details: '', hint: '' },
  jwt: { code: 'PGRST301', message: 'JWT expired' }
};
