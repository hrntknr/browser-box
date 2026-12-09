// Checkout/release passkey API. On checkout the box installs the
// credential in a virtual authenticator on its own per-target CDP
// sessions and writes the signature counter back through the store
// whenever a WebAuthn.credentialAsserted event moves it; release (or
// lease expiry) only removes the authenticator. Keys and store auth
// live in memory only.

import { randomUUID } from "node:crypto";
import { createSsmStore } from "./stores/ssm.mjs";

const LEASE_TTL_MS = 15 * 60 * 1000;

const AUTHENTICATOR_OPTIONS = {
  protocol: "ctap2",
  transport: "internal",
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: true,
  automaticPresenceSimulation: true,
};

const toB64 = (s) => Buffer.from(s, "base64url").toString("base64");

export function createPasskey({ targets, log }) {
  const leases = new Map();

  function leaseView(lease) {
    return {
      leaseId: lease.id,
      store: lease.holder.store.meta,
      rpId: lease.credential.rpId,
      credentialId: lease.credential.credentialId,
      signCount: lease.live,
      authenticators: lease.applied.size,
      checkedOutAt: new Date(lease.createdAt).toISOString(),
      expiresAt: new Date(lease.expiresAt).toISOString(),
      expired: Date.now() > lease.expiresAt,
      ...(lease.storeError ? { storeError: lease.storeError } : {}),
    };
  }

  async function persistSignCount(lease, n) {
    if (n > lease.live) lease.live = n;
    if (n <= lease.persisted) return;
    try {
      await lease.holder.store.setSignCount(lease.credential.credentialId, n);
      lease.persisted = n;
      lease.storeError = null;
    } catch (e) {
      lease.storeError = e.message;
      log("passkey: signCount sync failed:", e.message);
    }
  }

  async function applyToTargetForLease(lease, t) {
    if (lease.ended || lease.applied.has(t) || !t.cdp) return;
    await t.cdp.send("WebAuthn.enable");
    const { authenticatorId } = await t.cdp.send(
      "WebAuthn.addVirtualAuthenticator",
      { options: AUTHENTICATOR_OPTIONS },
    );
    try {
      await t.cdp.send("WebAuthn.addCredential", {
        authenticatorId,
        credential: {
          credentialId: toB64(lease.credential.credentialId),
          isResidentCredential: true,
          privateKey: toB64(lease.credential.privateKey),
          rpId: lease.credential.rpId,
          ...(lease.credential.userHandle
            ? { userHandle: toB64(lease.credential.userHandle) }
            : {}),
          signCount: lease.live,
        },
      });
    } catch (e) {
      try {
        await t.cdp.send("WebAuthn.removeVirtualAuthenticator", {
          authenticatorId,
        });
      } catch {}
      throw e;
    }
    lease.applied.set(t, authenticatorId);
    log("passkey: virtual authenticator applied to a target");
  }

  async function finalSync(lease, t, authenticatorId) {
    try {
      const { credentials } = await t.cdp.send("WebAuthn.getCredentials", {
        authenticatorId,
      });
      for (const got of credentials || []) {
        if (
          got.credentialId === toB64(lease.credential.credentialId) &&
          typeof got.signCount === "number"
        )
          await persistSignCount(lease, got.signCount);
      }
    } catch {}
  }

  async function endLease(lease) {
    if (lease.ended) return;
    lease.ended = true;
    clearTimeout(lease.timer);
    leases.delete(lease.id);
    for (const [t, authenticatorId] of lease.applied) {
      await finalSync(lease, t, authenticatorId);
      try {
        await t.cdp.send("WebAuthn.removeVirtualAuthenticator", {
          authenticatorId,
        });
      } catch {}
    }
    lease.applied.clear();
    if (--lease.holder.refs <= 0) lease.holder.store.dispose?.();
    log("passkey lease ended:", lease.id);
  }

  return {
    async attach(t) {
      for (const lease of leases.values()) {
        try {
          await applyToTargetForLease(lease, t);
        } catch (e) {
          log("passkey apply failed:", e.message);
        }
      }
    },
    detach(t) {
      for (const lease of leases.values()) lease.applied.delete(t);
    },
    event(t, method, params) {
      if (method !== "WebAuthn.credentialAsserted") return;
      const got = params?.credential;
      if (!got || typeof got.signCount !== "number") return;
      for (const lease of leases.values()) {
        if (!lease.applied.has(t)) continue;
        if (got.credentialId !== toB64(lease.credential.credentialId)) continue;
        log("passkey: assertion observed, signCount", got.signCount);
        persistSignCount(lease, got.signCount).catch(() => {});
      }
    },
    registerRoutes(app) {
      app.post("/bb/passkey/checkout", async (c) => {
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
          if (
            !body.store ||
            typeof body.store !== "object" ||
            Array.isArray(body.store)
          )
            throw new Error("store descriptor required");
          if (body.store.type != null && body.store.type !== "ssm")
            throw new Error(`unknown store type: ${body.store.type}`);
          store = createSsmStore(body.store);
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
        const now = Date.now();
        const holder = { store, refs: data.credentials.length };
        const created = data.credentials.map((credential) => {
          const lease = {
            id: randomUUID(),
            holder,
            credential,
            live: credential.signCount,
            persisted: credential.signCount,
            applied: new Map(),
            storeError: null,
            ended: false,
            createdAt: now,
            expiresAt: now + LEASE_TTL_MS,
            timer: null,
          };
          lease.timer = setTimeout(() => {
            endLease(lease).catch(() => {});
          }, LEASE_TTL_MS);
          lease.timer.unref?.();
          leases.set(lease.id, lease);
          return lease;
        });
        for (const lease of created)
          for (const t of targets.values()) {
            try {
              await applyToTargetForLease(lease, t);
            } catch (e) {
              log("passkey apply failed:", e.message);
            }
          }
        log("passkey checkout:", store.type, created.length, "lease(s)");
        const payload = created.map((lease) => ({
          leaseId: lease.id,
          credential: {
            id: lease.credential.credentialId,
            credentialId: lease.credential.credentialId,
            rpId: lease.credential.rpId,
            ...(lease.credential.userHandle
              ? { userHandle: lease.credential.userHandle }
              : {}),
            signCount: lease.live,
          },
          expiresAt: new Date(lease.expiresAt).toISOString(),
        }));
        if (payload.length === 1) return c.json(payload[0], 201);
        return c.json({ leases: payload }, 201);
      });

      app.post("/bb/passkey/checkout/:leaseId/release", async (c) => {
        const lease = leases.get(c.req.param("leaseId"));
        if (!lease) return c.json({ error: "unknown lease" }, 404);
        await endLease(lease);
        return c.body(null, 204);
      });

      app.get("/bb/passkey", (c) =>
        c.json({ leases: [...leases.values()].map(leaseView) }),
      );
    },
  };
}
