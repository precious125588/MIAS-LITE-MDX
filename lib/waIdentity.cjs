'use strict';
// WhatsApp login identity for Android-linked sessions.
//
// The bot logs in with the ANDROID identity by default, the same as
// WA_ANDROID_UA=android, without anyone having to set the variable. Setting
// WA_ANDROID_UA=macos in the host's variables still overrides this.
// scripts/android-companion-patch.cjs reads the value.
const DEFAULT_WA_ANDROID_UA = 'android';

function applyWaIdentityDefault(env = process.env) {
  const current = String(env.WA_ANDROID_UA || '').trim().toLowerCase();
  if (current !== 'android' && current !== 'macos') env.WA_ANDROID_UA = DEFAULT_WA_ANDROID_UA;
  return env.WA_ANDROID_UA;
}

applyWaIdentityDefault();

module.exports = { applyWaIdentityDefault, DEFAULT_WA_ANDROID_UA };
