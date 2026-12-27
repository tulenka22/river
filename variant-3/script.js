/** Прогресс чтения (линия под шапкой) и aria-current для «Указателя» и «Источников». Без JS всё работает. */
(() => {
  const bar = document.querySelector('.progress__bar');
  const spies = [...document.querySelectorAll('[data-spy]')]
    .map((link) => [link, document.querySelector(link.getAttribute('href'))])
    .filter(([, target]) => target);
  const spyTargets = spies.map(([, target]) => target);
  let frame = 0;

  const update = () => {
    frame = 0;
    const root = document.documentElement;
    const max = root.scrollHeight - root.clientHeight;
    const ratio = max > 0 ? Math.min(1, Math.max(0, root.scrollTop / max)) : 0;
    if (bar) bar.style.transform = `scaleX(${ratio.toFixed(4)})`;
    const atBottom = root.scrollTop + window.innerHeight >= root.scrollHeight - 2;
    for (const [link, target] of spies) {
      const rect = target.getBoundingClientRect();
      const active = (rect.top <= 120 && rect.bottom > 120)
        || (atBottom && target === spyTargets[spyTargets.length - 1]);
      if (active) link.setAttribute('aria-current', 'location');
      else link.removeAttribute('aria-current');
    }
  };

  const request = () => {
    if (!frame) frame = requestAnimationFrame(update);
  };

  addEventListener('scroll', request, { passive: true });
  addEventListener('resize', request);
  addEventListener('load', request);
  update();
})();
