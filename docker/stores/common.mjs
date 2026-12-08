function normalizeCredential(cred) {
  const credentialId = cred?.credentialId ?? cred?.id;
  if (
    !cred ||
    typeof cred !== "object" ||
    typeof cred.rpId !== "string" || !cred.rpId ||
    typeof credentialId !== "string" || !credentialId ||
    typeof cred.privateKey !== "string" || !cred.privateKey
  )
    throw new Error("each credential needs rpId, credentialId and privateKey");
  if (
    cred.signCount !== undefined &&
    cred.signCount !== null &&
    (typeof cred.signCount !== "number" || cred.signCount < 0)
  )
    throw new Error("signCount must be a non-negative number");
  return {
    rpId: cred.rpId,
    credentialId,
    privateKey: cred.privateKey,
    ...(typeof cred.userHandle === "string" && cred.userHandle
      ? { userHandle: cred.userHandle }
      : {}),
    signCount: cred.signCount ?? 1,
  };
}

export function normalizeCredentials(raw) {
  let list;
  if (Array.isArray(raw)) list = raw;
  else if (raw && typeof raw === "object" && Array.isArray(raw.credentials))
    list = raw.credentials;
  else if (raw && typeof raw === "object") list = [raw];
  else throw new Error("credential data must be an object or an array");
  return list.map(normalizeCredential);
}
