/* Public Supabase client configuration for YourGym.
   Only the publishable key belongs here. Never put a service-role or secret key in the app. */
(() => {
  window.YG_SUPABASE_CONFIG = Object.freeze({
    projectRef: 'wohlasgoubikflszfjdd',
    url: 'https://wohlasgoubikflszfjdd.supabase.co',
    publishableKey: 'sb_publishable_L3JsVjCcWfmVEgjnzE_4AA_llMJH5Iz',
    desktopAuthCallback: 'your-gym://auth/callback',
    desktopPasswordResetCallback: 'yourgym://reset-password'
  });
})();
