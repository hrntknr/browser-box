// CDP virtual authenticator backed by a credential store. A session is
// started by PUT /bb/passkey with a store descriptor ({type, ref, auth});
// the box fetches the credentials from the store, installs them in every
// tab and writes signature counters back through the store. Keys and
// store auth live in memory only: nothing is written to the state file,
// so a restart drops the session and the caller is expected to PUT again.

import { createStore } from "./stores/registry.mjs";

const toB64 = (s) => Buffer.from(s, "base64url").toString("base64");

const AUTH_ERROR = /ExpiredToken|InvalidClientTokenId|AuthFailure|UnrecognizedClient/;

export function initPasskey({ control, log, targets }) {
  let session = null;
  const sessions = new Map();
  const signCounts = new Map();
  const persisted = new Map();
  let gen = 0;

  function view() {
    if (!session) return { active: false, credentials: [] };
    return {
      active: true,
      store: session.store.meta,
      isUserVerified: session.isUserVerified,
      credentials: session.credentials.map((cred) => ({
        rpId: cred.rpId,
        credentialId: cred.credentialId,
        ...(cred.userHandle ? { userHandle: cred.userHandle } : {}),
        signCount:
          signCounts.get(toB64(cred.credentialId)) ??
          persisted.get(cred.credentialId) ??
          cred.signCount ??
          0,
      })),
      ...(session.storeError ? { storeError: session.storeError } : {}),
      ...(session.authExpired ? { authExpired: true } : {}),
    };
  }

  async function refreshSignCounts() {
    for (const [t, s] of sessions) {
      let credentials;
      try {
        ({ credentials } = await t.cdp.send("WebAuthn.getCredentials", {
          authenticatorId: s.authenticatorId,
        }));
      } catch {
        continue;
      }
      for (const got of credentials || []) {
        if (typeof got.signCount === "number")
          signCounts.set(got.credentialId, got.signCount);
      }
    }
  }

  async function syncCounters() {
    if (!session) return;
    await refreshSignCounts();
    for (const cred of session.credentials) {
      const live = signCounts.get(toB64(cred.credentialId));
      const base = Math.max(persisted.get(cred.credentialId) ?? 0, cred.signCount ?? 0);
      if (typeof live !== "number" || live <= base) continue;
      try {
        await session.store.setSignCount(cred.credentialId, live);
        persisted.set(cred.credentialId, live);
        session.storeError = null;
        session.authExpired = false;
      } catch (e) {
        session.storeError = e.message;
        session.authExpired =
          AUTH_ERROR.test(e.name || "") || AUTH_ERROR.test(e.message || "");
        log("passkey: signCount sync failed:", e.message);
      }
    }
  }

  async function removeFromTarget(t) {
    const s = sessions.get(t);
    if (!s) return;
    sessions.delete(t);
    try {
      await t.cdp.send("WebAuthn.removeVirtualAuthenticator", {
        authenticatorId: s.authenticatorId,
      });
    } catch {}
  }

  async function applyToTarget(t) {
    try {
      if (!session) {
        await removeFromTarget(t);
        return;
      }
      const s = sessions.get(t);
      if (s && s.gen === gen) return;
      if (s) {
        await refreshSignCounts();
        await removeFromTarget(t);
      }
      if (!t.cdp) return;
      await t.cdp.send("WebAuthn.enable");
      const { authenticatorId } = await t.cdp.send(
        "WebAuthn.addVirtualAuthenticator",
        {
          options: {
            protocol: "ctap2",
            transport: "internal",
            hasResidentKey: true,
            hasUserVerification: true,
            isUserVerified: session.isUserVerified,
            automaticPresenceSimulation: true,
          },
        },
      );
      try {
        for (const cred of session.credentials) {
          await t.cdp.send("WebAuthn.addCredential", {
            authenticatorId,
            credential: {
              credentialId: toB64(cred.credentialId),
              isResidentCredential: true,
              privateKey: toB64(cred.privateKey),
              rpId: cred.rpId,
              ...(cred.userHandle
                ? { userHandle: toB64(cred.userHandle) }
                : {}),
              signCount: Math.max(
                cred.signCount || 0,
                persisted.get(cred.credentialId) || 0,
                signCounts.get(toB64(cred.credentialId)) || 0,
              ),
            },
          });
        }
      } catch (e) {
        try {
          await t.cdp.send("WebAuthn.removeVirtualAuthenticator", {
            authenticatorId,
          });
        } catch {}
        throw e;
      }
      sessions.set(t, { authenticatorId, gen });
      log("passkey: virtual authenticator applied to a target");
    } catch (e) {
      log("passkey apply failed:", e.message);
    }
  }

  async function reapplyAll() {
    for (const t of targets.values()) {
      await removeFromTarget(t);
      await applyToTarget(t);
    }
  }

  async function endSession() {
    if (!session) return;
    await syncCounters().catch(() => {});
    const old = session;
    session = null;
    gen++;
    for (const t of targets.values()) await removeFromTarget(t);
    signCounts.clear();
    persisted.clear();
    old.store.dispose?.();
  }

  control.get("/bb/passkey", async (c) => {
    await refreshSignCounts();
    return c.json(view());
  });

  control.put("/bb/passkey", async (c) => {
    let body;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "JSON body required" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body))
      return c.json({ error: "JSON object body required" }, 400);
    let store;
    try {
      store = createStore(body.store);
    } catch (e) {
      return c.json({ error: e.message }, 400);
    }
    let data;
    try {
      data = await store.get();
    } catch (e) {
      store.dispose?.();
      return c.json({ error: `store get failed: ${e.message}` }, 502);
    }
    if (!data.credentials.length) {
      store.dispose?.();
      return c.json({ error: "store returned no credentials" }, 400);
    }
    await endSession();
    session = {
      store,
      credentials: data.credentials,
      isUserVerified: body.isUserVerified !== false,
      storeError: null,
      authExpired: false,
    };
    for (const cred of data.credentials)
      persisted.set(cred.credentialId, cred.signCount || 0);
    gen++;
    log(
      "passkey session started:",
      store.type,
      data.credentials.length,
      "credential(s)",
    );
    await reapplyAll();
    return c.json(view());
  });

  control.delete("/bb/passkey", async (c) => {
    await endSession();
    log("passkey session removed");
    return c.body(null, 204);
  });

  setInterval(() => {
    syncCounters().catch(() => {});
  }, 10000);

  return {
    applyToTarget,
    forgetTarget: (t) => sessions.delete(t),
  };
}
