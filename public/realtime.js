/**
 * Lightweight Native WebSocket Real-Time Client (Socket.IO-Compatible Interface)
 *
 * Connects to the Cloudflare Durable Object WebSocket endpoint (`/ws`) while
 * exposing the exact `io()`, `.on()`, `.off()`, `.emit()`, `.connected`, and
 * `.disconnect()` interface expected by track.html and conductor.html.
 */
(function () {
  "use strict";

  class RealtimeSocket {
    constructor(url, options = {}) {
      this.url = url;
      this.options = options || {};
      this.listeners = new Map();
      this.ws = null;
      this.connected = false;
      this.manualClose = false;
      this.reconnectAttempts = 0;
      this.maxReconnectAttempts =
        typeof options.reconnectionAttempts === "number" ? options.reconnectionAttempts : Infinity;
      this.reconnectDelay =
        typeof options.reconnectionDelay === "number" ? options.reconnectionDelay : 2000;
      this.reconnectTimer = null;
      this.pingTimer = null;

      this._connect();
    }

    _connect() {
      if (this.manualClose) return;

      try {
        const ws = new WebSocket(this.url);
        this.ws = ws;

        ws.addEventListener("open", () => {
          this.connected = true;
          this.reconnectAttempts = 0;
          this._startPing();
          this._dispatch("connect");
        });

        ws.addEventListener("message", (evt) => {
          if (typeof evt.data !== "string") return;
          if (evt.data === "pong") return;

          let parsed;
          try {
            parsed = JSON.parse(evt.data);
          } catch {
            return;
          }

          if (parsed && parsed.event) {
            if (parsed.event === "pong") return;
            this._dispatch(parsed.event, parsed.data);
          }
        });

        ws.addEventListener("close", () => {
          const wasConnected = this.connected;
          this.connected = false;
          this._stopPing();
          if (wasConnected) {
            this._dispatch("disconnect");
          }
          if (!this.manualClose) {
            this._scheduleReconnect();
          }
        });

        ws.addEventListener("error", (err) => {
          this._dispatch("connect_error", err);
        });
      } catch (err) {
        this._dispatch("connect_error", err);
        this._scheduleReconnect();
      }
    }

    _startPing() {
      this._stopPing();
      this.pingTimer = setInterval(() => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          try {
            this.ws.send("ping");
          } catch {
            // Ignore transient close
          }
        }
      }, 25000);
    }

    _stopPing() {
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
    }

    _scheduleReconnect() {
      if (this.reconnectTimer || this.manualClose) return;
      if (this.reconnectAttempts >= this.maxReconnectAttempts) return;

      this.reconnectAttempts++;
      const delay = Math.min(this.reconnectDelay * Math.pow(1.25, Math.min(this.reconnectAttempts - 1, 6)), 10000);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this._connect();
      }, delay);
    }

    _dispatch(event, data) {
      const handlers = this.listeners.get(event);
      if (!handlers || handlers.size === 0) return;
      for (const fn of handlers) {
        try {
          fn(data);
        } catch (err) {
          console.error(`[RealtimeSocket] Listener error for "${event}":`, err);
        }
      }
    }

    on(event, handler) {
      if (typeof handler !== "function") return this;
      if (!this.listeners.has(event)) {
        this.listeners.set(event, new Set());
      }
      this.listeners.get(event).add(handler);
      return this;
    }

    off(event, handler) {
      if (!this.listeners.has(event)) return this;
      if (!handler) {
        this.listeners.delete(event);
      } else {
        this.listeners.get(event).delete(handler);
      }
      return this;
    }

    emit(event, data) {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(JSON.stringify({ event, data }));
        } catch (err) {
          this._dispatch("connect_error", err);
        }
      }
      return this;
    }

    disconnect() {
      this.manualClose = true;
      this._stopPing();
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.connected = false;
      if (this.ws) {
        try {
          this.ws.close(1000, "Client disconnect");
        } catch {
          // Ignore
        }
        this.ws = null;
      }
      return this;
    }

    close() {
      return this.disconnect();
    }
  }

  window.io = function io(urlOrOptions, maybeOptions) {
    let options = {};
    let wsUrl;

    if (typeof urlOrOptions === "string") {
      options = maybeOptions || {};
      const parsed = new URL(urlOrOptions, window.location.href);
      parsed.protocol = parsed.protocol === "https:" ? "wss:" : parsed.protocol === "http:" ? "ws:" : parsed.protocol;
      if (!parsed.pathname || parsed.pathname === "/") {
        parsed.pathname = "/ws";
      }
      wsUrl = parsed.toString();
    } else {
      options = urlOrOptions || {};
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      wsUrl = `${protocol}//${window.location.host}/ws`;
    }

    return new RealtimeSocket(wsUrl, options);
  };
})();
