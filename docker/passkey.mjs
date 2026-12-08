// CDP virtual authenticator holding passkey credentials supplied by the
// caller through the control API. Keys live in memory only: nothing about
// the configuration is written to the state file, so a restart drops the
// authenticator and the caller is expected to PUT it again.

const toB64 = (s) => Buffer.from(s, "base64url").toString("base64");

export function initPasskey({ control, log, targets }) {
  let current = null;
  const sessions = new Map();
  const signCounts = new Map();
  let gen = 0;

  const active = () => (current && current.enabled ? current : null);

  function view() {
    if (!current)
      return { enabled: false, isUserVerified: true, credentials: [] };
    return {
      enabled: !!current.enabled,
      isUserVerified: current.isUserVerified !== false,
      credentials: current.credentials.map((cred) => ({
        rpId: cred.rpId,
        credentialId: cred.credentialId,
        ...(cred.userHandle ? { userHandle: cred.userHandle } : {}),
        signCount:
          signCounts.get(toB64(cred.credentialId)) ?? cred.signCount ?? 0,
      })),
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
      const p = active();
      if (!p) {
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
            isUserVerified: p.isUserVerified !== false,
            automaticPresenceSimulation: true,
          },
        },
      );
      try {
        for (const cred of p.credentials) {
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
    if (body.credentials !== undefined && !Array.isArray(body.credentials))
      return c.json({ error: "credentials must be an array" }, 400);
    const credentials = [];
    for (const cred of body.credentials ?? []) {
      const credentialId = cred?.credentialId ?? cred?.id;
      if (
        !cred ||
        typeof cred.rpId !== "string" || !cred.rpId ||
        typeof credentialId !== "string" || !credentialId ||
        typeof cred.privateKey !== "string" || !cred.privateKey
      )
        return c.json(
          { error: "each credential needs rpId, credentialId and privateKey" },
          400,
        );
      if (
        cred.signCount !== undefined &&
        (typeof cred.signCount !== "number" || cred.signCount < 0)
      )
        return c.json({ error: "signCount must be a non-negative number" }, 400);
      credentials.push({
        rpId: cred.rpId,
        credentialId,
        privateKey: cred.privateKey,
        ...(typeof cred.userHandle === "string" && cred.userHandle
          ? { userHandle: cred.userHandle }
          : {}),
        signCount: cred.signCount || 0,
      });
    }
    current = {
      enabled: body.enabled === true,
      isUserVerified: body.isUserVerified !== false,
      credentials,
    };
    gen++;
    log("passkey config updated:", credentials.length, "credential(s)");
    await reapplyAll();
    return c.json(view());
  });

  control.delete("/bb/passkey", async (c) => {
    current = null;
    gen++;
    signCounts.clear();
    for (const t of targets.values()) await removeFromTarget(t);
    log("passkey config removed");
    return c.body(null, 204);
  });

  // Counters are read back while sessions are alive so a target reconnect
  // does not roll one back; they are kept in memory only.
  setInterval(() => {
    refreshSignCounts().catch(() => {});
  }, 10000);

  return {
    applyToTarget,
    forgetTarget: (t) => sessions.delete(t),
  };
}
