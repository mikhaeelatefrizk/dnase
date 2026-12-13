// Run before the stylesheets so the portfolio handoff is visible at first paint.
(() => {
  const requested = new URLSearchParams(location.search).get('theme');
  let theme = requested === 'light' || requested === 'dark' ? requested : null;
  try {
    if (theme) localStorage.setItem('mr-theme', theme);
    else if (localStorage.getItem('mr-theme') === 'dark') theme = 'dark';
  } catch {
    // Explicit links also work with browser storage disabled.
  }
  document.documentElement.dataset.theme = theme || 'light';
  document.querySelector('meta[name="theme-color"]').content =
    theme === 'dark' ? '#2b2b2f' : '#f3f1ec';
})();
