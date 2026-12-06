// =============================================================================
// Module resolve hook for Node tests (docs/CHANGE_PLAN.md — PR1)
//
// config.js imports the Supabase SDK from a CDN URL:
//   import { createClient } from 'https://esm.sh/@supabase/supabase-js@2?bundle';
// Node cannot load https: specifiers, which is why api.js was untestable.
// This hook redirects any remote import to a local stub so the module graph
// loads offline. Tests then inject a fake client with setDbForTests(), so the
// stub is never actually used for queries.
// =============================================================================

export async function resolve(specifier, context, nextResolve) {
  if (/^https?:\/\//.test(specifier)) {
    return {
      url: new URL('./cdn-client-stub.mjs', import.meta.url).href,
      shortCircuit: true
    };
  }
  return nextResolve(specifier, context);
}
