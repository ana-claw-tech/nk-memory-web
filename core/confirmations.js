export const ConfirmationStatus = Object.freeze({
  PENDING: "pending",
  APPROVED: "approved",
  CONSUMED: "consumed",
});

export const DEFAULT_CONFIRMATION_TTL_MS = 10 * 60 * 1000;

// Key-sorted serialization so the same input always yields the same hash,
// regardless of property order at the call site.
export function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const body = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(",");
    return `{${body}}`;
  }
  return JSON.stringify(value) ?? "null";
}

// The hash only covers the consent-relevant fields declared by the capability
// (confirmationFields). Telemetry-style parameters such as millisecondsTaken
// must not invalidate a user's approval.
export function hashConfirmationInput(confirmationFields = [], input = {}) {
  const picked = {};
  for (const field of confirmationFields) {
    if (input[field] !== undefined) {
      picked[field] = input[field];
    }
  }
  return fnv1a(stableStringify(picked));
}

// FNV-1a, non-cryptographic: the token system is protocol discipline inside a
// single local process, not a defense against an adversary forging hashes.
function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function isConfirmationExpired(confirmation, now) {
  return new Date(confirmation.expiresAt).getTime() <= now.getTime();
}
