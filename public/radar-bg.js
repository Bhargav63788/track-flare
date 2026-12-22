/**
 * Lightweight Live Radar City Map Background Animation (Canvas 2D)
 *
 * Purely decorative ambient visualization:
 * - Dark navy stylized city road network & blocks
 * - Glowing cyan/turquoise primary bus routes & amber/orange alternative routes
 * - Smooth animated bus icons gliding along routes
 * - Pulsating location markers & glowing route intersections
 * - Subtle rotating radar scan sweep
 * - Zero fake operational statistics
 */
(function () {
  "use strict";

  const canvas = document.getElementById("radarCanvas");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const prefersReduced =
    window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  let width = 0;
  let height = 0;
  let dpr = 1;
  let rafId = null;
  let paused = false;
  let lastTime = 0;
  let elapsed = 0;

  // Normalized route polylines (0..1 space) mapped cleanly to any viewport aspect ratio
  const ROUTES = [
    {
      color: "#00e5ff",
      glow: "rgba(0, 229, 255, 0.36)",
      width: 2.6,
      points: [
        [-0.04, 0.28], [0.14, 0.28], [0.22, 0.34], [0.34, 0.34],
        [0.44, 0.44], [0.56, 0.44], [0.68, 0.36], [0.84, 0.36], [1.04, 0.28]
      ],
      buses: [
        { t: 0.08, speed: 0.022, dir: 1 },
        { t: 0.62, speed: 0.019, dir: -1 }
      ]
    },
    {
      color: "#14f1c8",
      glow: "rgba(20, 241, 200, 0.32)",
      width: 2.2,
      points: [
        [0.16, -0.04], [0.18, 0.18], [0.22, 0.34], [0.24, 0.56],
        [0.34, 0.68], [0.52, 0.72], [0.68, 0.64], [0.78, 0.82], [0.88, 1.04]
      ],
      buses: [
        { t: 0.22, speed: 0.018, dir: 1 },
        { t: 0.76, speed: 0.021, dir: -1 }
      ]
    },
    {
      color: "#00c8ff",
      glow: "rgba(0, 200, 255, 0.28)",
      width: 2.0,
      points: [
        [0.64, -0.04], [0.62, 0.18], [0.68, 0.36], [0.68, 0.64],
        [0.58, 0.82], [0.54, 1.04]
      ],
      buses: [{ t: 0.38, speed: 0.024, dir: 1 }]
    },
    {
      color: "#ffb703",
      glow: "rgba(255, 183, 3, 0.28)",
      width: 1.9,
      points: [
        [-0.04, 0.74], [0.18, 0.72], [0.34, 0.68], [0.44, 0.44],
        [0.62, 0.18], [0.82, 0.16], [1.04, 0.12]
      ],
      buses: [{ t: 0.16, speed: 0.02, dir: 1 }]
    },
    {
      color: "#ff7b29",
      glow: "rgba(255, 123, 41, 0.26)",
      width: 1.8,
      points: [
        [0.36, -0.04], [0.36, 0.14], [0.34, 0.34], [0.24, 0.56],
        [0.14, 0.82], [0.12, 1.04]
      ],
      buses: [{ t: 0.55, speed: 0.017, dir: -1 }]
    },
    {
      color: "#14f1c8",
      glow: "rgba(20, 241, 200, 0.22)",
      width: 1.6,
      points: [
        [0.44, 0.44], [0.56, 0.56], [0.76, 0.54], [0.9, 0.6], [1.04, 0.58]
      ],
      buses: [{ t: 0.3, speed: 0.026, dir: 1 }]
    }
  ];

  // Key glowing intersections / pulsating radar nodes
  const INTERSECTIONS = [
    { x: 0.22, y: 0.34, color: "#00e5ff", phase: 0.0 },
    { x: 0.34, y: 0.34, color: "#14f1c8", phase: 1.4 },
    { x: 0.44, y: 0.44, color: "#00e5ff", phase: 2.1 },
    { x: 0.68, y: 0.36, color: "#00e5ff", phase: 0.8 },
    { x: 0.24, y: 0.56, color: "#ff7b29", phase: 3.0 },
    { x: 0.34, y: 0.68, color: "#ffb703", phase: 1.9 },
    { x: 0.68, y: 0.64, color: "#14f1c8", phase: 2.7 },
    { x: 0.62, y: 0.18, color: "#ffb703", phase: 0.4 },
    { x: 0.84, y: 0.36, color: "#00e5ff", phase: 3.6 },
    { x: 0.18, y: 0.72, color: "#ffb703", phase: 2.3 }
  ];

  let roadLayer = null;

  function resize() {
    width = window.innerWidth;
    height = window.innerHeight;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    buildStaticCityLayer();
  }

  // Pre-render dark navy map blocks & street grid once per resize for silky performance
  function buildStaticCityLayer() {
    const off = document.createElement("canvas");
    off.width = width;
    off.height = height;
    const o = off.getContext("2d");

    // Deep navy gradient
    const bg = o.createRadialGradient(
      width * 0.5,
      height * 0.46,
      Math.min(width, height) * 0.08,
      width * 0.5,
      height * 0.5,
      Math.max(width, height) * 0.8
    );
    bg.addColorStop(0, "#0b203b");
    bg.addColorStop(0.55, "#071426");
    bg.addColorStop(1, "#040a14");
    o.fillStyle = bg;
    o.fillRect(0, 0, width, height);

    // Subtle city blocks
    const blockStepX = Math.max(54, Math.floor(width / 22));
    const blockStepY = Math.max(54, Math.floor(height / 14));
    o.fillStyle = "rgba(18, 42, 72, 0.34)";
    for (let x = -blockStepX; x < width + blockStepX; x += blockStepX) {
      for (let y = -blockStepY; y < height + blockStepY; y += blockStepY) {
        const hash = Math.abs(Math.sin(x * 12.9898 + y * 78.233) * 43758.5453) % 1;
        if (hash > 0.28) {
          const pad = 6 + (hash * 5);
          o.fillRect(x + pad, y + pad, blockStepX - pad * 2, blockStepY - pad * 2);
        }
      }
    }

    // Secondary street grid
    o.strokeStyle = "rgba(56, 114, 168, 0.16)";
    o.lineWidth = 1;
    o.beginPath();
    for (let x = 0; x <= width; x += blockStepX) {
      o.moveTo(x + 0.5, 0);
      o.lineTo(x + 0.5, height);
    }
    for (let y = 0; y <= height; y += blockStepY) {
      o.moveTo(0, y + 0.5);
      o.lineTo(width, y + 0.5);
    }
    o.stroke();

    // Diagonal arterial avenues for organic urban map feel
    o.strokeStyle = "rgba(74, 146, 204, 0.2)";
    o.lineWidth = 2;
    o.beginPath();
    o.moveTo(0, height * 0.88);
    o.lineTo(width * 0.92, height * 0.04);
    o.moveTo(width * 0.08, 0);
    o.lineTo(width * 0.96, height);
    o.moveTo(0, height * 0.48);
    o.quadraticCurveTo(width * 0.5, height * 0.34, width, height * 0.52);
    o.stroke();

    // Subtle radar concentric rings around center hub
    const cx = width * 0.5;
    const cy = height * 0.5;
    const maxR = Math.min(width, height) * 0.62;
    o.strokeStyle = "rgba(0, 229, 255, 0.07)";
    o.lineWidth = 1;
    for (let i = 1; i <= 4; i++) {
      o.beginPath();
      o.arc(cx, cy, (maxR / 4) * i, 0, Math.PI * 2);
      o.stroke();
    }

    roadLayer = off;
  }

  function getPointAndAngle(points, t) {
    const segs = [];
    let total = 0;
    for (let i = 0; i < points.length - 1; i++) {
      const ax = points[i][0] * width;
      const ay = points[i][1] * height;
      const bx = points[i + 1][0] * width;
      const by = points[i + 1][1] * height;
      const len = Math.hypot(bx - ax, by - ay);
      segs.push({ ax, ay, bx, by, len });
      total += len;
    }

    let target = Math.max(0, Math.min(1, t)) * total;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (target <= s.len || i === segs.length - 1) {
        const localT = s.len > 0 ? target / s.len : 0;
        return {
          x: s.ax + (s.bx - s.ax) * localT,
          y: s.ay + (s.by - s.ay) * localT,
          angle: Math.atan2(s.by - s.ay, s.bx - s.ax)
        };
      }
      target -= s.len;
    }
    return { x: 0, y: 0, angle: 0 };
  }

  function drawRoutes() {
    for (const r of ROUTES) {
      // Soft outer bloom
      ctx.save();
      ctx.beginPath();
      r.points.forEach((pt, idx) => {
        const x = pt[0] * width;
        const y = pt[1] * height;
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.strokeStyle = r.glow;
      ctx.lineWidth = r.width * 4.2;
      ctx.stroke();

      // Core glowing route line
      ctx.strokeStyle = r.color;
      ctx.lineWidth = r.width;
      ctx.globalAlpha = 0.85;
      ctx.stroke();
      ctx.restore();
    }
  }

  function drawIntersections(t) {
    for (const n of INTERSECTIONS) {
      const x = n.x * width;
      const y = n.y * height;
      const pulse = (t * 0.75 + n.phase) % 1;
      const ringR = 5 + pulse * 24;

      ctx.save();
      ctx.beginPath();
      ctx.arc(x, y, ringR, 0, Math.PI * 2);
      ctx.strokeStyle = n.color;
      ctx.lineWidth = 1.5;
      ctx.globalAlpha = (1 - pulse) * 0.55;
      ctx.stroke();

      ctx.globalAlpha = 0.9;
      ctx.fillStyle = n.color;
      ctx.beginPath();
      ctx.arc(x, y, 4, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(x, y, 1.8, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  function drawBusIcon(x, y, angle, color) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);

    // Subtle headlight cone
    const cone = ctx.createLinearGradient(6, 0, 26, 0);
    cone.addColorStop(0, "rgba(255, 255, 255, 0.35)");
    cone.addColorStop(1, "rgba(255, 255, 255, 0)");
    ctx.fillStyle = cone;
    ctx.beginPath();
    ctx.moveTo(6, -3);
    ctx.lineTo(26, -9);
    ctx.lineTo(26, 9);
    ctx.lineTo(6, 3);
    ctx.closePath();
    ctx.fill();

    // Glowing halo
    ctx.shadowColor = color;
    ctx.shadowBlur = 14;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.roundRect(-9, -4.5, 18, 9, 3);
    ctx.fill();

    // Windshield & roof highlight
    ctx.shadowBlur = 0;
    ctx.fillStyle = "#061426";
    ctx.fillRect(3.5, -3.2, 3, 6.4);
    ctx.fillStyle = "rgba(255, 255, 255, 0.85)";
    ctx.fillRect(-6, -2.2, 7.5, 4.4);
    ctx.restore();
  }

  function drawRadarSweep(t) {
    const cx = width * 0.5;
    const cy = height * 0.5;
    const maxR = Math.max(width, height) * 0.62;
    const angle = (t * 0.42) % (Math.PI * 2);
    const arcSpan = 0.55;

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(angle);

    const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, maxR);
    grad.addColorStop(0, "rgba(0, 229, 255, 0.1)");
    grad.addColorStop(0.6, "rgba(0, 229, 255, 0.04)");
    grad.addColorStop(1, "rgba(0, 229, 255, 0)");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.arc(0, 0, maxR, -arcSpan, 0);
    ctx.closePath();
    ctx.fill();

    // Leading radar beam line
    ctx.strokeStyle = "rgba(0, 229, 255, 0.25)";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(maxR, 0);
    ctx.stroke();
    ctx.restore();
  }

  function renderFrame(ts) {
    if (paused) return;
    if (!lastTime) lastTime = ts;
    const dt = Math.min((ts - lastTime) / 1000, 0.05);
    lastTime = ts;
    if (!prefersReduced) elapsed += dt;

    if (roadLayer) ctx.drawImage(roadLayer, 0, 0);
    drawRadarSweep(elapsed);
    drawRoutes();
    drawIntersections(elapsed);

    for (const r of ROUTES) {
      for (const b of r.buses) {
        if (!prefersReduced) {
          b.t += b.speed * dt * b.dir;
          if (b.t > 1) b.t = 0;
          if (b.t < 0) b.t = 1;
        }
        const pos = getPointAndAngle(r.points, b.t);
        drawBusIcon(pos.x, pos.y, b.dir > 0 ? pos.angle : pos.angle + Math.PI, r.color);
      }
    }

    if (!prefersReduced) {
      rafId = requestAnimationFrame(renderFrame);
    }
  }

  window.addEventListener("resize", () => {
    resize();
    if (prefersReduced) renderFrame(performance.now());
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      paused = true;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    } else {
      paused = false;
      lastTime = 0;
      if (!prefersReduced) rafId = requestAnimationFrame(renderFrame);
    }
  });

  resize();
  rafId = requestAnimationFrame(renderFrame);
})();
