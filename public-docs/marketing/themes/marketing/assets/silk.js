(() => {
  'use strict';

  window.gdCopy = async (codeNode, feedbackNode, failMessage = 'Copy manually.') => {
    try {
      await navigator.clipboard.writeText(codeNode.textContent);
    } catch {
      const selection = window.getSelection();
      selection.selectAllChildren(codeNode);
      if (!document.execCommand('copy')) {
        feedbackNode.textContent = failMessage;
        return;
      }
      selection.removeAllRanges();
    }
    feedbackNode.textContent = 'Copied';
  };

  for (const form of document.querySelectorAll('form.gd-form[data-gd-local-preview]')) {
    const status = form.querySelector('[role="status"]');
    if (!status) continue;
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const title = String(new FormData(form).get('title') || '').trim();
      status.textContent = title ? `Preview ready for \u201c${title}\u201d.` : 'Preview ready.';
    });
    form.addEventListener('input', () => { status.textContent = ''; });
  }

  const canvas = document.querySelector('canvas.gd-silk');
  const ctx = canvas?.getContext('2d', { alpha: false });
  if (!ctx) return;

  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  let frame = 0, last = 0, scrollPos = window.scrollY, position = scrollPos;
  let end = 0, viewW = 0, viewH = 0, count = 0, ink;
  let curveAlpha = new Float32Array(0);
  let xCoords = new Float32Array(9);

  // Shared tangents connect the two shoulders to the crest without crossing lines.
  function silk(time) {
    if (!viewW || !viewH || document.hidden) return;
    const still = reduced.matches;
    const elapsed = Math.min(64, Math.max(0, time - last));
    last = time;
    const target = Math.min(end, Math.max(0, scrollPos));
    position = still ? target : position + (target - position) * (1 - Math.exp(-elapsed / 260));
    const distance = Math.min(position, end - position);
    const strength = Math.max(0, 1 - distance / (viewH * 1.25));
    const phase = still ? 0 : time * 0.00034 + (position / viewH) * 0.88;
    const mobile = viewW < 800;
    const mid = 0.5 + 0.064 * Math.sin(phase);
    const lift = (mobile ? 0.12 : 0) - 0.055 * Math.tanh((target - position) / viewH);
    const baseAlpha = (0.17 + 0.83 * strength * strength) * (mobile ? 0.72 : 1);
    const x5 = viewW * (mid - 0.1), x6 = viewW * mid, x7 = viewW * (mid + 0.1);
    const [x1, x2, x3, x4, x8, x9, x10, x11, xEnd] = xCoords;

    ctx.globalAlpha = 1;
    ctx.fillRect(0, 0, viewW, viewH);

    for (let n = 0; n < count; n++) {
      const t = n / count;
      const ripple = phase + t * 0.85;
      const yL = viewH * (0.33 + 0.68 * t + lift + 0.077 * Math.sin(ripple));
      const yR = viewH * (0.36 + 0.68 * t + lift + 0.08 * Math.sin(ripple + 1.7));
      const yV = viewH * (0.81 + 0.35 * t + lift + 0.065 * Math.cos(ripple));
      const yC = viewH * (0.57 + 0.42 * t + lift + 0.11 * Math.sin(ripple - 1.1));
      const yRet = viewH * (0.79 + 0.39 * t + lift + 0.07 * Math.sin(ripple - 2.3));

      ctx.globalAlpha = baseAlpha * curveAlpha[n];
      ctx.beginPath();
      ctx.moveTo(-1, yL);
      ctx.bezierCurveTo(x1, yL, x2, yV, x3, yV);
      ctx.bezierCurveTo(x4, yV, x5, yC, x6, yC);
      ctx.bezierCurveTo(x7, yC, x8, yRet, x9, yRet);
      ctx.bezierCurveTo(x10, yRet, x11, yR, xEnd, yR);
      ctx.stroke();
    }

    if (!still) frame = requestAnimationFrame(silk);
  }

  function refresh() {
    cancelAnimationFrame(frame);
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    const density = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(width * density);
    const h = Math.round(height * density);
    if (!ink || canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      ctx.setTransform(w / width, 0, 0, h / height, 0, 0);
      ink = ctx.createLinearGradient(0, 0, width, 0);
      for (const [stop, color] of [[0, '#8ddaff'], [0.22, '#5cb7f990'], [0.46, '#92dfff45'], [0.54, '#ffccab45'], [0.78, '#f5986190'], [1, '#ffc195']]) {
        ink.addColorStop(stop, color);
      }
      ctx.fillStyle = '#070c12';
      ctx.strokeStyle = ink;
      ctx.lineWidth = 1.35;
    }
    viewW = width;
    viewH = height;
    xCoords = Float32Array.from([0.15, 0.12, 0.25, 0.35, 0.65, 0.75, 0.88, 0.85], (k) => width * k);
    xCoords = Float32Array.from([...xCoords, width + 1]);
    const nextCount = Math.min(45, Math.floor(height / 20), Math.floor(width / 22));
    if (nextCount !== count) {
      count = nextCount;
      curveAlpha = Float32Array.from({ length: count }, (_, n) => 0.09 + 0.49 * Math.sin((Math.PI * n) / count));
    }
    scrollPos = window.scrollY;
    end = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    if (!document.hidden) {
      last = performance.now();
      frame = requestAnimationFrame(silk);
    }
  }

  window.addEventListener('resize', refresh);
  window.addEventListener('scroll', () => { scrollPos = window.scrollY; if (reduced.matches) refresh(); }, { passive: true });
  document.addEventListener('visibilitychange', () => (document.hidden ? cancelAnimationFrame(frame) : refresh()));
  if (typeof ResizeObserver === 'function') new ResizeObserver(refresh).observe(document.body);
  reduced.addEventListener('change', refresh);
  refresh();
})();
