import { normalizeCredentials } from "./common.mjs";

export function createInlineStore({ ref }) {
  const credentials = normalizeCredentials(ref);
  return {
    type: "inline",
    meta: { type: "inline" },
    async get() {
      return { credentials: credentials.map((cred) => ({ ...cred })) };
    },
    async setSignCount(credentialId, n) {
      const cred = credentials.find((c) => c.credentialId === credentialId);
      if (cred) cred.signCount = n;
    },
  };
}
