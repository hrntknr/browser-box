// Checkout/release passkey API. A virtual authenticator only serves
// the CDP session that created it, so the box cannot hold one on a
// driver's behalf: instead a driving client checks a credential out of
// a store, installs it in an authenticator on its own session, and
// releases the lease with the final signature counter, which is
// written back through the store. Keys and store auth live in memory
// only: nothing is written to the state file.

import { randomUUID } from "node:crypto";
import { createStore } from "./stores/registry.mjs";

const LEASE_TTL_MS = 15 * 60 * 1000;

export function initPasskey({ control, log }) {
  const leases = new Map();

  function leaseView(lease) {
    return {
      leaseId: lease.id,
      store: lease.holder.store.meta,
      rpId: lease.credential.rpId,
      credentialId: lease.credential.credentialId,
      signCount: lease.credential.signCount,
      checkedOutAt: new Date(lease.createdAt).toISOString(),
      expiresAt: new Date(lease.expiresAt).toISOString(),
      expired: Date.now() > lease.expiresAt,
    };
  }

  control.post("/bb/passkey/checkout", async (c) => {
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
    const now = Date.now();
    const holder = { store, refs: data.credentials.length };
    const payload = data.credentials.map((credential) => {
      const lease = {
        id: randomUUID(),
        holder,
        credential,
        createdAt: now,
        expiresAt: now + LEASE_TTL_MS,
      };
      leases.set(lease.id, lease);
      return {
        leaseId: lease.id,
        credential: {
          id: credential.credentialId,
          credentialId: credential.credentialId,
          privateKey: credential.privateKey,
          rpId: credential.rpId,
          ...(credential.userHandle
            ? { userHandle: credential.userHandle }
            : {}),
          signCount: credential.signCount,
        },
        expiresAt: new Date(lease.expiresAt).toISOString(),
      };
    });
    log("passkey checkout:", store.type, payload.length, "lease(s)");
    if (payload.length === 1) return c.json(payload[0], 201);
    return c.json({ leases: payload }, 201);
  });

  control.post("/bb/passkey/checkout/:leaseId/release", async (c) => {
    const lease = leases.get(c.req.param("leaseId"));
    if (!lease) return c.json({ error: "unknown lease" }, 404);
    let body = {};
    try {
      body = await c.req.json();
    } catch {}
    if (body && body.signCount !== undefined) {
      if (typeof body.signCount !== "number" || body.signCount < 0)
        return c.json({ error: "signCount must be a non-negative number" }, 400);
      if (body.signCount > lease.credential.signCount) {
        try {
          await lease.holder.store.setSignCount(
            lease.credential.credentialId,
            body.signCount,
          );
        } catch (e) {
          return c.json(
            { error: `store setSignCount failed: ${e.message}` },
            502,
          );
        }
      }
    }
    leases.delete(lease.id);
    if (--lease.holder.refs <= 0) lease.holder.store.dispose?.();
    log("passkey release:", lease.id);
    return c.body(null, 204);
  });

  control.get("/bb/passkey", (c) =>
    c.json({ leases: [...leases.values()].map(leaseView) }),
  );
}
