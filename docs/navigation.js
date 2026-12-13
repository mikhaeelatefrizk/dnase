(() => {
  const root = document.documentElement;
  const switches = document.querySelectorAll('.theme-switch');

  function applyTheme(theme) {
    root.dataset.theme = theme;
    const dark = theme === 'dark';
    document.querySelector('meta[name="theme-color"]').content = dark ? '#2b2b2f' : '#f3f1ec';
    for (const button of switches) {
      button.querySelector('span').textContent = theme;
      button.title = `${dark ? 'Dark' : 'Light'} theme. Switch to ${dark ? 'light' : 'dark'} theme`;
      button.setAttribute('aria-label', button.title);
    }
    // Pass only the palette, never the workbench URL or its current section.
    for (const link of document.querySelectorAll('a[data-theme-link]')) {
      const url = new URL(link.href);
      url.searchParams.set('theme', theme);
      link.href = url.href;
    }
    const current = new URL(location.href);
    if (current.searchParams.has('theme') && current.searchParams.get('theme') !== theme) {
      current.searchParams.set('theme', theme);
      history.replaceState(history.state, '', current);
    }
  }
  applyTheme(root.dataset.theme);
  for (const button of switches) {
    button.addEventListener('click', () => {
      root.classList.add('theme-changing');
      applyTheme(root.dataset.theme === 'light' ? 'dark' : 'light');
      requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('theme-changing')));
      try { localStorage.setItem('mr-theme', root.dataset.theme); } catch {}
    });
  }
  window.addEventListener('storage', event => {
    if (event.key === 'mr-theme' && ['dark', 'light'].includes(event.newValue)) applyTheme(event.newValue);
  });

  const menu = document.getElementById('mobile-index');
  const open = document.getElementById('open-index');
  const close = document.getElementById('close-index');
  open.addEventListener('click', () => {
    menu.showModal();
    menu.scrollTop = 0;
    close.focus({ preventScroll: true });
    open.setAttribute('aria-expanded', 'true');
  });
  close.addEventListener('click', () => menu.close());
  menu.addEventListener('close', () => open.setAttribute('aria-expanded', 'false'));
  menu.addEventListener('click', event => {
    const link = event.target.closest('a');
    if (!link || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    menu.close();
    if (link.getAttribute('href').startsWith('#')) {
      requestAnimationFrame(() => document.getElementById(link.hash.slice(1))?.focus({ preventScroll: true }));
    }
  });
  menu.addEventListener('keydown', event => {
    if (event.key !== 'Tab') return;
    const items = menu.querySelectorAll('a,button');
    const first = items[0], last = items[items.length - 1];
    if (document.activeElement === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  });
  matchMedia('(min-width:64rem)').addEventListener('change', event => {
    if (event.matches && menu.open) menu.close();
  });

  const sections = [...document.querySelectorAll('.rail-links a')].map(link =>
    document.getElementById(link.hash.slice(1)));
  const links = document.querySelectorAll('.rail-links a, .index-page nav a');
  const progress = document.querySelector('.read-progress');
  let queued = false;
  function measure() {
    queued = false;
    const max = Math.max(1, root.scrollHeight - innerHeight);
    progress.style.transform = `scaleX(${Math.min(1, Math.max(0, scrollY / max))})`;
    const threshold = Math.min(240, innerHeight * 0.34);
    let active = sections[0], highest = -Infinity;
    for (const section of sections) {
      const top = section.getBoundingClientRect().top;
      // The viewer and the annotation controls share a row on wide screens.
      if (top <= threshold && (top > highest || (top === highest && location.hash === '#' + section.id))) {
        highest = top;
        active = section;
      }
    }
    if (scrollY >= max - 2) {
      const target = sections.find(section => location.hash === '#' + section.id);
      active = target && target.getBoundingClientRect().top >= 0 ? target : sections.at(-1);
    }
    for (const link of links) {
      if (link.hash === '#' + active.id) link.setAttribute('aria-current', 'location');
      else link.removeAttribute('aria-current');
    }
  }
  function schedule() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(measure);
  }
  window.addEventListener('scroll', schedule, { passive: true });
  for (const event of ['hashchange', 'resize', 'pageshow']) window.addEventListener(event, schedule);
  if (window.ResizeObserver) new ResizeObserver(schedule).observe(document.body);
  root.classList.add('ready');
  measure();
})();
