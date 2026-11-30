// Browser-local UI preferences for the learning client. Like the phone's
// settings.js these describe this device, not the memory asset, so they stay
// out of the snapshot and out of export/import.
const KEY = "nk-learn-settings";

const DEFAULTS = Object.freeze({
  autoPlayAudio: true,
  activeDeckId: null,
});

export function getLocalSettings() {
  try {
    const stored = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? "null");
    return { ...DEFAULTS, ...(stored && typeof stored === "object" ? stored : {}) };
  } catch (error) {
    return { ...DEFAULTS };
  }
}

export function saveLocalSettings(patch) {
  const next = { ...getLocalSettings(), ...patch };
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(next));
  } catch (error) {
    // Private mode / quota: preferences simply do not persist.
  }
  return next;
}
