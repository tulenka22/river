/* Северный альманах: прогресс чтения и активная глава (прогрессивное улучшение) */
(() => {
  'use strict';
  const links = [...document.querySelectorAll('.rail [data-toc]')];
  const fill = document.querySelector('[data-progress]');
  const track = document.querySelector('.readerbar__track');
  const now = document.querySelector('[data-readerbar-now]');
  const ids = links.map((a) => a.dataset.toc);
  const sections = ids.map((id) => document.getElementById(id)).filter(Boolean);

  const setActive = (id) => {
    let label = '';
    links.forEach((a) => {
      if (a.dataset.toc === id) {
        a.setAttribute('aria-current', 'location');
        label = a.querySelector('.rail__title').textContent.trim();
      } else a.removeAttribute('aria-current');
    });
    if (now && label && now.textContent !== label) now.textContent = label;
  };

  if ('IntersectionObserver' in window && sections.length) {
    const inView = new Set();
    const io = new IntersectionObserver((entries) => {
      entries.forEach((e) => e.isIntersecting ? inView.add(e.target.id) : inView.delete(e.target.id));
      const id = ids.find((x) => inView.has(x));
      if (id) setActive(id);
    }, { rootMargin: '-12% 0px -78% 0px' });
    sections.forEach((s) => io.observe(s));
  }

  if (fill || track) {
    let raf = 0;
    const update = () => {
      raf = 0;
      const doc = document.documentElement;
      const max = doc.scrollHeight - doc.clientHeight;
      const p = max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0;
      if (fill) fill.style.transform = `scaleX(${p.toFixed(4)})`;
      if (track) track.setAttribute('aria-valuenow', String(Math.round(p * 100)));
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(update); };
    addEventListener('scroll', onScroll, { passive: true });
    addEventListener('resize', onScroll, { passive: true });
    update();
  }
})();
