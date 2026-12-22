/**
 * D1-Backed Authentication, OTP Verification, Sessions, Rate Limiting & RBAC Service
 *
 * Security guarantees:
 * - Passwords hashed with PBKDF2-SHA256 (100,000 iterations, random 16-byte salt).
 * - Session tokens, OTPs, and password reset tokens stored ONLY as SHA-256 hashes.
 * - HTTP-only cookies with SameSite=Lax and Secure flag on HTTPS requests.
 * - D1-backed rate limiting across all Worker isolates.
 * - Strict RBAC (passenger / conductor / admin) enforced server-side.
 * - Real Email & SMS OTP delivery via configured providers (never faked).
 */

import {
  DUMMY_PASSWORD_HASH,
  generateId,
  generateOtpCode,
  generateSecureToken,
  hashOtp,
  hashPassword,
  hashResetToken,
  hashSessionToken,
  isValidEmail,
  isValidPhone,
  maskEmail,
  maskPhone,
  normalizeEmail,
  normalizePhone,
  timingSafeEqual,
  validatePasswordStrength,
  verifyPassword
} from "./authCrypto.js";
import {
  getProviderConfigStatus,
  ProviderConfigError,
  ProviderDeliveryError,
  sendEmailOtp,
  sendSmsOtp
} from "./otpProviders.js";

export const SESSION_COOKIE_NAME = "bt_session";
export const OTP_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const OTP_RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_MAX_RESENDS = 3;
export const RESET_TOKEN_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const SESSION_TTL_STANDARD_MS = 24 * 60 * 60 * 1000; // 24 hours
export const SESSION_TTL_REMEMBER_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const SESSION_TTL_CONDUCTOR_MS = 12 * 60 * 60 * 1000; // 12 hours

// ----------------------------------------------------
// Cookie & Request Helpers
// ----------------------------------------------------
export function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== "string") return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

export function isHttpsRequest(requestOrUrl, headers = null) {
  try {
    const urlStr = typeof requestOrUrl === "string" ? requestOrUrl : requestOrUrl.url;
    if (urlStr && urlStr.startsWith("https://")) return true;
  } catch {
    // ignore
  }
  const h = headers || (requestOrUrl && requestOrUrl.headers);
  if (h) {
    const proto = typeof h.get === "function" ? h.get("x-forwarded-proto") : h["x-forwarded-proto"];
    if (proto && String(proto).toLowerCase().includes("https")) return true;
  }
  return false;
}

export function buildSessionCookie(token, maxAgeSec, secure) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearSessionCookie(secure) {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0"
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function getClientIp(headers) {
  if (!headers) return "unknown";
  const get = (k) => (typeof headers.get === "function" ? headers.get(k) : headers[k]);
  return (
    get("cf-connecting-ip") ||
    (get("x-forwarded-for") || "").split(",")[0].trim() ||
    "unknown"
  );
}

/**
 * CSRF protection for browser-originated state-changing requests.
 * Rejects mismatched Origin / cross-site Sec-Fetch-Site headers.
 */
export function checkCsrfOrigin(method, headers, requestUrl) {
  const upper = String(method || "GET").toUpperCase();
  if (upper === "GET" || upper === "HEAD" || upper === "OPTIONS") {
    return true;
  }
  const get = (k) => (typeof headers.get === "function" ? headers.get(k) : headers[k]);
  const secFetchSite = String(get("sec-fetch-site") || "").toLowerCase();
  if (secFetchSite === "cross-site") {
    return false;
  }
  const origin = get("origin");
  if (!origin) {
    // Non-browser API client or same-origin navigation without Origin header
    return true;
  }
  try {
    const originUrl = new URL(origin);
    const reqHost = get("host") || new URL(requestUrl).host;
    return originUrl.host === reqHost;
  } catch {
    return false;
  }
}

export function sanitizePublicUser(user, conductor = null) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    displayName: user.display_name || user.username,
    email: user.email || null,
    phone: user.phone || null,
    role: user.role,
    assignedBusId: (conductor && conductor.assigned_bus_id) || user.assigned_bus_id || null,
    emailVerified: Boolean(user.email_verified),
    phoneVerified: Boolean(user.phone_verified),
    isActive: Boolean(user.is_active),
    conductor: conductor
      ? {
          id: conductor.id,
          employeeCode: conductor.employee_code || null,
          assignedBusId: conductor.assigned_bus_id || null,
          emailVerified: Boolean(conductor.email_verified),
          phoneVerified: Boolean(conductor.phone_verified),
          isActive: Boolean(conductor.is_active)
        }
      : null
  };
}

// ----------------------------------------------------
// D1 Rate Limiter
// ----------------------------------------------------
export async function checkRateLimit(db, bucketKey, maxRequests, windowMs) {
  const now = Date.now();
  const row = await db
    .prepare("SELECT count, window_start FROM auth_rate_limits WHERE bucket_key = ?")
    .bind(bucketKey)
    .first();

  if (!row || now - Number(row.window_start) >= windowMs) {
    await db
      .prepare(
        `INSERT INTO auth_rate_limits (bucket_key, count, window_start, updated_at)
         VALUES (?, 1, ?, ?)
         ON CONFLICT(bucket_key) DO UPDATE SET count = 1, window_start = excluded.window_start, updated_at = excluded.updated_at`
      )
      .bind(bucketKey, now, now)
      .run();
    return { allowed: true, retryAfterSeconds: 0 };
  }

  const nextCount = Number(row.count) + 1;
  if (nextCount > maxRequests) {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((windowMs - (now - Number(row.window_start))) / 1000)
    );
    return { allowed: false, retryAfterSeconds };
  }

  await db
    .prepare("UPDATE auth_rate_limits SET count = ?, updated_at = ? WHERE bucket_key = ?")
    .bind(nextCount, now, bucketKey)
    .run();

  return { allowed: true, retryAfterSeconds: 0 };
}

