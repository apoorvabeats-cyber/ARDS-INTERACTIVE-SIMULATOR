/* Critical Care Universe: beta login configuration.
   Paste your Supabase Project URL and the anon (public) key between the quotes, then save.
   Supabase dashboard > Project Settings > API.
   The anon key is MEANT to be public: what it can do is limited by Row Level Security.
   NEVER paste the service_role key here, or anywhere in this repository. */
window.CCU_AUTH_CONFIG = {
  supabaseUrl: "https://ruuvtmdabnmutxxqgfkj.supabase.co",     /* looks like https://abcdefghijkl.supabase.co */
  supabaseAnonKey: "sb_publishable_b3oDmLr0eUArcP5rsGoexQ_RTVlLf_o",    /* a long text that starts with eyJ... */
  adminFunction: "admin-beta",                         /* the name of the Edge Function that approves users */
  accessAdminFunction: "admin-access"                  /* the admin dashboard: beta programme, trials, subscriptions, payments */
  /* The access Edge Functions (get-entitlement, start-trial, heartbeat-trial, pause-trial, get-trial-status, admin-access) are deployed on this project, so the page calls them.
     To go back at once to the earlier approved-doctors-only rule, add a line named accessFunctions with the value false, and raise the ?v= of this file in index.html and admin/index.html. */
};
