export async function signature(value: string, secret: string) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const result = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(value)));
  return Array.from(result, byte => byte.toString(16).padStart(2, "0")).join("");
}

export function sessionPayload(id: string, expires: string, cookieName: string) {
  const payload = id + "." + expires;
  return cookieName === "loopp" ? payload : cookieName + ":" + payload;
}

export async function authenticatedSession(request: Request, secret: string, cookieName = "loopp") {
  const prefix = cookieName + "=";
  const token = request.headers.get("Cookie")?.split(";").map(part => part.trim()).find(part => part.startsWith(prefix))?.slice(prefix.length);
  if (!secret || !token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [id, expires, mac] = parts;
  if (!/^[a-f0-9-]{36}$/.test(id) || !/^\d+$/.test(expires) || Number(expires) < Date.now()) return null;
  return (await signature(sessionPayload(id, expires, cookieName), secret)) === mac ? { id, expiresAt: Number(expires) } : null;
}

export async function session(request: Request, secret: string, cookieName?: string) {
  return (await authenticatedSession(request, secret, cookieName))?.id ?? null;
}

// Credential requests are deliberately small. The header is only an early
// rejection hint; the stream itself is authoritative.
export async function readCredentialBytes(request: Request, limit: number): Promise<Uint8Array | null> {
  const body = request.body;
  if (Number(request.headers.get("Content-Length")) > limit) {
    if (body) void body.cancel().catch(() => {});
    return null;
  }
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const bytes = new Uint8Array(limit);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, length);
      if (value.byteLength > limit - length) {
        void reader.cancel().catch(() => {});
        return null;
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}