// ----------------------------------------------------
// Session Management
// ----------------------------------------------------
export async function createSession(env, user, { rememberMe = false, ip = null, userAgent = null } = {}) {
  const now = Date.now();
  const token = generateSecureToken(32);
  const tokenHash = await hashSessionToken(token, env.AUTH_SECRET || "");
  const ttlMs =
    user.role === "conductor" || user.role === "admin"
      ? SESSION_TTL_CONDUCTOR_MS
      : rememberMe
      ? SESSION_TTL_REMEMBER_MS
      : SESSION_TTL_STANDARD_MS;
  const expiresAt = now + ttlMs;
  const id = generateId("sess");

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO sessions (
        id, user_id, token_hash, role, remember_me, ip_address, user_agent,
        created_at, last_seen_at, expires_at, revoked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
    ).bind(
      id,
      user.id,
      tokenHash,
      user.role,
      rememberMe ? 1 : 0,
      ip ? String(ip).slice(0, 64) : null,
      userAgent ? String(userAgent).slice(0, 255) : null,
      now,
      now,
      expiresAt
    ),
    env.DB.prepare("UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?").bind(
      now,
      now,
      user.id
    )
  ]);

  return {
    token,
    sessionId: id,
    expiresAt,
    maxAgeSec: Math.floor(ttlMs / 1000)
  };
}

export async function getSessionFromCookieHeader(env, cookieHeader) {
  const cookies = parseCookies(cookieHeader);
  const rawToken = cookies[SESSION_COOKIE_NAME];
  if (!rawToken) return null;

  const tokenHash = await hashSessionToken(rawToken, env.AUTH_SECRET || "");
  const now = Date.now();

  const row = await env.DB.prepare(
    `SELECT
       s.id AS session_id,
       s.user_id,
       s.role AS session_role,
       s.expires_at,
       s.revoked_at,
       u.id,
       u.username,
       u.display_name,
       u.email,
       u.phone,
       u.role,
       u.assigned_bus_id,
       u.email_verified,
       u.phone_verified,
       u.is_active
     FROM sessions s
     INNER JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?`
  )
    .bind(tokenHash)
    .first();

  if (!row) return null;
  if (row.revoked_at) return null;
  if (Number(row.expires_at) <= now) return null;
  if (!row.is_active) return null;

  let conductor = null;
  if (row.role === "conductor") {
    conductor = await env.DB.prepare("SELECT * FROM conductors WHERE user_id = ?")
      .bind(row.user_id)
      .first();
    if (!conductor || !conductor.is_active || !conductor.email_verified || !conductor.phone_verified) {
      return null;
    }
  }

  return {
    sessionId: row.session_id,
    expiresAt: Number(row.expires_at),
    tokenHash,
    user: sanitizePublicUser(row, conductor)
  };
}

export async function revokeSessionByCookie(env, cookieHeader) {
  const cookies = parseCookies(cookieHeader);
  const rawToken = cookies[SESSION_COOKIE_NAME];
  if (!rawToken) return false;
  const tokenHash = await hashSessionToken(rawToken, env.AUTH_SECRET || "");
  const res = await env.DB.prepare(
    "UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL"
  )
    .bind(Date.now(), tokenHash)
    .run();
  return Boolean(res.meta && res.meta.changes > 0);
}

export async function revokeAllUserSessions(db, userId) {
  const now = Date.now();
  await db
    .prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
    .bind(now, userId)
    .run();
}

