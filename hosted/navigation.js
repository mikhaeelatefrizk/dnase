(() => {
  const root = document.documentElement;
  const switches = document.querySelectorAll('.theme-switch');
  // Every tool page has a #status element, and its script sets data-started once it runs.
  // The wording must be true of whichever page this is.
  const startup = document.getElementById('status');
  if (startup) setTimeout(() => {
    if (startup.dataset.started) return;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'button button-quiet';
    retry.textContent = 'Reload page';
    retry.onclick = () => location.reload();
    startup.replaceChildren('This page has not finished starting, so its tools are not ready. Check your connection. ',retry);
  }, 12000);

  // Only the project name and palette travel to the optional account page.
  for (const back of document.querySelectorAll('.spine > .back, .index-page > .back')) {
    const link = document.createElement('a');
    link.className = 'account-link';
    link.href = 'https://evidarium.mikhaeelatef.chatgpt.site/account?lang=en&theme=light&from=dnase';
    link.dataset.themeLink = '';
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    // Same pattern as the new-tab links written in the pages: the notice is text for screen readers.
    const notice = document.createElement('span');
    notice.className = 'sr-only';
    notice.textContent = ' (optional, opens in a new tab)';
    link.append('Account & feedback on Evidarium', notice);
    back.after(link);
  }

  // Every link that opens a new tab says so in its accessible name, on every page.
  // The name keeps the visible text first and leaves out decorative arrows.
  for (const link of document.querySelectorAll('a[target="_blank"]')) {
    let name = link.getAttribute('aria-label');
    if (!name) {
      const copy = link.cloneNode(true);
      for (const hidden of copy.querySelectorAll('[aria-hidden="true"]')) hidden.remove();
      name = copy.textContent;
    }
    name = name.replace(/[↗→]/g, '').replace(/\s+/g, ' ').trim();
    if (name && !/new tab/i.test(name)) link.setAttribute('aria-label', name + ' (opens in a new tab)');
  }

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
    // A tap in WebKit need not focus the opener. Give the native dialog
    // a reliable return target before it snapshots the active element.
    open.focus({ preventScroll: true });
    menu.showModal();
    menu.scrollTop = 0;
    close.focus({ preventScroll: true });
    open.setAttribute('aria-expanded', 'true');
  });
  // The native close event can arrive a frame later, even after reopening.
  function syncMenu() { open.setAttribute('aria-expanded', String(menu.open)); }
  function closeMenu() { menu.close(); syncMenu(); }
  close.addEventListener('click', closeMenu);
  menu.addEventListener('close', syncMenu);

  // Safari may reveal its toolbar while following a fragment in landscape.
  // Leave the native link and history intact. Check the actual overlap after
  // scrolling settles. Never re-position after the reader takes control.
  let correction, jump;
  function cancelJump() {
    clearTimeout(correction);
    jump = null;
  }
  function checkJump() {
    if (!jump || menu.open || location.hash !== '#' + jump.id) return;
    const bar = document.querySelector('.topbar');
    if (!bar || !bar.getClientRects().length || !jump.getClientRects().length) return;
    const edge = bar.getBoundingClientRect().bottom;
    const offset = jump.getBoundingClientRect().top;
    if (offset < edge && scrollY > 0) {
      const padding = parseFloat(getComputedStyle(root).scrollPaddingTop) || 0;
      window.scrollBy({top: offset - Math.max(edge + 6, padding), behavior: 'instant'});
    }
  }
  for (const name of ['pointerdown', 'touchmove', 'wheel', 'keydown', 'pagehide']) {
    window.addEventListener(name, cancelJump, { passive: true });
  }
  window.addEventListener('scrollend', checkJump, { passive: true });
  function followSection(link) {
    cancelJump();
    jump = document.getElementById(link.hash.slice(1));
    if (!jump) return;
    const target = jump;
    requestAnimationFrame(() => {
      if (jump === target && !menu.open) target.focus({ preventScroll: true });
    });
    // Allow for smooth scrolling and browsers without a scrollend event.
    correction = setTimeout(() => {
      checkJump();
      correction = setTimeout(() => { checkJump(); cancelJump(); }, 480);
    }, 520);
  }
  menu.addEventListener('click', event => {
    const link = event.target.closest('a');
    if (!link || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    closeMenu();
    if (link.getAttribute('href').startsWith('#')) followSection(link);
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
    if (event.matches && menu.open) closeMenu();
  });

  const sections = [...document.querySelectorAll('.rail-links a')].map(link =>
    document.getElementById(link.hash.slice(1)));
  const links = document.querySelectorAll('.rail-links a, .index-page nav a');
  const progress = document.querySelector('.read-progress');
  let queued = false;
  let lastWidth = innerWidth;
  let pinned = null;
  let realign;
  let settling = null;
  function cancelRealign() { clearTimeout(realign); settling = null; }
  for (const event of ['pointerdown', 'touchmove', 'wheel', 'keydown', 'hashchange']) {
    window.addEventListener(event, cancelRealign, { passive: true });
  }
  function measure() {
    queued = false;
    // Reflow can move a selected heading underneath the fixed mobile bar.
    // Keep only a previously aligned section pinned. Once the reader scrolls
    // into it, or when the keyboard changes only height, leave scrolling alone.
    const target = sections.find(section => location.hash === '#' + section.id);
    if (innerWidth !== lastWidth && target && (target === pinned || target === settling)) {
      // Browser viewport units can settle several frames after a resize.
      cancelRealign();
      settling = target;
      const align = () => {
        if (!menu.open && location.hash === '#' + target.id) {
          target.scrollIntoView({ block: 'start', behavior: 'instant' });
          pinned = target;
        }
      };
      realign = setTimeout(() => {
        align();
        realign = setTimeout(() => { align(); settling = null; }, 210);
      }, 90);
    }
    lastWidth = innerWidth;
    pinned = null;
    if (target) {
      const padding = parseFloat(getComputedStyle(root).scrollPaddingTop) || 0;
      const margin = parseFloat(getComputedStyle(target).scrollMarginTop) || 0;
      if (Math.abs(target.getBoundingClientRect().top - padding - margin) < 3) pinned = target;
    }
    const max = Math.max(1, root.scrollHeight - innerHeight);
    progress.style.transform = `scaleX(${Math.min(1, Math.max(0, scrollY / max))})`;
    const threshold = Math.min(240, innerHeight * 0.34);
    let active = sections[0], highest = -Infinity;
    for (const section of sections) {
      // A hidden section, such as the record table of a one-record file, has no box
      // and would report a top of 0. It is never the current section.
      if (section.hidden) continue;
      const top = section.getBoundingClientRect().top;
      // The viewer and the annotation controls share a row on wide screens.
      if (top <= threshold && (top > highest || (top === highest && location.hash === '#' + section.id))) {
        highest = top;
        active = section;
      }
    }
    // The section the reader just chose stays current while it is still aligned,
    // even when a later section listed inside it is also near the top.
    if (pinned && sections.includes(pinned)) active = pinned;
    if (scrollY >= max - 2) {
      active = target && target.getBoundingClientRect().top >= 0 ? target : sections[sections.length - 1];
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
  const files = document.getElementById('files');
  if (files) {
    // Queue rows and previews have explicit state changes. Do not feed document
    // size changes back into a second resize pass during WebKit's layout.
    const contentChanges = new MutationObserver(records => {
      if (records.some(change => change.target.id !== 'rate')) schedule();
    });
    contentChanges.observe(files, {childList:true,subtree:true,attributes:true,attributeFilter:['hidden','open']});
    document.fonts?.ready.then(schedule);
  } else if (window.ResizeObserver) new ResizeObserver(schedule).observe(document.body);
  root.classList.add('ready');
  measure();
})();

// Portfolio behaviour shared by all project introductions and reading pages.
(() => {
  const root=document.documentElement;
  const plate=document.querySelector('.mw-plate');
  const art=plate && plate.querySelector('.folio-art');
  const reduce=matchMedia('(prefers-reduced-motion: reduce)');
  const desktop=matchMedia('(min-width: 64rem)');
  const isRelay=plate && plate.dataset.edition === 'bindsight';
  const navHost=document.getElementById('mw-navigation');
  let meter=null;
  if (navHost) {
    meter=document.createElement('div');
    meter.className='mw-reading read-progress';
    meter.setAttribute('aria-hidden','true');
    document.body.append(meter);
  }

  // Keep project tools and first-party navigation separate from external links.
  // A page gets one body-level footer landmark. Where the page already has its own,
  // this block is a plain container and its named navigation remains the landmark.
  const host=document.getElementById('mw-foot') || document.body;
  const plain=!!(host.closest('footer') || document.querySelector('body > footer'));
  const end=document.createElement(plain ? 'div' : 'footer');
  end.className='mw-end';
  // A plain container at body level would leave the signature link outside every landmark.
  // There the block is a named region, so each of its links has a landmark around it.
  const region=plain && !host.closest('footer,header,main,nav,aside,section,[role]');
  if(region) end.setAttribute('role','region');
  const sections=['about','journey','research','projects','contact'];
  const labels=['About','Journey','Research','Projects','Contact'];
  const arabic=['نبذة','المسيرة','البحث','المشاريع','التواصل'];
  function sync(){
    const rtl=root.lang==='ar';
    const lang=rtl?'ar':'en';
    if(end.getAttribute('lang')!==lang){
      end.lang=lang;end.dir=rtl?'rtl':'ltr';
      if(region) end.setAttribute('aria-label',rtl?'الموقع الشخصي لميخائيل وهبة':'Mikhaeel Wahba portfolio');
      const list=document.createElement('nav');
      list.setAttribute('aria-label',rtl?'أقسام الموقع الشخصي':'Portfolio sections');
      const mark=document.createElement('a');
      mark.lang='en';mark.dir='ltr';mark.className='mw-signature';
      mark.textContent='Mikhaeel Wahba';
      mark.dataset.chapter='intro';
      for (const [i,id] of sections.entries()){
        const a=document.createElement('a');
        a.textContent=(rtl?arabic:labels)[i];a.dataset.chapter=id;
        list.append(a);
      }
      if (end.replaceChildren) end.replaceChildren(mark,list);
      else {
        end.textContent='';
        end.append(mark,list);
      }
    }
    const theme=root.dataset.theme==='dark'?'dark':'light';
    for (const a of end.querySelectorAll('[data-chapter]')) {
      a.href='https://mikhaeelwahba.vercel.app/?theme='+theme+'#'+a.dataset.chapter;
    }
    for (const a of document.querySelectorAll('.mw-plate a[data-local-page]')){
      const next=new URL(a.href);next.searchParams.set('theme',theme);a.href=next.href;
    }
  }
  host.append(end);
  sync();
  new MutationObserver(sync).observe(root,{attributes:true,attributeFilter:['lang','data-theme']});

  let pending=false;
  function refresh(){
    pending=false;
    const y=Math.max(window.scrollY,0);
    if(meter) meter.style.transform='scaleX('+Math.min(1,y/Math.max(1,root.scrollHeight-innerHeight))+')';
    if(!art)return;
    const h=plate.offsetHeight;
    if(!reduce.matches && desktop.matches && h && y<h*1.2){
      const p=Math.min(1,y/h);
      art.style.transform='translateY('+(p*8)+'%) scale('+(1+p*.062)+')';
    }else art.style.removeProperty('transform');
  }
  function plan(){if(!pending){pending=true;requestAnimationFrame(refresh)}}
  function destination(){
    if(isRelay) root.classList.toggle('mw-deep',!!location.hash);
    plan();
  }
  addEventListener('scroll',plan,{passive:true});
  addEventListener('resize',plan);
  addEventListener('pageshow',destination);
  addEventListener('hashchange',destination);
  if((meter || art) && 'ResizeObserver' in window)new ResizeObserver(plan).observe(document.body);
  reduce.addEventListener('change',plan);
  destination();
})();
