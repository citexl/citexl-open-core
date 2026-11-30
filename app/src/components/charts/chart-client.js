/**
 * Progressive enhancement for the chart kit. Loaded once by ChartFrame; every chart works without it (the SVG, the
 * tables and the data fallbacks are all server-rendered). This script adds four things, found by attribute:
 *
 *  1. Text sizing. SVG charts are drawn on a fixed viewBox that is scaled to the card. Text would shrink with it, so
 *     each <svg class="ck-svg" data-vbw="640"> gets --ck-k (viewBox width / drawn width) and its text is sized
 *     calc(11px * var(--ck-k)): labels stay about 11px on screen at any width.
 *  2. Hover and focus cards for any element with data-tip="Title\nline\nline" (dots, bars, slices, scatter points).
 *  3. Scrubbing for time charts: <div class="ck-plot" data-xs="x1,x2,..." data-vbw="640" tabindex="0"> over the
 *     svg. Pointer move or Left/Right/Home/End picks the nearest column i, switches on the .ck-focus[data-i] group
 *     in the svg and shows the server-rendered card .ck-cards > [data-i] in the chart's tip.
 *  4. PromptMatrix cells: a click or Enter/Space on button.ck-cell[data-prompt] fires a `matrix-select` CustomEvent
 *     on the chart (bubbles) with detail { promptId, engineId, hits, n }.
 */

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function fit(root) {
  root.querySelectorAll("svg.ck-svg[data-vbw]").forEach((svg) => {
    const vbw = Number(svg.dataset.vbw);
    const apply = () => {
      const w = svg.getBoundingClientRect().width;
      if (!w || !vbw) return;
      svg.style.setProperty("--ck-k", clamp(vbw / w, 0.45, 1.8).toFixed(3));
    };
    apply();
    if ("ResizeObserver" in window) new ResizeObserver(apply).observe(svg);
    else window.addEventListener("resize", apply);
  });
}

/** Place the tip next to an anchor rectangle (viewport coordinates) without leaving the chart card. */
function placeTip(root, tip, a, mode) {
  const r = root.getBoundingClientRect();
  const tw = tip.offsetWidth;
  const th = tip.offsetHeight;
  let left;
  let top;
  if (mode === "side") {
    left = a.right - r.left + 12;
    if (left + tw > r.width - 4) left = a.left - r.left - tw - 12;
    top = a.top - r.top;
  } else {
    left = (a.left + a.right) / 2 - r.left - tw / 2;
    top = a.top - r.top - th - 8;
    if (top < 0) top = a.bottom - r.top + 8;
  }
  left = clamp(left, 4, Math.max(4, r.width - tw - 4));
  top = clamp(top, 0, Math.max(0, r.height - th));
  tip.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
}

function initTips(root, tip) {
  let current = null;
  const show = (el) => {
    const text = el.getAttribute("data-tip");
    if (!text) return;
    current = el;
    tip.textContent = "";
    text.split("\n").forEach((line, i) => {
      const d = document.createElement("div");
      d.className = "ck-tip-line";
      if (i === 0) {
        const s = document.createElement("strong");
        s.textContent = line;
        d.appendChild(s);
      } else d.textContent = line;
      tip.appendChild(d);
    });
    tip.classList.add("is-on");
    placeTip(root, tip, el.getBoundingClientRect(), "above");
  };
  const hide = () => {
    current = null;
    tip.classList.remove("is-on");
  };
  root.addEventListener("pointerover", (e) => {
    const t = e.target.closest && e.target.closest("[data-tip]");
    if (t && root.contains(t)) show(t);
  });
  root.addEventListener("pointerout", (e) => {
    const t = e.target.closest && e.target.closest("[data-tip]");
    if (t && !(e.relatedTarget && t.contains(e.relatedTarget))) hide();
  });
  root.addEventListener("focusin", (e) => {
    const t = e.target.closest && e.target.closest("[data-tip]");
    if (t) show(t);
  });
  root.addEventListener("focusout", (e) => {
    if (e.target.closest && e.target.closest("[data-tip]")) hide();
  });
  root.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && current) hide();
  });
  document.addEventListener("pointerdown", (e) => {
    if (current && !(e.target.closest && e.target.closest("[data-tip]"))) hide();
  });
}

