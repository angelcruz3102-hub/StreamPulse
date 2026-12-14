export const THEME_STORAGE_KEY = 'streampulse_theme';

const VALID_THEMES = new Set(['auto', 'light', 'dark']);
const LIGHT_CHROME_COLOR = '#f1f5f9';
const DARK_CHROME_COLOR = '#090d16';

export function getThemePreference() {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    return VALID_THEMES.has(saved) ? saved : 'auto';
  } catch {
    return 'auto';
  }
}

export function resolveEffectiveTheme(preference = getThemePreference()) {
  if (preference === 'light' || preference === 'dark') return preference;
  const prefersLight = Boolean(
    window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches
  );
  return prefersLight ? 'light' : 'dark';
}

export function applyTheme(preference = getThemePreference(), { persist = true } = {}) {
  const pref = VALID_THEMES.has(preference) ? preference : 'auto';
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, pref);
    } catch { /* ignore */ }
  }

  const effective = resolveEffectiveTheme(pref);
  const root = document.documentElement;
  root.dataset.theme = effective;
  root.style.colorScheme = effective;

  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', effective === 'light' ? LIGHT_CHROME_COLOR : DARK_CHROME_COLOR);
  }

  window.dispatchEvent(
    new CustomEvent('sp:themechange', {
      detail: { preference: pref, effective }
    })
  );

  return effective;
}

export function initTheme() {
  applyTheme(getThemePreference(), { persist: false });

  if (window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    const onSystemChange = () => {
      if (getThemePreference() === 'auto') {
        applyTheme('auto', { persist: false });
      }
    };
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onSystemChange);
    } else if (typeof mq.addListener === 'function') {
      mq.addListener(onSystemChange);
    }
  }

  window.addEventListener('storage', (e) => {
    if (e.key === THEME_STORAGE_KEY) {
      applyTheme(getThemePreference(), { persist: false });
    }
  });
}
