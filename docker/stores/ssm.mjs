import {
  SSMClient,
  GetParameterCommand,
  PutParameterCommand,
} from "@aws-sdk/client-ssm";
import { normalizeCredentials } from "./common.mjs";

export function createSsmStore({ ref, auth }, deps = {}) {
  if (!ref || typeof ref.parameter !== "string" || !ref.parameter)
    throw new Error("ssm store needs ref.parameter");
  if (typeof ref.region !== "string" || !ref.region)
    throw new Error("ssm store needs ref.region");
  if (
    !auth ||
    typeof auth.accessKeyId !== "string" || !auth.accessKeyId ||
    typeof auth.secretAccessKey !== "string" || !auth.secretAccessKey ||
    typeof auth.sessionToken !== "string" || !auth.sessionToken
  )
    throw new Error(
      "ssm store needs auth.accessKeyId, auth.secretAccessKey and auth.sessionToken",
    );
  const client =
    deps.client ??
    new SSMClient({
      region: ref.region,
      credentials: {
        accessKeyId: auth.accessKeyId,
        secretAccessKey: auth.secretAccessKey,
        sessionToken: auth.sessionToken,
      },
    });
  let paramType = null;

  async function readRaw() {
    const out = await client.send(
      new GetParameterCommand({ Name: ref.parameter, WithDecryption: true }),
    );
    paramType = out.Parameter?.Type ?? paramType;
    return JSON.parse(out.Parameter.Value);
  }

  return {
    type: "ssm",
    meta: { type: "ssm", parameter: ref.parameter, region: ref.region },
    async get() {
      return { credentials: normalizeCredentials(await readRaw()) };
    },
    async setSignCount(credentialId, n) {
      const raw = await readRaw();
      const list = Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.credentials)
          ? raw.credentials
          : [raw];
      let found = false;
      for (const entry of list) {
        if (
          entry &&
          (entry.credentialId === credentialId || entry.id === credentialId)
        ) {
          entry.signCount = n;
          found = true;
        }
      }
      if (!found) throw new Error("credential not found in the parameter");
      await client.send(
        new PutParameterCommand({
          Name: ref.parameter,
          Value: JSON.stringify(raw),
          Type: paramType ?? "SecureString",
          Overwrite: true,
        }),
      );
    },
    dispose() {
      client.destroy?.();
    },
  };
}