function initScrub(plot, root, tip) {
  const xs = (plot.dataset.xs || "").split(",").map(Number).filter(Number.isFinite);
  const vbw = Number(plot.dataset.vbw);
  const svg = plot.querySelector("svg");
  if (!xs.length || !vbw || !svg) return;
  const focuses = new Map();
  plot.querySelectorAll(".ck-focus[data-i]").forEach((g) => focuses.set(Number(g.dataset.i), g));
  const cards = new Map();
  root.querySelectorAll(".ck-cards > [data-i]").forEach((c) => cards.set(Number(c.dataset.i), c));
  let cur = -1;

  const hide = () => {
    if (cur >= 0 && focuses.get(cur)) focuses.get(cur).classList.remove("is-on");
    cur = -1;
    tip.classList.remove("is-on");
    tip.removeAttribute("aria-live");
  };
  const show = (i, announce) => {
    if (i === cur) return;
    if (cur >= 0 && focuses.get(cur)) focuses.get(cur).classList.remove("is-on");
    cur = i;
    if (focuses.get(i)) focuses.get(i).classList.add("is-on");
    const card = cards.get(i);
    if (!card) return;
    if (announce) tip.setAttribute("aria-live", "polite");
    else tip.removeAttribute("aria-live");
    tip.innerHTML = card.innerHTML;
    tip.classList.add("is-on");
    const rect = svg.getBoundingClientRect();
    const px = rect.left + (xs[i] / vbw) * rect.width;
    const pr = plot.getBoundingClientRect();
    placeTip(root, tip, { left: px, right: px, top: pr.top + 6, bottom: pr.top + 6 }, "side");
  };
  const nearest = (clientX) => {
    const rect = svg.getBoundingClientRect();
    const x = ((clientX - rect.left) / rect.width) * vbw;
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < xs.length; i++) {
      const d = Math.abs(xs[i] - x);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  };

  plot.addEventListener("pointermove", (e) => show(nearest(e.clientX), false));
  plot.addEventListener("pointerdown", (e) => show(nearest(e.clientX), false));
  plot.addEventListener("pointerleave", () => {
    if (document.activeElement !== plot) hide();
  });
  plot.addEventListener("focus", () => {
    if (cur < 0) show(xs.length - 1, true);
  });
  plot.addEventListener("blur", hide);
  plot.addEventListener("keydown", (e) => {
    let i = cur < 0 ? xs.length - 1 : cur;
    if (e.key === "ArrowLeft") i -= 1;
    else if (e.key === "ArrowRight") i += 1;
    else if (e.key === "Home") i = 0;
    else if (e.key === "End") i = xs.length - 1;
    else if (e.key === "Escape") return hide();
    else return;
    e.preventDefault();
    show(clamp(i, 0, xs.length - 1), true);
  });
}

function initMatrix(root) {
  root.addEventListener("click", (e) => {
    const b = e.target.closest && e.target.closest("button.ck-cell[data-prompt]");
    if (!b || b.disabled || b.dataset.na === "1") return;
    root.dispatchEvent(
      new CustomEvent("matrix-select", {
        bubbles: true,
        detail: {
          promptId: b.dataset.prompt,
          engineId: b.dataset.engine,
          hits: Number(b.dataset.hits),
          n: Number(b.dataset.n),
        },
      }),
    );
  });
}

export function initCharts(scope = document) {
  scope.querySelectorAll(".ck").forEach((root) => {
    if (root.dataset.ckInit === "1") return;
    root.dataset.ckInit = "1";
    fit(root);
    const tip = root.querySelector(":scope > .ck-tip");
    if (tip) {
      initTips(root, tip);
      root.querySelectorAll(".ck-plot[data-xs]").forEach((p) => initScrub(p, root, tip));
    }
    if (root.dataset.ck === "matrix") initMatrix(root);
  });
}

initCharts();
