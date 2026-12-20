// Measure only on interaction. The glass moves between controls while the
// labels stay put. No pointer tracking or animation loop when idle.
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
document.addEventListener(
  "click",
  (event) => {
    const next = event.target.closest(".segmented > button, .tabs > button");
    if (!next || reduced.matches) return;
    const group = next.parentElement;
    const current = group.querySelector('[aria-pressed="true"]');
    if (!current || current === next) return;
    const old = current.getBoundingClientRect();
    const index = [...group.children].indexOf(next);
    requestAnimationFrame(() => {
      // Filters can rebuild their button list as a result of selection.
      const active = group.children[index];
      if (!active?.isConnected || active.getAttribute("aria-pressed") !== "true") return;
      const rect = active.getBoundingClientRect();
      if (!rect.width || Math.abs(old.y - rect.y) > 6) return;
      active.style.setProperty("--origin-x", old.x - rect.x + "px");
      active.style.setProperty("--ratio", old.width / rect.width);
      active.classList.add("glide");
      active.addEventListener("animationend", () => active.classList.remove("glide"), { once: true });
    });
  },
  true,
);

// A short, directional return on release. The native active state handles the
// press and focus, including when a control is removed during an SSE update.
document.addEventListener("pointerup", (event) => {
  const button = event.target.closest(".btn,.icon,.nav,.donut,.legend-list button");
  if (!button || reduced.matches || event.button !== 0 || !button.matches(":active")) return;
  const scale = button.matches(".icon") ? 0.86 : 0.955;
  button.animate(
    [
      { scale: `${scale}` },
      { scale: "1.026", offset: 0.44 },
      { scale: ".995", offset: 0.78 },
      { scale: "1" },
    ],
    { duration: 310, easing: "ease-out" },
  );
});

// Stay anchored to the control (or row) that opened each dialog. Reuse the
// same origin on the way back, even when the pointer moved to the close icon.
let lastAnchor;
document.addEventListener(
  "click",
  (event) => {
    const target = event.target.closest("button, a, tr, .inspectable");
    if (!target) return;
    const rect = target.getBoundingClientRect();
    lastAnchor = {
      x: event.detail ? event.clientX : rect.x + rect.width / 2,
      y: event.detail ? event.clientY : rect.y + rect.height / 2,
      time: performance.now(),
    };
  },
  true,
);
for (const dialog of document.querySelectorAll("dialog")) {
  dialog.addEventListener("beforetoggle", (e) => {
    if (e.newState !== "open") return;
    const from = lastAnchor && performance.now() - lastAnchor.time < 4500 ? lastAnchor : null;
    dialog.style.setProperty("--start-x", (from ? from.x - innerWidth / 2 : 0) + "px");
    dialog.style.setProperty("--start-y", (from ? from.y - innerHeight / 2 : 0) + "px");
  });
}

// Keep node identity, scroll and keyboard focus across SSE updates. Measure
// positions only for small lists whose priority order has actually changed.
export function arrange(parent, jobs, render) {
  const rows = [...parent.children];
  const next = jobs.map((j) => j.id);
  const moved = rows.length && rows.some((el, i) => el.dataset.job !== next[i]);
  const animate = moved && !reduced.matches && rows.length <= 60 && jobs.length <= 60;
  const prior = new Map(rows.map((el) => [el.dataset.job, { el, y: animate ? el.offsetTop : 0 }]));
  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i];
    const old = prior.get(job.id)?.el;
    const el = render(job, old);
    if (old !== el) {
      el.dataset.job = job.id;
      if (old) {
        const focused = old === document.activeElement;
        old.replaceWith(el);
        if (focused) el.focus({ preventScroll: true });
      }
    }
    if (parent.children[i] !== el) parent.insertBefore(el, parent.children[i] || null);
  }
  while (parent.children.length > jobs.length) parent.lastChild.remove();
  if (!animate) return;
  for (const el of parent.children) {
    const before = prior.get(el.dataset.job);
    if (!before) continue;
    const dy = before.y - el.offsetTop;
    if (dy)
      el.animate([{ translate: "0 " + dy + "px" }, { translate: "0 0" }], {
        duration: 360,
        easing: "cubic-bezier(.2,.93,.28,1.05)",
      });
  }
}
