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
