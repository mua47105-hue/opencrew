import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "crypto"

function deriveKey(masterKey: string): Buffer {
  // Accept 64-char hex or derive 32-byte key deterministically via HMAC-SHA256
  if (/^[0-9a-fA-F]{64}$/.test(masterKey)) {
    return Buffer.from(masterKey, "hex")
  }
  return createHmac("sha256", "opencrew-master-kdf-v1").update(masterKey).digest()
}

export function encryptSecret(plaintext: string, masterKey: string): string {
  if (!plaintext) return ""
  const key = deriveKey(masterKey)
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`
}

export function decryptSecret(blob: string, masterKey: string): string {
  if (!blob) return ""
  const parts = blob.split(":")
  if (parts.length !== 3) {
    throw new Error("Invalid encrypted secret format")
  }
  const [ivB64, tagB64, dataB64] = parts
  const key = deriveKey(masterKey)
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"))
  decipher.setAuthTag(Buffer.from(tagB64, "base64"))
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64")),
    decipher.final(),
  ])
  return decrypted.toString("utf8")
}

export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8")
  const bufB = Buffer.from(b, "utf8")
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export function signSessionToken(password: string, masterKey: string): string {
  const payload = "opencrew-session-v2"
  const sig = createHmac("sha256", deriveKey(masterKey + ":" + password))
    .update(payload)
    .digest("hex")
  return `${payload}.${sig}`
}

export function verifySessionToken(token: string | null | undefined, password: string, masterKey: string): boolean {
  if (!token) return false
  const expected = signSessionToken(password, masterKey)
  return safeEqual(token, expected)
}

export function parseCookie(header: string | null, name: string): string | null {
  if (!header) return null
  for (const part of header.split(";")) {
    const idx = part.indexOf("=")
    if (idx === -1) continue
    const k = part.slice(0, idx).trim()
    if (k === name) return decodeURIComponent(part.slice(idx + 1).trim())
  }
  return null
}
