'use strict';
// WhatsApp login identity for Android-linked sessions.
//
// The pairing site (MIAS-LITE-MDX-SESSION) links every device with the MACOS
// UserAgent. Logging in later with a different UserAgent looks to WhatsApp like
// the device changed identity, which can get it dropped (logout 401). So the bot
// logs in with MACOS by default, the same as WA_ANDROID_UA=macos, without anyone
// having to set the variable. Setting WA_ANDROID_UA in the host's variables still
// overrides this. scripts/android-companion-patch.cjs reads the value.
const DEFAULT_WA_ANDROID_UA = 'macos';

function applyWaIdentityDefault(env = process.env) {
  const current = String(env.WA_ANDROID_UA || '').trim().toLowerCase();
  if (current !== 'android' && current !== 'macos') env.WA_ANDROID_UA = DEFAULT_WA_ANDROID_UA;
  return env.WA_ANDROID_UA;
}

applyWaIdentityDefault();

module.exports = { applyWaIdentityDefault, DEFAULT_WA_ANDROID_UA };
