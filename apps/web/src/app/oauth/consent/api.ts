// GoTrue consent API (Supabase Auth OAuth 2.1 server) through supabase-js, with the user's
// session from the cookie. Errors become exceptions; consent.ts maps them to a safe view.
import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';

import type { ConsentApi } from '@/lib/consent.ts';

export function gotrueConsentApi(client: SupabaseClient): ConsentApi {
  return {
    details: async (id) => {
      const { data, error } = await client.auth.oauth.getAuthorizationDetails(id);
      if (error) throw new Error('authorization details failed');
      return data;
    },
    decide: async (id, action) => {
      const { data, error } =
        action === 'approve'
          ? await client.auth.oauth.approveAuthorization(id, { skipBrowserRedirect: true })
          : await client.auth.oauth.denyAuthorization(id, { skipBrowserRedirect: true });
      if (error) throw new Error('consent decision failed');
      return data;
    },
  };
}
