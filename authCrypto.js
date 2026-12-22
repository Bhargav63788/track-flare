/**
 * Web Crypto Authentication Utilities (Cloudflare Workers Native)
 *
 * Uses PBKDF2-SHA256 (100,000 iterations — Cloudflare Workers Web Crypto max)
 * because native Argon2id binaries are unavailable in the Workers isolate runtime.
 * All OTP, session, and password-reset tokens use SHA-256 hashes (never plaintext).
 */

const textEncoder = new TextEncoder();

export const PBKDF2_ITERATIONS = 100000;
const SALT_BYTES = 16;
const HASH_BYTES = 32;

function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function timingSafeEqual(a, b) {
  const bytesA = typeof a === "string" ? textEncoder.encode(a) : a;
  const bytesB = typeof b === "string" ? textEncoder.encode(b) : b;
  const maxLen = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < maxLen; i++) {
    const x = i < bytesA.length ? bytesA[i] : 0;
    const y = i < bytesB.length ? bytesB[i] : 0;
    diff |= x ^ y;
  }
  return diff === 0;
}

export function generateId(prefix = "id") {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `${prefix}_${bytesToHex(bytes)}`;
}

export function generateSecureToken(byteLength = 32) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

/**
 * Generates a cryptographically secure 6-digit numeric OTP without modulo bias.
 */
export function generateOtpCode(digits = 6) {
  const max = Math.pow(10, digits);
  const limit = Math.floor(0x100000000 / max) * max;
  const buf = new Uint32Array(1);
  let val;
  do {
    crypto.getRandomValues(buf);
    val = buf[0];
  } while (val >= limit);
  return String(val % max).padStart(digits, "0");
}

export async function sha256Hex(input) {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(String(input)));
  return bytesToHex(new Uint8Array(digest));
}

export async function hashOtp(challengeId, channel, otp, secretPepper = "") {
  const material = `otp:v1:${challengeId}:${channel}:${String(otp).trim()}:${secretPepper}`;
  return sha256Hex(material);
}

export async function hashSessionToken(token, secretPepper = "") {
  const material = secretPepper ? `sess:v1:${token}:${secretPepper}` : token;
  return sha256Hex(material);
}

export async function hashResetToken(token, secretPepper = "") {
  const material = secretPepper ? `rst:v1:${token}:${secretPepper}` : token;
  return sha256Hex(material);
}

export async function hashPassword(password) {
  const salt = new Uint8Array(SALT_BYTES);
  crypto.getRandomValues(salt);

  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(String(password)),
    { name: "PBKDF2" },
    false,
    ["deriveBits"]
  );

  const derived = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt,
      iterations: PBKDF2_ITERATIONS
    },
    keyMaterial,
    HASH_BYTES * 8
  );

  const hashBytes = new Uint8Array(derived);
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${bytesToBase64(salt)}$${bytesToBase64(hashBytes)}`;
}

export async function verifyPassword(password, storedHash) {
  if (typeof password !== "string" || typeof storedHash !== "string") return false;
  const parts = storedHash.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;

  const iterations = parseInt(parts[1], 10);
  if (!Number.isFinite(iterations) || iterations < 10000 || iterations > PBKDF2_ITERATIONS) {
    return false;
  }

  let salt;
  let expected;
  try {
    salt = base64ToBytes(parts[2]);
    expected = base64ToBytes(parts[3]);
  } catch {
    return false;
  }

  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveBits"]
  );

  const derived = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt,
      iterations
    },
    keyMaterial,
    expected.length * 8
  );

  return timingSafeEqual(new Uint8Array(derived), expected);
}

// Pre-computed dummy verification target to equalize timing when a user is not found
export const DUMMY_PASSWORD_HASH =
  "pbkdf2_sha256$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

// ----------------------------------------------------
// Input Normalization, Validation & Masking
// ----------------------------------------------------
export function normalizeEmail(email) {
  if (typeof email !== "string") return "";
  return email.trim().toLowerCase();
}

export function isValidEmail(email) {
  if (typeof email !== "string") return false;
  const v = email.trim();
  if (v.length < 5 || v.length > 254) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v);
}

/**
 * Normalizes phone numbers to digits with optional leading '+'.
 * Accepts 10-digit Indian numbers (auto-prefixing +91 if no country code)
 * or full E.164 international numbers (+<8..15 digits>).
 */
export function normalizePhone(phone) {
  if (typeof phone !== "string") return "";
  const cleaned = phone.trim().replace(/[\s\-().]/g, "");
  if (cleaned.startsWith("+")) {
    const digits = cleaned.slice(1).replace(/\D/g, "");
    return digits ? `+${digits}` : "";
  }
  const digits = cleaned.replace(/\D/g, "");
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length >= 11 && digits.length <= 15) return `+${digits}`;
  return digits;
}

export function isValidPhone(phone) {
  return /^\+\d{8,15}$/.test(phone);
}

export function validatePasswordStrength(password) {
  if (typeof password !== "string") return "Password is required.";
  if (password.length < 8) return "Password must be at least 8 characters long.";
  if (password.length > 128) return "Password must be 128 characters or fewer.";
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    return "Password must include at least one letter and one number.";
  }
  return null;
}

export function maskEmail(email) {
  const norm = normalizeEmail(email);
  const [local, domain] = norm.split("@");
  if (!local || !domain) return "***";
  const prefix = local.slice(0, Math.min(2, local.length));
  return `${prefix}${"*".repeat(Math.max(2, local.length - prefix.length))}@${domain}`;
}

export function maskPhone(phone) {
  const norm = normalizePhone(phone);
  if (norm.length < 6) return "***";
  const tail = norm.slice(-4);
  const head = norm.slice(0, Math.min(3, norm.length - 4));
  return `${head}${"*".repeat(Math.max(4, norm.length - head.length - 4))}${tail}`;
}
