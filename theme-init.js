(function () {
  var KEY = 'streampulse_theme';
  var pref = 'auto';
  try {
    var stored = localStorage.getItem(KEY);
    if (stored === 'light' || stored === 'dark' || stored === 'auto') {
      pref = stored;
    }
  } catch (e) {}

  var effective = pref;
  if (pref === 'auto') {
    var prefersLight = false;
    try {
      prefersLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
    } catch (e) {}
    effective = prefersLight ? 'light' : 'dark';
  }

  var root = document.documentElement;
  root.dataset.theme = effective;
  root.style.colorScheme = effective;

  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', effective === 'light' ? '#f1f5f9' : '#090d16');
  }
})();