// ----------------------------------------------------
// Auth Service Factory
// ----------------------------------------------------
export function createAuthService(env) {
  const db = env.DB;
  const pepper = env.AUTH_SECRET || "";

  async function findUserByIdentifier(rawIdentifier) {
    const trimmed = String(rawIdentifier || "").trim();
    if (!trimmed) return null;

    if (trimmed.includes("@")) {
      return db
        .prepare("SELECT * FROM users WHERE LOWER(email) = ? LIMIT 1")
        .bind(normalizeEmail(trimmed))
        .first();
    }

    const phone = normalizePhone(trimmed);
    if (isValidPhone(phone)) {
      const byPhone = await db
        .prepare("SELECT * FROM users WHERE phone = ? LIMIT 1")
        .bind(phone)
        .first();
      if (byPhone) return byPhone;
    }

    return db.prepare("SELECT * FROM users WHERE username = ? LIMIT 1").bind(trimmed).first();
  }

  async function ensureProviderErrorResponse(err) {
    if (err instanceof ProviderConfigError) {
      return {
        status: 503,
        body: {
          error: err.message,
          code: err.code,
          provider: err.provider,
          missingKeys: err.missingKeys
        }
      };
    }
    if (err instanceof ProviderDeliveryError) {
      return {
        status: 502,
        body: {
          error: err.message,
          code: err.code,
          provider: err.provider
        }
      };
    }
    throw err;
  }

  async function createAndDeliverOtpChallenge({
    challengeId,
    userId = null,
    purpose,
    channel,
    destination,
    metadata = null
  }) {
    const now = Date.now();
    const otp = generateOtpCode(6);
    const otpHash = await hashOtp(challengeId, channel, otp, pepper);
    const expiresAt = now + OTP_TTL_MS;
    const id = generateId("otp");

    // Send real OTP FIRST so we don't store an undelivered challenge on config error
    if (channel === "email") {
      await sendEmailOtp(env, { to: destination, otp, purpose });
    } else {
      await sendSmsOtp(env, { to: destination, otp, purpose });
    }

    await db
      .prepare(
        `INSERT INTO otp_verifications (
          id, challenge_id, user_id, purpose, channel, destination, otp_hash,
          attempts, max_attempts, resend_count, max_resends, last_sent_at, expires_at,
          verified_at, consumed_at, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?, NULL, NULL, ?, ?)`
      )
      .bind(
        id,
        challengeId,
        userId,
        purpose,
        channel,
        destination,
        otpHash,
        OTP_MAX_ATTEMPTS,
        OTP_MAX_RESENDS,
        now,
        expiresAt,
        metadata ? JSON.stringify(metadata) : null,
        now
      )
      .run();

    return { id, expiresAt };
  }

  async function verifyOtpRow(row, otpInput) {
    const now = Date.now();
    if (!row) {
      return { ok: false, status: 400, error: "Invalid or expired verification challenge." };
    }
    if (row.consumed_at) {
      return { ok: false, status: 400, error: "This verification code has already been used." };
    }
    if (row.verified_at) {
      return { ok: true, alreadyVerified: true, row };
    }
    if (Number(row.expires_at) <= now) {
      return { ok: false, status: 400, error: "Verification code expired. Please resend a new code." };
    }
    if (Number(row.attempts) >= Number(row.max_attempts)) {
      return {
        ok: false,
        status: 429,
        error: "Maximum verification attempts exceeded. Please request a new code."
      };
    }

    const code = String(otpInput || "").trim();
    if (!/^\d{6}$/.test(code)) {
      await db
        .prepare("UPDATE otp_verifications SET attempts = attempts + 1 WHERE id = ?")
        .bind(row.id)
        .run();
      return { ok: false, status: 400, error: "Enter the 6-digit verification code." };
    }

    const candidateHash = await hashOtp(row.challenge_id, row.channel, code, pepper);
    if (!timingSafeEqual(candidateHash, row.otp_hash)) {
      const nextAttempts = Number(row.attempts) + 1;
      await db
        .prepare("UPDATE otp_verifications SET attempts = ? WHERE id = ?")
        .bind(nextAttempts, row.id)
        .run();
      const remaining = Math.max(0, Number(row.max_attempts) - nextAttempts);
      return {
        ok: false,
        status: 400,
        error:
          remaining > 0
            ? `Incorrect code. ${remaining} attempt${remaining === 1 ? "" : "s"} remaining.`
            : "Maximum verification attempts exceeded. Please request a new code."
      };
    }

    await db
      .prepare("UPDATE otp_verifications SET verified_at = ? WHERE id = ?")
      .bind(now, row.id)
      .run();

    return { ok: true, alreadyVerified: false, row: { ...row, verified_at: now } };
  }

  return {
    getConfigStatus() {
      return getProviderConfigStatus(env);
    },

    // ----------------------------------------------------
    // 1. One-time Admin Bootstrap (guarded by ADMIN_BOOTSTRAP_SECRET)
    // ----------------------------------------------------
    async bootstrapAdmin(body = {}) {
      const secret = env.ADMIN_BOOTSTRAP_SECRET || "";
      if (!secret) {
        return {
          status: 403,
          body: { error: "Admin bootstrap is disabled. Set ADMIN_BOOTSTRAP_SECRET to enable once." }
        };
      }
      if (!body.bootstrapSecret || !timingSafeEqual(String(body.bootstrapSecret), secret)) {
        return { status: 403, body: { error: "Invalid bootstrap secret." } };
      }

      const existingAdmin = await db
        .prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1")
        .first();
      if (existingAdmin) {
        return { status: 409, body: { error: "An admin account already exists." } };
      }

      const displayName = String(body.fullName || body.displayName || "").trim();
      const email = normalizeEmail(body.email);
      const phone = normalizePhone(body.phone);
      const password = String(body.password || "");

      if (displayName.length < 2) {
        return { status: 400, body: { error: "Full name is required." } };
      }
      if (!isValidEmail(email)) {
        return { status: 400, body: { error: "A valid email address is required." } };
      }
      if (!isValidPhone(phone)) {
        return { status: 400, body: { error: "A valid phone number is required." } };
      }
      const pwErr = validatePasswordStrength(password);
      if (pwErr) return { status: 400, body: { error: pwErr } };

      const id = generateId("admin");
      const now = Date.now();
      const pwHash = await hashPassword(password);

      await db
        .prepare(
          `INSERT INTO users (
            id, username, display_name, email, phone, password_hash, role,
            email_verified, phone_verified, is_active, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'admin', 1, 1, 1, ?, ?)`
        )
        .bind(id, email, displayName, email, phone, pwHash, now, now)
        .run();

      const created = await db.prepare("SELECT * FROM users WHERE id = ?").bind(id).first();
      return {
        status: 201,
        body: {
          status: "success",
          message: "Admin account created. Remove ADMIN_BOOTSTRAP_SECRET now.",
          user: sanitizePublicUser(created)
        }
      };
    },

    // ----------------------------------------------------
    // 2. Passenger Registration (Dual Email + SMS OTP)
    // ----------------------------------------------------
    async startPassengerRegistration(body = {}, ip = "unknown") {
      const rl = await checkRateLimit(db, `reg:ip:${ip}`, 10, 15 * 60 * 1000);
      if (!rl.allowed) {
        return {
          status: 429,
          body: {
            error: `Too many registration requests. Try again in ${rl.retryAfterSeconds}s.`
          }
        };
      }

      const fullName = String(body.fullName || "").trim();
      const email = normalizeEmail(body.email);
      const phone = normalizePhone(body.phone);
      const password = String(body.password || "");
      const confirmPassword = String(body.confirmPassword || "");

      if (fullName.length < 2 || fullName.length > 100) {
        return { status: 400, body: { error: "Full name must be between 2 and 100 characters." } };
      }
      if (!isValidEmail(email)) {
        return { status: 400, body: { error: "Please enter a valid email address." } };
      }
      if (!isValidPhone(phone)) {
        return {
          status: 400,
          body: { error: "Please enter a valid phone number (10 digits or +country code)." }
        };
      }
      const pwErr = validatePasswordStrength(password);
      if (pwErr) return { status: 400, body: { error: pwErr } };
      if (password !== confirmPassword) {
        return { status: 400, body: { error: "Passwords do not match." } };
      }

      // Check duplicates BEFORE generating/sending OTPs
      const dupEmail = await db
        .prepare("SELECT id FROM users WHERE LOWER(email) = ? LIMIT 1")
        .bind(email)
        .first();
      if (dupEmail) {
        return {
          status: 409,
          body: { error: "An account with this email address already exists." }
        };
      }

      const dupPhone = await db
        .prepare("SELECT id FROM users WHERE phone = ? LIMIT 1")
        .bind(phone)
        .first();
      if (dupPhone) {
        return {
          status: 409,
          body: { error: "An account with this phone number already exists." }
        };
      }

      // Verify BOTH providers are configured BEFORE sending either OTP
      const status = getProviderConfigStatus(env);
      const missing = [];
      if (!status.email.configured) {
        missing.push(`Email (${status.email.provider}): ${status.email.missingKeys.join(", ")}`);
      }
      if (!status.sms.configured) {
        missing.push(`SMS (${status.sms.provider}): ${status.sms.missingKeys.join(", ")}`);
      }
      if (missing.length > 0) {
        return {
          status: 503,
          body: {
            error: `OTP delivery providers are not configured. Missing Worker secrets/vars: ${missing.join(" | ")}`,
            code: "PROVIDER_NOT_CONFIGURED",
            providers: status
          }
        };
      }

      const passwordHash = await hashPassword(password);
      const challengeId = generateId("reg");
      const pendingMeta = { fullName, email, phone, passwordHash };

      try {
        await createAndDeliverOtpChallenge({
          challengeId,
          purpose: "register",
          channel: "email",
          destination: email,
          metadata: pendingMeta
        });
        await createAndDeliverOtpChallenge({
          challengeId,
          purpose: "register",
          channel: "sms",
          destination: phone,
          metadata: { email, phone }
        });
      } catch (err) {
        return ensureProviderErrorResponse(err);
      }

      return {
        status: 200,
        body: {
          status: "otp_sent",
          message: "Verification codes sent to your email address and phone number.",
          challengeId,
          emailMasked: maskEmail(email),
          phoneMasked: maskPhone(phone),
          expiresInSeconds: Math.floor(OTP_TTL_MS / 1000),
          resendCooldownSeconds: Math.floor(OTP_RESEND_COOLDOWN_MS / 1000)
        }
      };
    },

    async resendRegistrationOtp(body = {}, ip = "unknown") {
      const challengeId = String(body.challengeId || "").trim();
      const channel = body.channel === "sms" ? "sms" : body.channel === "email" ? "email" : "";
      if (!challengeId || !channel) {
        return { status: 400, body: { error: "challengeId and channel (email or sms) are required." } };
      }

      const rl = await checkRateLimit(db, `otp-resend:${ip}:${channel}`, 12, 15 * 60 * 1000);
      if (!rl.allowed) {
        return {
          status: 429,
          body: { error: `Too many resend requests. Try again in ${rl.retryAfterSeconds}s.` }
        };
      }

      const row = await db
        .prepare(
          `SELECT * FROM otp_verifications
           WHERE challenge_id = ? AND purpose = 'register' AND channel = ?
           ORDER BY created_at DESC LIMIT 1`
        )
        .bind(challengeId, channel)
        .first();

      if (!row || row.consumed_at) {
        return { status: 400, body: { error: "Registration challenge not found or already completed." } };
      }
      if (row.verified_at) {
        return { status: 400, body: { error: `Your ${channel === "email" ? "email" : "phone"} is already verified.` } };
      }

      const now = Date.now();
      const elapsed = now - Number(row.last_sent_at);
      if (elapsed < OTP_RESEND_COOLDOWN_MS) {
        const waitSec = Math.ceil((OTP_RESEND_COOLDOWN_MS - elapsed) / 1000);
        return {
          status: 429,
          body: { error: `Please wait ${waitSec}s before requesting a new code.`, retryAfterSeconds: waitSec }
        };
      }
      if (Number(row.resend_count) >= Number(row.max_resends)) {
        return {
          status: 429,
          body: { error: "Maximum resend limit reached. Please start registration again." }
        };
      }

      const otp = generateOtpCode(6);
      const otpHash = await hashOtp(challengeId, channel, otp, pepper);

      try {
        if (channel === "email") {
          await sendEmailOtp(env, { to: row.destination, otp, purpose: "register" });
        } else {
          await sendSmsOtp(env, { to: row.destination, otp, purpose: "register" });
        }
      } catch (err) {
        return ensureProviderErrorResponse(err);
      }

      await db
        .prepare(
          `UPDATE otp_verifications
           SET otp_hash = ?, attempts = 0, resend_count = resend_count + 1, last_sent_at = ?, expires_at = ?
           WHERE id = ?`
        )
        .bind(otpHash, now, now + OTP_TTL_MS, row.id)
        .run();

      return {
        status: 200,
        body: {
          status: "otp_resent",
          channel,
          message: `A new ${channel === "email" ? "email" : "SMS"} verification code has been sent.`,
          expiresInSeconds: Math.floor(OTP_TTL_MS / 1000),
          resendCooldownSeconds: Math.floor(OTP_RESEND_COOLDOWN_MS / 1000)
        }
      };
    },

    async verifyRegistrationChannel(channel, body = {}, meta = {}) {
      const challengeId = String(body.challengeId || "").trim();
      const otp = String(body.otp || "").trim();
      if (!challengeId || !otp) {
        return { status: 400, body: { error: "challengeId and 6-digit OTP are required." } };
      }

      const rl = await checkRateLimit(db, `otp-verify:${meta.ip || "unknown"}`, 30, 15 * 60 * 1000);
      if (!rl.allowed) {
        return {
          status: 429,
          body: { error: `Too many verification attempts. Try again in ${rl.retryAfterSeconds}s.` }
        };
      }

      const row = await db
        .prepare(
          `SELECT * FROM otp_verifications
           WHERE challenge_id = ? AND purpose = 'register' AND channel = ?
           ORDER BY created_at DESC LIMIT 1`
        )
        .bind(challengeId, channel)
        .first();

      const verifyRes = await verifyOtpRow(row, otp);
      if (!verifyRes.ok) {
        return { status: verifyRes.status, body: { error: verifyRes.error } };
      }

      // Check both email & SMS verification status
      const allRowsRes = await db
        .prepare(
          `SELECT * FROM otp_verifications
           WHERE challenge_id = ? AND purpose = 'register'`
        )
        .bind(challengeId)
        .all();
      const rows = allRowsRes.results || [];
      const emailRow = rows.find((r) => r.channel === "email");
      const smsRow = rows.find((r) => r.channel === "sms");

      const emailVerified = Boolean(emailRow && emailRow.verified_at);
      const phoneVerified = Boolean(smsRow && smsRow.verified_at);

      if (!emailVerified || !phoneVerified) {
        return {
          status: 200,
          body: {
            status: "verified_partial",
            channel,
            emailVerified,
            phoneVerified,
            completed: false,
            message: `${channel === "email" ? "Email" : "Phone"} verified! Please verify your ${
              !emailVerified ? "email address" : "phone number"
            } to complete registration.`
          }
        };
      }

      // Both verified — finalize passenger account creation atomically!
      if (emailRow.consumed_at || smsRow.consumed_at) {
        return { status: 400, body: { error: "Registration already completed." } };
      }

      let pending;
      try {
        pending = JSON.parse(emailRow.metadata_json || "{}");
      } catch {
        return { status: 500, body: { error: "Registration metadata corrupted." } };
      }

      if (!pending.email || !pending.phone || !pending.passwordHash || !pending.fullName) {
        return { status: 400, body: { error: "Invalid registration session. Please register again." } };
      }

      // Double-check duplicate race condition
      const dupCheck = await db
        .prepare("SELECT id FROM users WHERE LOWER(email) = ? OR phone = ? LIMIT 1")
        .bind(pending.email, pending.phone)
        .first();
      if (dupCheck) {
        return {
          status: 409,
          body: { error: "An account with this email or phone number already exists." }
        };
      }

      const now = Date.now();
      const userId = generateId("usr");

      await db.batch([
        db
          .prepare(
            `INSERT INTO users (
              id, username, display_name, email, phone, password_hash, role,
              email_verified, phone_verified, is_active, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'passenger', 1, 1, 1, ?, ?)`
          )
          .bind(
            userId,
            pending.email,
            pending.fullName,
            pending.email,
            pending.phone,
            pending.passwordHash,
            now,
            now
          ),
        db
          .prepare(
            "UPDATE otp_verifications SET consumed_at = ?, user_id = ?, metadata_json = NULL WHERE challenge_id = ?"
          )
          .bind(now, userId, challengeId)
      ]);

      const user = await db.prepare("SELECT * FROM users WHERE id = ?").bind(userId).first();
      const session = await createSession(env, user, {
        rememberMe: false,
        ip: meta.ip,
        userAgent: meta.userAgent
      });

      return {
        status: 201,
        cookie: buildSessionCookie(session.token, session.maxAgeSec, meta.secure),
        body: {
          status: "completed",
          completed: true,
          emailVerified: true,
          phoneVerified: true,
          message: "Registration complete! Redirecting to live bus tracker...",
          user: sanitizePublicUser(user),
          redirectTo: "/track.html"
        }
      };
    },

    // ----------------------------------------------------
    // 3. Passenger Login
    // ----------------------------------------------------
    async loginPassenger(body = {}, meta = {}) {
      const rl = await checkRateLimit(db, `login:ip:${meta.ip || "unknown"}`, 20, 15 * 60 * 1000);
      if (!rl.allowed) {
        return {
          status: 429,
          body: { error: `Too many login attempts. Try again in ${rl.retryAfterSeconds}s.` }
        };
      }

      const identifier = String(body.identifier || body.email || body.phone || "").trim();
      const password = String(body.password || "");
      const rememberMe = Boolean(body.rememberMe);

      if (!identifier || !password) {
        return { status: 400, body: { error: "Please enter your email/phone and password." } };
      }

      const user = await findUserByIdentifier(identifier);
      if (!user || !user.password_hash || user.role !== "passenger") {
        await verifyPassword(password, DUMMY_PASSWORD_HASH);
        return { status: 401, body: { error: "Invalid email/phone or password." } };
      }

      const valid = await verifyPassword(password, user.password_hash);
      if (!valid) {
        return { status: 401, body: { error: "Invalid email/phone or password." } };
      }
      if (!user.is_active) {
        return { status: 403, body: { error: "Your account is currently disabled." } };
      }
      if (!user.email_verified || !user.phone_verified) {
        return {
          status: 403,
          body: { error: "Please verify both your email and phone number before logging in." }
        };
      }

      const session = await createSession(env, user, {
        rememberMe,
        ip: meta.ip,
        userAgent: meta.userAgent
      });

      return {
        status: 200,
        cookie: buildSessionCookie(session.token, session.maxAgeSec, meta.secure),
        body: {
          status: "success",
          user: sanitizePublicUser(user),
          redirectTo: "/track.html"
        }
      };
    },

    // ----------------------------------------------------
    // 4. Conductor / Authority Login (Strict Role + Verification Checks)
    // ----------------------------------------------------
    async loginConductorOrAdmin(body = {}, meta = {}) {
      const rl = await checkRateLimit(db, `clogin:ip:${meta.ip || "unknown"}`, 15, 15 * 60 * 1000);
      if (!rl.allowed) {
        return {
          status: 429,
          body: { error: `Too many login attempts. Try again in ${rl.retryAfterSeconds}s.` }
        };
      }

      const identifier = String(body.identifier || body.email || body.phone || body.username || "").trim();
      const password = String(body.password || "");
      const rememberMe = Boolean(body.rememberMe);

      if (!identifier || !password) {
        return { status: 400, body: { error: "Please enter your authority credentials." } };
      }

      const user = await findUserByIdentifier(identifier);
      if (!user || !user.password_hash || (user.role !== "conductor" && user.role !== "admin")) {
        await verifyPassword(password, DUMMY_PASSWORD_HASH);
        return { status: 401, body: { error: "Invalid authority credentials." } };
      }

      const valid = await verifyPassword(password, user.password_hash);
      if (!valid) {
        return { status: 401, body: { error: "Invalid authority credentials." } };
      }
      if (!user.is_active) {
        return { status: 403, body: { error: "This authority account has been deactivated." } };
      }

      let conductor = null;
      if (user.role === "conductor") {
        conductor = await db.prepare("SELECT * FROM conductors WHERE user_id = ?").bind(user.id).first();
        if (!conductor || !conductor.is_active) {
          return {
            status: 403,
            body: { error: "Conductor authorization is inactive. Contact an administrator." }
          };
        }
        if (!conductor.email_verified || !conductor.phone_verified) {
          return {
            status: 403,
            body: {
              error: "Conductor email and phone verification must be completed by an administrator."
            }
          };
        }
      }

      const session = await createSession(env, user, {
        rememberMe,
        ip: meta.ip,
        userAgent: meta.userAgent
      });

      const redirectTo = user.role === "admin" ? "/route-editor.html" : "/conductor.html";

      return {
        status: 200,
        cookie: buildSessionCookie(session.token, session.maxAgeSec, meta.secure),
        body: {
          status: "success",
          user: sanitizePublicUser(user, conductor),
          redirectTo
        }
      };
    },

    // ----------------------------------------------------
    // 5. Forgot Password & Reset Password
    // ----------------------------------------------------
    async requestPasswordReset(body = {}, ip = "unknown") {
      const rl = await checkRateLimit(db, `forgot:ip:${ip}`, 8, 15 * 60 * 1000);
      if (!rl.allowed) {
        return {
          status: 429,
          body: { error: `Too many requests. Try again in ${rl.retryAfterSeconds}s.` }
        };
      }

      const identifier = String(body.identifier || "").trim();
      if (!identifier) {
        return { status: 400, body: { error: "Enter your registered email address or phone number." } };
      }

      const isEmail = identifier.includes("@");
      const channel = isEmail ? "email" : "sms";

      // Check provider configuration first so missing secrets never silently pretend OTP was sent
      const cfg = getProviderConfigStatus(env);
      const chCfg = channel === "email" ? cfg.email : cfg.sms;
      if (!chCfg.configured) {
        return {
          status: 503,
          body: {
            error: `${channel === "email" ? "Email" : "SMS"} OTP provider (${chCfg.provider}) is not configured. Missing Worker secret/var: ${chCfg.missingKeys.join(", ")}.`,
            code: "PROVIDER_NOT_CONFIGURED"
          }
        };
      }

      const challengeId = generateId("pwr");
      const genericResponse = {
        status: 200,
        body: {
          status: "otp_sent",
          challengeId,
          channel,
          destinationMasked: isEmail ? maskEmail(identifier) : maskPhone(identifier),
          message:
            "If an account matches those details, a verification code has been sent.",
          expiresInSeconds: Math.floor(OTP_TTL_MS / 1000),
          resendCooldownSeconds: Math.floor(OTP_RESEND_COOLDOWN_MS / 1000)
        }
      };

      const user = await findUserByIdentifier(identifier);
      if (!user || !user.is_active) {
        // Account enumeration protection: return same shape without leaking existence
        return genericResponse;
      }

      const destination = isEmail ? user.email : user.phone;
      if (!destination) return genericResponse;

      try {
        await createAndDeliverOtpChallenge({
          challengeId,
          userId: user.id,
          purpose: "password_reset",
          channel,
          destination
        });
      } catch (err) {
        return ensureProviderErrorResponse(err);
      }

      return genericResponse;
    },

    async verifyPasswordResetOtp(body = {}, ip = "unknown") {
      const challengeId = String(body.challengeId || "").trim();
      const otp = String(body.otp || "").trim();
      if (!challengeId || !otp) {
        return { status: 400, body: { error: "challengeId and 6-digit OTP are required." } };
      }

      const rl = await checkRateLimit(db, `forgot-verify:ip:${ip}`, 20, 15 * 60 * 1000);
      if (!rl.allowed) {
        return {
          status: 429,
          body: { error: `Too many verification attempts. Try again in ${rl.retryAfterSeconds}s.` }
        };
      }

      const row = await db
        .prepare(
          `SELECT * FROM otp_verifications
           WHERE challenge_id = ? AND purpose = 'password_reset'
           ORDER BY created_at DESC LIMIT 1`
        )
        .bind(challengeId)
        .first();

      const verifyRes = await verifyOtpRow(row, otp);
      if (!verifyRes.ok) {
        return { status: verifyRes.status, body: { error: verifyRes.error } };
      }

      const now = Date.now();
      const resetToken = generateSecureToken(32);
      const resetTokenHash = await hashResetToken(resetToken, pepper);
      const resetId = generateId("rst");

      await db.batch([
        db
          .prepare("UPDATE otp_verifications SET consumed_at = ? WHERE id = ?")
          .bind(now, verifyRes.row.id),
        db
          .prepare(
            `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, used_at, created_at)
             VALUES (?, ?, ?, ?, NULL, ?)`
          )
          .bind(resetId, verifyRes.row.user_id, resetTokenHash, now + RESET_TOKEN_TTL_MS, now)
      ]);

      return {
        status: 200,
        body: {
          status: "otp_verified",
          resetToken,
          expiresInSeconds: Math.floor(RESET_TOKEN_TTL_MS / 1000)
        }
      };
    },

    async resetPassword(body = {}, ip = "unknown") {
      const rl = await checkRateLimit(db, `reset:ip:${ip}`, 10, 15 * 60 * 1000);
      if (!rl.allowed) {
        return {
          status: 429,
          body: { error: `Too many reset attempts. Try again in ${rl.retryAfterSeconds}s.` }
        };
      }

      const resetToken = String(body.resetToken || "").trim();
      const newPassword = String(body.newPassword || body.password || "");
      const confirmPassword = String(body.confirmPassword || "");

      if (!resetToken) {
        return { status: 400, body: { error: "Password reset token is required." } };
      }
      const pwErr = validatePasswordStrength(newPassword);
      if (pwErr) return { status: 400, body: { error: pwErr } };
      if (newPassword !== confirmPassword) {
        return { status: 400, body: { error: "Passwords do not match." } };
      }

      const tokenHash = await hashResetToken(resetToken, pepper);
      const now = Date.now();
      const row = await db
        .prepare("SELECT * FROM password_reset_tokens WHERE token_hash = ? LIMIT 1")
        .bind(tokenHash)
        .first();

      if (!row || row.used_at || Number(row.expires_at) <= now) {
        return { status: 400, body: { error: "Reset token is invalid or expired." } };
      }

      const passwordHash = await hashPassword(newPassword);

      await db.batch([
        db
          .prepare("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?")
          .bind(passwordHash, now, row.user_id),
        db
          .prepare("UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL")
          .bind(now, row.user_id),
        db
          .prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
          .bind(now, row.user_id)
      ]);

      return {
        status: 200,
        body: {
          status: "success",
          message: "Password updated successfully. All previous sessions were signed out.",
          redirectTo: "/login"
        }
      };
    },

    // ----------------------------------------------------
    // 6. Admin Conductor Account Provisioning & Management
    // ----------------------------------------------------
    async listConductors() {
      const res = await db
        .prepare(
          `SELECT
             c.id, c.user_id, c.employee_code, c.assigned_bus_id,
             c.email_verified, c.phone_verified, c.is_active, c.notes,
             c.created_at, c.updated_at,
             u.display_name, u.email, u.phone, u.username, u.last_login_at
           FROM conductors c
           INNER JOIN users u ON u.id = c.user_id
           ORDER BY c.created_at DESC`
        )
        .all();
      return (res.results || []).map((r) => ({
        id: r.id,
        userId: r.user_id,
        fullName: r.display_name,
        email: r.email,
        phone: r.phone,
        employeeCode: r.employee_code,
        assignedBusId: r.assigned_bus_id,
        emailVerified: Boolean(r.email_verified),
        phoneVerified: Boolean(r.phone_verified),
        isActive: Boolean(r.is_active),
        notes: r.notes || "",
        lastLoginAt: r.last_login_at ? Number(r.last_login_at) : null,
        createdAt: Number(r.created_at)
      }));
    },

    async createConductorAccount(body = {}, adminUser) {
      const fullName = String(body.fullName || "").trim();
      const email = normalizeEmail(body.email);
      const phone = normalizePhone(body.phone);
      const password = String(body.password || "");
      const employeeCode = body.employeeCode ? String(body.employeeCode).trim() : null;
      const assignedBusId = body.assignedBusId ? String(body.assignedBusId).trim().toUpperCase() : null;
      const notes = String(body.notes || "").trim();

      if (fullName.length < 2) return { status: 400, body: { error: "Full name is required." } };
      if (!isValidEmail(email)) return { status: 400, body: { error: "Valid email address is required." } };
      if (!isValidPhone(phone)) return { status: 400, body: { error: "Valid phone number is required." } };
      const pwErr = validatePasswordStrength(password);
      if (pwErr) return { status: 400, body: { error: pwErr } };

      const dup = await db
        .prepare("SELECT id FROM users WHERE LOWER(email) = ? OR phone = ? LIMIT 1")
        .bind(email, phone)
        .first();
      if (dup) {
        return {
          status: 409,
          body: { error: "A user with this email or phone number already exists." }
        };
      }

      if (employeeCode) {
        const dupCode = await db
          .prepare("SELECT id FROM conductors WHERE employee_code = ? LIMIT 1")
          .bind(employeeCode)
          .first();
        if (dupCode) {
          return { status: 409, body: { error: "Employee code is already assigned." } };
        }
      }

      const now = Date.now();
      const userId = generateId("cusr");
      const conductorId = generateId("cond");
      const passwordHash = await hashPassword(password);

      // Conductors start unverified until verified via OTP (email & phone).
      await db.batch([
        db
          .prepare(
            `INSERT INTO users (
              id, username, display_name, email, phone, password_hash, role,
              assigned_bus_id, email_verified, phone_verified, is_active, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'conductor', ?, 0, 0, 1, ?, ?)`
          )
          .bind(userId, email, fullName, email, phone, passwordHash, assignedBusId, now, now),
        db
          .prepare(
            `INSERT INTO conductors (
              id, user_id, employee_code, assigned_bus_id, email_verified, phone_verified,
              is_active, created_by, notes, created_at, updated_at
            ) VALUES (?, ?, ?, ?, 0, 0, 1, ?, ?, ?, ?)`
          )
          .bind(
            conductorId,
            userId,
            employeeCode,
            assignedBusId,
            adminUser ? adminUser.id : null,
            notes,
            now,
            now
          )
      ]);

      // Optionally trigger real verification OTPs right away if requested
      let verificationSent = false;
      let verificationWarning = null;
      let challengeId = null;

      if (body.sendVerificationOtps !== false) {
        try {
          challengeId = generateId("cvrf");
          await createAndDeliverOtpChallenge({
            challengeId,
            userId,
            purpose: "conductor_verify",
            channel: "email",
            destination: email
          });
          await createAndDeliverOtpChallenge({
            challengeId,
            userId,
            purpose: "conductor_verify",
            channel: "sms",
            destination: phone
          });
          verificationSent = true;
        } catch (err) {
          verificationWarning = err.message;
        }
      }

      return {
        status: 201,
        body: {
          status: "success",
          conductor: {
            id: conductorId,
            userId,
            fullName,
            email,
            phone,
            employeeCode,
            assignedBusId,
            emailVerified: false,
            phoneVerified: false,
            isActive: true
          },
          verificationSent,
          challengeId,
          verificationWarning
        }
      };
    },

    async sendConductorVerificationOtps(conductorId) {
      const row = await db
        .prepare(
          `SELECT c.*, u.email, u.phone FROM conductors c
           INNER JOIN users u ON u.id = c.user_id WHERE c.id = ?`
        )
        .bind(conductorId)
        .first();
      if (!row) return { status: 404, body: { error: "Conductor not found." } };

      const challengeId = generateId("cvrf");
      try {
        if (!row.email_verified) {
          await createAndDeliverOtpChallenge({
            challengeId,
            userId: row.user_id,
            purpose: "conductor_verify",
            channel: "email",
            destination: row.email
          });
        }
        if (!row.phone_verified) {
          await createAndDeliverOtpChallenge({
            challengeId,
            userId: row.user_id,
            purpose: "conductor_verify",
            channel: "sms",
            destination: row.phone
          });
        }
      } catch (err) {
        return ensureProviderErrorResponse(err);
      }

      return {
        status: 200,
        body: {
          status: "otp_sent",
          challengeId,
          message: "Verification OTP(s) sent to conductor contact details."
        }
      };
    },

    async verifyConductorOtp(conductorId, body = {}) {
      const challengeId = String(body.challengeId || "").trim();
      const channel = body.channel === "sms" ? "sms" : body.channel === "email" ? "email" : "";
      const otp = String(body.otp || "").trim();
      if (!challengeId || !channel || !otp) {
        return {
          status: 400,
          body: { error: "challengeId, channel (email or sms), and 6-digit OTP are required." }
        };
      }

      const cond = await db.prepare("SELECT * FROM conductors WHERE id = ?").bind(conductorId).first();
      if (!cond) return { status: 404, body: { error: "Conductor not found." } };

      const row = await db
        .prepare(
          `SELECT * FROM otp_verifications
           WHERE challenge_id = ? AND user_id = ? AND purpose = 'conductor_verify' AND channel = ?
           ORDER BY created_at DESC LIMIT 1`
        )
        .bind(challengeId, cond.user_id, channel)
        .first();

      const verifyRes = await verifyOtpRow(row, otp);
      if (!verifyRes.ok) return { status: verifyRes.status, body: { error: verifyRes.error } };

      const now = Date.now();
      const col = channel === "email" ? "email_verified" : "phone_verified";
      await db.batch([
        db
          .prepare(`UPDATE conductors SET ${col} = 1, updated_at = ? WHERE id = ?`)
          .bind(now, conductorId),
        db
          .prepare(`UPDATE users SET ${col} = 1, updated_at = ? WHERE id = ?`)
          .bind(now, cond.user_id),
        db
          .prepare("UPDATE otp_verifications SET consumed_at = ? WHERE id = ?")
          .bind(now, verifyRes.row.id)
      ]);

      const updated = await db.prepare("SELECT * FROM conductors WHERE id = ?").bind(conductorId).first();
      return {
        status: 200,
        body: {
          status: "success",
          conductorId,
          emailVerified: Boolean(updated.email_verified),
          phoneVerified: Boolean(updated.phone_verified)
        }
      };
    },

    async setConductorActiveStatus(conductorId, isActive) {
      const cond = await db.prepare("SELECT * FROM conductors WHERE id = ?").bind(conductorId).first();
      if (!cond) return { status: 404, body: { error: "Conductor not found." } };

      const flag = isActive ? 1 : 0;
      const now = Date.now();
      await db.batch([
        db
          .prepare("UPDATE conductors SET is_active = ?, updated_at = ? WHERE id = ?")
          .bind(flag, now, conductorId),
        db
          .prepare("UPDATE users SET is_active = ?, updated_at = ? WHERE id = ?")
          .bind(flag, now, cond.user_id)
      ]);

      if (!flag) {
        await revokeAllUserSessions(db, cond.user_id);
      }

      return {
        status: 200,
        body: {
          status: "success",
          conductorId,
          isActive: Boolean(flag),
          sessionsRevoked: !flag
        }
      };
    }
  };
}
