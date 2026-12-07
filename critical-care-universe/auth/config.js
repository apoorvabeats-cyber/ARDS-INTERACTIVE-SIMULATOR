/* Critical Care Universe: beta login configuration.
   Paste your Supabase Project URL and the anon (public) key between the quotes, then save.
   Supabase dashboard > Project Settings > API.
   The anon key is MEANT to be public: what it can do is limited by Row Level Security.
   NEVER paste the service_role key here, or anywhere in this repository. */
window.CCU_AUTH_CONFIG = {
  supabaseUrl: "https://ruuvtmdabnmutxxqgfkj.supabase.co",     /* looks like https://abcdefghijkl.supabase.co */
  supabaseAnonKey: "sb_publishable_b3oDmLr0eUArcP5rsGoexQ_RTVlLf_o",    /* a long text that starts with eyJ... */
  adminFunction: "admin-beta",                         /* the name of the Edge Function that approves users */
  accessAdminFunction: "admin-access",                 /* the admin dashboard: beta programme, trials, subscriptions, payments */
  /* The access Edge Functions (get-entitlement, trial, payments) are NOT deployed on this project yet. While this is false the page does not call them at all
     and uses the earlier rule (an approved beta account enters). Remove this line, or set it to true, in the SAME change that deploys those functions. */
  accessFunctions: false
};
