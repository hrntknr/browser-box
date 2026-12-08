import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from "@aws-sdk/client-secrets-manager";

// CDP virtual authenticator holding passkey credentials whose private keys
// live in AWS (SSM Parameter Store, or Secrets Manager by ARN). Keys are
// fetched on apply and kept in memory only; state holds references and
// signCounts, never key material.

const toB64 = (s) => Buffer.from(s, "base64url").toString("base64");

export function initPasskey({ state, saveState, control, log, targets }) {
  if (state.passkey === undefined) state.passkey = null;

  const sessions = new Map();
  const secretCache = new Map();
  let gen = 0;

  const config = () =>
    state.passkey && state.passkey.enabled ? state.passkey : null;

  function view() {
    const p = state.passkey;
    if (!p) return { enabled: false, isUserVerified: true, credentials: [] };
    return {
      enabled: !!p.enabled,
      isUserVerified: p.isUserVerified !== false,
      credentials: (p.credentials || []).map((cred) => ({
        rpId: cred.rpId,
        credentialId: cred.credentialId,
        secretRef: cred.secretRef,
        ...(cred.userHandle ? { userHandle: cred.userHandle } : {}),
        signCount: cred.signCount || 0,
      })),
    };
  }

  async function fetchSecretValue(secretRef) {
    if (secretRef.includes(":secretsmanager:")) {
      const region = secretRef.split(":")[3];
      const sm = new SecretsManagerClient(region ? { region } : {});
      const r = await sm.send(new GetSecretValueCommand({ SecretId: secretRef }));
      if (!r.SecretString) throw new Error(`no string value at ${secretRef}`);
      return r.SecretString;
    }
    const region = secretRef.startsWith("arn:")
      ? secretRef.split(":")[3]
      : undefined;
    const ssm = new SSMClient(region ? { region } : {});
    const r = await ssm.send(
      new GetParameterCommand({ Name: secretRef, WithDecryption: true }),
    );
    return r.Parameter.Value;
  }

  // The stored value is either the PKCS8 key itself (base64/base64url) or
  // the auto-erp passkey JSON: [{ id, privateKey, rpId, userHandle }]
  function extractPrivateKey(raw, cred) {
    const v = String(raw).trim();
    try {
      const j = JSON.parse(v);
      const list = Array.isArray(j) ? j : [j];
      const withKey = list.filter(
        (e) => e && typeof e.privateKey === "string",
      );
      const entry =
        withKey.find((e) => e.id && toB64(e.id) === toB64(cred.credentialId)) ||
        withKey[0];
      if (entry) return toB64(entry.privateKey);
    } catch {}
    return toB64(v);
  }

  async function fetchPrivateKey(cred) {
    let raw = secretCache.get(cred.secretRef);
    if (raw === undefined) {
      raw = await fetchSecretValue(cred.secretRef);
      secretCache.set(cred.secretRef, raw);
    }
    return extractPrivateKey(raw, cred);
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
      const p = config();
      if (!p) {
        await removeFromTarget(t);
        return;
      }
      const s = sessions.get(t);
      if (s && s.gen === gen) return;
      if (s) await removeFromTarget(t);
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
              privateKey: await fetchPrivateKey(cred),
              rpId: cred.rpId,
              ...(cred.userHandle
                ? { userHandle: toB64(cred.userHandle) }
                : {}),
              signCount: cred.signCount || 0,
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

  async function syncSignCounts() {
    const p = state.passkey;
    if (!p) return;
    let changed = false;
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
        const cred = (p.credentials || []).find(
          (x) => toB64(x.credentialId) === got.credentialId,
        );
        if (
          cred &&
          typeof got.signCount === "number" &&
          got.signCount > (cred.signCount || 0)
        ) {
          cred.signCount = got.signCount;
          changed = true;
        }
      }
    }
    if (changed) saveState();
  }

  async function reapplyAll() {
    for (const t of targets.values()) {
      await removeFromTarget(t);
      await applyToTarget(t);
    }
  }

  control.get("/bb/passkey", (c) => c.json(view()));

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
    const prev = new Map(
      (state.passkey?.credentials || []).map((x) => [x.credentialId, x]),
    );
    const credentials = [];
    for (const cred of body.credentials ?? []) {
      if (
        !cred ||
        typeof cred.rpId !== "string" || !cred.rpId ||
        typeof cred.credentialId !== "string" || !cred.credentialId ||
        typeof cred.secretRef !== "string" || !cred.secretRef
      )
        return c.json(
          { error: "each credential needs rpId, credentialId and secretRef" },
          400,
        );
      credentials.push({
        rpId: cred.rpId,
        credentialId: cred.credentialId,
        secretRef: cred.secretRef,
        ...(typeof cred.userHandle === "string" && cred.userHandle
          ? { userHandle: cred.userHandle }
          : {}),
        signCount: prev.get(cred.credentialId)?.signCount || 0,
      });
    }
    state.passkey = {
      enabled: body.enabled === true,
      isUserVerified: body.isUserVerified !== false,
      credentials,
    };
    gen++;
    secretCache.clear();
    saveState();
    log("passkey config updated:", credentials.length, "credential(s)");
    await reapplyAll();
    return c.json(view());
  });

  control.delete("/bb/passkey", async (c) => {
    await syncSignCounts().catch(() => {});
    state.passkey = null;
    gen++;
    secretCache.clear();
    saveState();
    for (const t of targets.values()) await removeFromTarget(t);
    log("passkey config removed");
    return c.body(null, 204);
  });

  // The authenticator dies with its CDP session, so counters are read back
  // while sessions are alive rather than after a disconnect.
  setInterval(() => {
    syncSignCounts().catch(() => {});
  }, 10000);

  return {
    applyToTarget,
    forgetTarget: (t) => sessions.delete(t),
  };
}
