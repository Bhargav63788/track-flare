/**
 * Shared Authentication Frontend Helpers
 */
window.TrackFlareAuth = (function () {
  "use strict";

  async function apiJson(url, options = {}) {
    const res = await fetch(url, {
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        ...(options.headers || {})
      },
      ...options
    });

    let data = {};
    try {
      data = await res.json();
    } catch {
      data = {};
    }
    return { ok: res.ok, status: res.status, data };
  }

  function showAlert(el, message, type = "error") {
    if (!el) return;
    if (!message) {
      el.className = "alert-box";
      el.textContent = "";
      return;
    }
    el.className = `alert-box show ${type}`;
    el.textContent = message;
  }

  function setButtonLoading(btn, loading, label) {
    if (!btn) return;
    if (loading) {
      btn.disabled = true;
      if (!btn.dataset.origHtml) btn.dataset.origHtml = btn.innerHTML;
      btn.innerHTML = `<span class="spinner"></span><span>${label || "Please wait..."}</span>`;
    } else {
      btn.disabled = false;
      if (btn.dataset.origHtml) btn.innerHTML = btn.dataset.origHtml;
    }
  }

  function bindPasswordToggles() {
    document.querySelectorAll("[data-toggle-password]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const targetId = btn.getAttribute("data-toggle-password");
        const input = document.getElementById(targetId);
        if (!input) return;
        const showing = input.type === "text";
        input.type = showing ? "password" : "text";
        btn.setAttribute("aria-label", showing ? "Show password" : "Hide password");
        btn.textContent = showing ? "👁" : "🙈";
      });
    });
  }

  function bindPasswordStrength(inputId, fillId) {
    const input = document.getElementById(inputId);
    const fill = document.getElementById(fillId);
    if (!input || !fill) return;
    input.addEventListener("input", () => {
      const val = input.value || "";
      let score = 0;
      if (val.length >= 8) score++;
      if (/[A-Za-z]/.test(val) && /\d/.test(val)) score++;
      if (/[A-Z]/.test(val) && /[a-z]/.test(val)) score++;
      if (/[^A-Za-z0-9]/.test(val) || val.length >= 12) score++;

      const pct = val.length === 0 ? 0 : Math.min(100, score * 25);
      const colors = ["#ff6b6b", "#ff7b29", "#ffb703", "#14f1c8", "#2ee6a6"];
      fill.style.width = pct + "%";
      fill.style.background = colors[score] || colors[0];
    });
  }

  function startCountdown(btn, seconds, readyLabel) {
    let remaining = seconds;
    btn.disabled = true;
    btn.textContent = `Resend (${remaining}s)`;
    const timer = setInterval(() => {
      remaining--;
      if (remaining <= 0) {
        clearInterval(timer);
        btn.disabled = false;
        btn.textContent = readyLabel || "Resend OTP";
      } else {
        btn.textContent = `Resend (${remaining}s)`;
      }
    }, 1000);
    return timer;
  }

  return {
    apiJson,
    showAlert,
    setButtonLoading,
    bindPasswordToggles,
    bindPasswordStrength,
    startCountdown
  };
})();
