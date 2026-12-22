/**
 * Configurable Real Email & SMS OTP Provider Adapters
 *
 * Credentials are read strictly from Cloudflare Worker environment bindings/secrets.
 * NEVER hardcoded, NEVER exposed to frontend JavaScript.
 * If required provider credentials are missing, throws ProviderConfigError (HTTP 503).
 * Never fakes or simulates OTP delivery.
 */

export class ProviderConfigError extends Error {
  constructor(message, provider, missingKeys = []) {
    super(message);
    this.name = "ProviderConfigError";
    this.status = 503;
    this.code = "PROVIDER_NOT_CONFIGURED";
    this.provider = provider;
    this.missingKeys = missingKeys;
  }
}

export class ProviderDeliveryError extends Error {
  constructor(message, provider) {
    super(message);
    this.name = "ProviderDeliveryError";
    this.status = 502;
    this.code = "PROVIDER_DELIVERY_FAILED";
    this.provider = provider;
  }
}

function getMissingKeys(env, keys) {
  return keys.filter((k) => !env || !env[k] || String(env[k]).trim() === "");
}

function buildEmailContent(otp, purpose, appName = "TrackFlare Bus Tracker") {
  const purposeLabel =
    purpose === "password_reset"
      ? "password reset"
      : purpose === "conductor_verify"
      ? "conductor account verification"
      : "passenger registration";

  const subject = `${otp} is your ${appName} verification code`;
  const text = `Your ${appName} ${purposeLabel} verification code is: ${otp}\n\nThis code expires in 5 minutes. Do not share it with anyone.\n\nIf you did not request this code, please ignore this email.`;
  const html = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#071120;color:#e6f4ff;padding:28px;border-radius:12px;max-width:480px;margin:0 auto;border:1px solid rgba(0,229,255,0.35);">
      <h2 style="margin:0 0 8px;color:#00e5ff;font-size:20px;">${appName}</h2>
      <p style="margin:0 0 18px;color:#b8d4e8;font-size:14px;">Use the verification code below to complete your ${purposeLabel}:</p>
      <div style="background:rgba(0,229,255,0.1);border:1px solid rgba(0,229,255,0.45);border-radius:10px;padding:16px;text-align:center;font-size:32px;font-weight:800;letter-spacing:8px;color:#ffffff;margin-bottom:18px;">
        ${otp}
      </div>
      <p style="margin:0;color:#8aa8c2;font-size:12px;">This code expires in <strong>5 minutes</strong>. Never share this code with anyone.</p>
    </div>
  `.trim();

  return { subject, text, html };
}

function buildSmsText(otp, purpose, appName = "TrackFlare") {
  const purposeLabel =
    purpose === "password_reset"
      ? "password reset"
      : purpose === "conductor_verify"
      ? "conductor verification"
      : "verification";
  return `${appName}: Your ${purposeLabel} OTP is ${otp}. Valid for 5 minutes. Do not share this code.`;
}

export async function sendEmailOtp(env, { to, otp, purpose = "register" }) {
  const provider = String(env.EMAIL_PROVIDER || "resend").trim().toLowerCase();
  const content = buildEmailContent(otp, purpose);

  if (provider === "resend") {
    const missing = getMissingKeys(env, ["RESEND_API_KEY", "EMAIL_FROM"]);
    if (missing.length) {
      throw new ProviderConfigError(
        `Email OTP provider (resend) is not configured. Missing Worker secret/var: ${missing.join(", ")}.`,
        "resend",
        missing
      );
    }
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: env.EMAIL_FROM,
        to: [to],
        subject: content.subject,
        text: content.text,
        html: content.html
      })
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.error("[EMAIL OTP][resend] Delivery failed:", res.status, detail.slice(0, 200));
      throw new ProviderDeliveryError("Failed to deliver email OTP via Resend.", "resend");
    }
    return { provider: "resend", ok: true };
  }

  if (provider === "sendgrid") {
    const missing = getMissingKeys(env, ["SENDGRID_API_KEY", "EMAIL_FROM"]);
    if (missing.length) {
      throw new ProviderConfigError(
        `Email OTP provider (sendgrid) is not configured. Missing Worker secret/var: ${missing.join(", ")}.`,
        "sendgrid",
        missing
      );
    }
    const res = await fetch("https://api.sendgrid.com/v3/mail/send", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.SENDGRID_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: to }] }],
        from: { email: env.EMAIL_FROM },
        subject: content.subject,
        content: [
          { type: "text/plain", value: content.text },
          { type: "text/html", value: content.html }
        ]
      })
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.error("[EMAIL OTP][sendgrid] Delivery failed:", res.status, detail.slice(0, 200));
      throw new ProviderDeliveryError("Failed to deliver email OTP via SendGrid.", "sendgrid");
    }
    return { provider: "sendgrid", ok: true };
  }

  if (provider === "mailgun") {
    const missing = getMissingKeys(env, ["MAILGUN_API_KEY", "MAILGUN_DOMAIN", "EMAIL_FROM"]);
    if (missing.length) {
      throw new ProviderConfigError(
        `Email OTP provider (mailgun) is not configured. Missing Worker secret/var: ${missing.join(", ")}.`,
        "mailgun",
        missing
      );
    }
    const form = new URLSearchParams();
    form.set("from", env.EMAIL_FROM);
    form.set("to", to);
    form.set("subject", content.subject);
    form.set("text", content.text);
    form.set("html", content.html);

    const auth = btoa(`api:${env.MAILGUN_API_KEY}`);
    const res = await fetch(`https://api.mailgun.net/v3/${env.MAILGUN_DOMAIN}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: form.toString()
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.error("[EMAIL OTP][mailgun] Delivery failed:", res.status, detail.slice(0, 200));
      throw new ProviderDeliveryError("Failed to deliver email OTP via Mailgun.", "mailgun");
    }
    return { provider: "mailgun", ok: true };
  }

  if (provider === "brevo") {
    const missing = getMissingKeys(env, ["BREVO_API_KEY", "EMAIL_FROM"]);
    if (missing.length) {
      throw new ProviderConfigError(
        `Email OTP provider (brevo) is not configured. Missing Worker secret/var: ${missing.join(", ")}.`,
        "brevo",
        missing
      );
    }
    const res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": env.BREVO_API_KEY,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        sender: { email: env.EMAIL_FROM },
        to: [{ email: to }],
        subject: content.subject,
        textContent: content.text,
        htmlContent: content.html
      })
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.error("[EMAIL OTP][brevo] Delivery failed:", res.status, detail.slice(0, 200));
      throw new ProviderDeliveryError("Failed to deliver email OTP via Brevo.", "brevo");
    }
    return { provider: "brevo", ok: true };
  }

  if (provider === "custom") {
    const missing = getMissingKeys(env, ["EMAIL_API_URL", "EMAIL_API_KEY", "EMAIL_FROM"]);
    if (missing.length) {
      throw new ProviderConfigError(
        `Email OTP provider (custom) is not configured. Missing Worker secret/var: ${missing.join(", ")}.`,
        "custom",
        missing
      );
    }
    const res = await fetch(env.EMAIL_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.EMAIL_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: env.EMAIL_FROM,
        to,
        subject: content.subject,
        text: content.text,
        html: content.html
      })
    });
    if (!res.ok) {
      console.error("[EMAIL OTP][custom] Delivery failed:", res.status);
      throw new ProviderDeliveryError("Failed to deliver email OTP via custom provider.", "custom");
    }
    return { provider: "custom", ok: true };
  }

  throw new ProviderConfigError(
    `Unsupported EMAIL_PROVIDER "${provider}". Use resend, sendgrid, mailgun, brevo, or custom.`,
    provider,
    ["EMAIL_PROVIDER"]
  );
}

