// Browser side of passkeys: the server sends WebAuthn options as JSON with base64url fields;
// the browser API wants ArrayBuffers, and the answer goes back as JSON again.

const b64ToBuf = (s: string): ArrayBuffer => {
  const b64 = s
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(s.length / 4) * 4, "=");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
};

const bufToB64 = (buf: ArrayBuffer | null | undefined): string => {
  if (!buf) return "";
  let bin = "";
  for (const b of new Uint8Array(buf)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

/** Passkeys need a secure context (HTTPS, or localhost) and a browser that supports them. */
export const passkeysAvailable = () => typeof window !== "undefined" && window.isSecureContext && !!window.PublicKeyCredential;

type Json = Record<string, unknown>;

export async function createPasskey(options: Json): Promise<Json> {
  const o = options as { challenge: string; user: { id: string }; excludeCredentials?: { id: string }[] } & Json;
  const cred = (await navigator.credentials.create({
    publicKey: {
      ...(o as unknown as PublicKeyCredentialCreationOptions),
      challenge: b64ToBuf(o.challenge),
      user: { ...(o.user as unknown as PublicKeyCredentialUserEntity), id: b64ToBuf(o.user.id) },
      excludeCredentials: (o.excludeCredentials ?? []).map((c) => ({
        ...(c as unknown as PublicKeyCredentialDescriptor),
        id: b64ToBuf(c.id),
      })),
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("no passkey was created");
  const r = cred.response as AuthenticatorAttestationResponse;
  return {
    id: cred.id,
    rawId: bufToB64(cred.rawId),
    type: cred.type,
    response: {
      clientDataJSON: bufToB64(r.clientDataJSON),
      attestationObject: bufToB64(r.attestationObject),
      transports: r.getTransports?.() ?? [],
    },
    clientExtensionResults: cred.getClientExtensionResults?.() ?? {},
  };
}

export async function getPasskey(options: Json): Promise<Json> {
  const o = options as { challenge: string; allowCredentials?: { id: string }[] } & Json;
  const cred = (await navigator.credentials.get({
    publicKey: {
      ...(o as unknown as PublicKeyCredentialRequestOptions),
      challenge: b64ToBuf(o.challenge),
      allowCredentials: (o.allowCredentials ?? []).map((c) => ({ ...(c as unknown as PublicKeyCredentialDescriptor), id: b64ToBuf(c.id) })),
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("no passkey was used");
  const r = cred.response as AuthenticatorAssertionResponse;
  return {
    id: cred.id,
    rawId: bufToB64(cred.rawId),
    type: cred.type,
    response: {
      clientDataJSON: bufToB64(r.clientDataJSON),
      authenticatorData: bufToB64(r.authenticatorData),
      signature: bufToB64(r.signature),
      userHandle: r.userHandle ? bufToB64(r.userHandle) : null,
    },
    clientExtensionResults: cred.getClientExtensionResults?.() ?? {},
  };
}
