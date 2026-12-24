export type AppTheme = 'dark' | 'eyecare' | 'warm-dark';

export interface ThemeOption {
  id: AppTheme;
  label: string;
  description: string;
  themeColor: string;
  colorScheme: 'dark' | 'light';
}

export const APP_THEMES: readonly ThemeOption[] = [
  {
    id: 'dark',
    label: 'Dark',
    description: 'Default dark theme',
    themeColor: '#09090b',
    colorScheme: 'dark',
  },
  {
    id: 'eyecare',
    label: 'Eye Care',
    description: 'Soft sage-green reading theme',
    themeColor: '#dce8c6',
    colorScheme: 'light',
  },
  {
    id: 'warm-dark',
    label: 'Warm',
    description: 'Low-blue-light warm night theme',
    themeColor: '#151310',
    colorScheme: 'dark',
  },
];

const THEME_STORAGE_KEY = 'herdr_theme';
const THEME_IDS = new Set<string>(APP_THEMES.map((t) => t.id));

export function isAppTheme(value: unknown): value is AppTheme {
  return typeof value === 'string' && THEME_IDS.has(value);
}

export function loadStoredTheme(): AppTheme {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (isAppTheme(saved)) return saved;
  } catch {
    // Storage may be disabled
  }
  return 'dark';
}

export function saveTheme(theme: AppTheme): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export function getThemeOption(theme: AppTheme): ThemeOption {
  return APP_THEMES.find((t) => t.id === theme) ?? APP_THEMES[0];
}

export function nextTheme(current: AppTheme): AppTheme {
  const idx = APP_THEMES.findIndex((t) => t.id === current);
  return APP_THEMES[(idx + 1) % APP_THEMES.length].id;
}

export function applyTheme(theme: AppTheme): void {
  if (typeof document === 'undefined') return;
  const option = getThemeOption(theme);
  const root = document.documentElement;
  if (theme === 'dark') {
    delete root.dataset.theme;
  } else {
    root.dataset.theme = theme;
  }
  root.style.colorScheme = option.colorScheme;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) {
    meta.content = option.themeColor;
  }
}