export async function sendSmsOtp(env, { to, otp, purpose = "register" }) {
  const provider = String(env.SMS_PROVIDER || "twilio").trim().toLowerCase();
  const message = buildSmsText(otp, purpose);

  if (provider === "twilio") {
    const missing = getMissingKeys(env, ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM_NUMBER"]);
    if (missing.length) {
      throw new ProviderConfigError(
        `SMS OTP provider (twilio) is not configured. Missing Worker secret/var: ${missing.join(", ")}.`,
        "twilio",
        missing
      );
    }
    const form = new URLSearchParams();
    form.set("To", to);
    form.set("From", env.TWILIO_FROM_NUMBER);
    form.set("Body", message);

    const auth = btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`);
    const res = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: form.toString()
      }
    );
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.error("[SMS OTP][twilio] Delivery failed:", res.status, detail.slice(0, 200));
      throw new ProviderDeliveryError("Failed to deliver SMS OTP via Twilio.", "twilio");
    }
    return { provider: "twilio", ok: true };
  }

  if (provider === "msg91") {
    const missing = getMissingKeys(env, ["MSG91_AUTH_KEY", "MSG91_TEMPLATE_ID"]);
    if (missing.length) {
      throw new ProviderConfigError(
        `SMS OTP provider (msg91) is not configured. Missing Worker secret/var: ${missing.join(", ")}.`,
        "msg91",
        missing
      );
    }
    const digitsOnly = String(to).replace(/\D/g, "");
    const res = await fetch("https://control.msg91.com/api/v5/otp", {
      method: "POST",
      headers: {
        authkey: env.MSG91_AUTH_KEY,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        template_id: env.MSG91_TEMPLATE_ID,
        mobile: digitsOnly,
        otp
      })
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.error("[SMS OTP][msg91] Delivery failed:", res.status, detail.slice(0, 200));
      throw new ProviderDeliveryError("Failed to deliver SMS OTP via MSG91.", "msg91");
    }
    return { provider: "msg91", ok: true };
  }

  if (provider === "fast2sms") {
    const missing = getMissingKeys(env, ["FAST2SMS_API_KEY"]);
    if (missing.length) {
      throw new ProviderConfigError(
        `SMS OTP provider (fast2sms) is not configured. Missing Worker secret/var: ${missing.join(", ")}.`,
        "fast2sms",
        missing
      );
    }
    const digits10 = String(to).replace(/\D/g, "").slice(-10);
    const res = await fetch("https://www.fast2sms.com/dev/bulkV2", {
      method: "POST",
      headers: {
        authorization: env.FAST2SMS_API_KEY,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        route: "otp",
        variables_values: otp,
        numbers: digits10
      })
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.error("[SMS OTP][fast2sms] Delivery failed:", res.status, detail.slice(0, 200));
      throw new ProviderDeliveryError("Failed to deliver SMS OTP via Fast2SMS.", "fast2sms");
    }
    return { provider: "fast2sms", ok: true };
  }

  if (provider === "custom") {
    const missing = getMissingKeys(env, ["SMS_API_URL", "SMS_API_KEY", "SMS_FROM"]);
    if (missing.length) {
      throw new ProviderConfigError(
        `SMS OTP provider (custom) is not configured. Missing Worker secret/var: ${missing.join(", ")}.`,
        "custom",
        missing
      );
    }
    const res = await fetch(env.SMS_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.SMS_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: env.SMS_FROM,
        to,
        message
      })
    });
    if (!res.ok) {
      console.error("[SMS OTP][custom] Delivery failed:", res.status);
      throw new ProviderDeliveryError("Failed to deliver SMS OTP via custom provider.", "custom");
    }
    return { provider: "custom", ok: true };
  }

  throw new ProviderConfigError(
    `Unsupported SMS_PROVIDER "${provider}". Use twilio, msg91, fast2sms, or custom.`,
    provider,
    ["SMS_PROVIDER"]
  );
}

/**
 * Checks whether email and SMS providers have required credentials present,
 * WITHOUT making external HTTP calls or sending anything.
 */
export function getProviderConfigStatus(env) {
  const emailProvider = String(env.EMAIL_PROVIDER || "resend").trim().toLowerCase();
  const smsProvider = String(env.SMS_PROVIDER || "twilio").trim().toLowerCase();

  const emailRequired = {
    resend: ["RESEND_API_KEY", "EMAIL_FROM"],
    sendgrid: ["SENDGRID_API_KEY", "EMAIL_FROM"],
    mailgun: ["MAILGUN_API_KEY", "MAILGUN_DOMAIN", "EMAIL_FROM"],
    brevo: ["BREVO_API_KEY", "EMAIL_FROM"],
    custom: ["EMAIL_API_URL", "EMAIL_API_KEY", "EMAIL_FROM"]
  };

  const smsRequired = {
    twilio: ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM_NUMBER"],
    msg91: ["MSG91_AUTH_KEY", "MSG91_TEMPLATE_ID"],
    fast2sms: ["FAST2SMS_API_KEY"],
    custom: ["SMS_API_URL", "SMS_API_KEY", "SMS_FROM"]
  };

  const missingEmail = emailRequired[emailProvider]
    ? getMissingKeys(env, emailRequired[emailProvider])
    : ["EMAIL_PROVIDER"];
  const missingSms = smsRequired[smsProvider]
    ? getMissingKeys(env, smsRequired[smsProvider])
    : ["SMS_PROVIDER"];

  return {
    email: {
      provider: emailProvider,
      configured: missingEmail.length === 0,
      missingKeys: missingEmail
    },
    sms: {
      provider: smsProvider,
      configured: missingSms.length === 0,
      missingKeys: missingSms
    }
  };
}
