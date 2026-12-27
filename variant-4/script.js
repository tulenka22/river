/* Речная тропа: активная остановка, подпись в топбаре, прогресс чтения.
   Без скрипта: ссылки, маршрут и :target-подсветка. */
(() => {
  const stops = [...document.querySelectorAll('.stop[data-stop]')];
  const links = [...document.querySelectorAll('.rail__link[data-stop], .route__link[data-stop]')];
  const now = document.getElementById('nowText');
  const fill = document.getElementById('progressFill');
  let current = '';

  const activate = (id) => {
    if (!id || id === current) return;
    current = id;
    const stop = stops.find((s) => s.id === id);
    if (!stop) return;
    const num = stop.dataset.stop;
    stops.forEach((s) => s.classList.toggle('is-current', s === stop));
    links.forEach((a) => {
      const on = a.dataset.stop === num;
      a.classList.toggle('is-active', on);
      if (on) a.setAttribute('aria-current', 'location');
      else a.removeAttribute('aria-current');
    });
    if (now) now.textContent = num + ' / 0' + stops.length + ' · ' + stop.dataset.title;
  };

  /* IO: полоса 42–50% экрана; активна остановка выше линии 45%. */
  const pick = () => {
    const line = innerHeight * 0.45;
    let found = '';
    stops.forEach((s) => { if (s.getBoundingClientRect().top <= line) found = s.id; });
    if (found) activate(found);
  };
  if ('IntersectionObserver' in window && stops.length) {
    const io = new IntersectionObserver(pick, { rootMargin: '-42% 0px -50% 0px', threshold: 0 });
    stops.forEach((s) => io.observe(s));
  }

  /* Пересчёт после шрифтов и перехода по якорю. */
  const settle = () => {
    pick();
    const target = location.hash && document.getElementById(location.hash.slice(1));
    if (!target) return;
    target.scrollIntoView({ behavior: 'instant', block: 'start' });
    pick();
  };
  addEventListener('load', settle, { once: true });
  if (document.fonts) document.fonts.ready.then(settle);

  /* Прогресс чтения — линия 3px в топбаре. */
  if (fill) {
    let ticking = false;
    const update = () => {
      ticking = false;
      const max = document.documentElement.scrollHeight - innerHeight;
      const progress = max > 0 ? Math.min(1, Math.max(0, scrollY / max)) : 0;
      fill.style.transform = 'scaleX(' + progress.toFixed(4) + ')';
    };
    const onScroll = () => {
      if (!ticking) { ticking = true; requestAnimationFrame(update); }
    };
    update();
    addEventListener('scroll', onScroll, { passive: true });
  }
})();
