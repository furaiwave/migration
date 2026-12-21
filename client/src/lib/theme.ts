import { useSyncExternalStore } from 'react';

/** A palette of src/index.css. `light` and `dark` are the default theme's two schemes. */
export type Theme = 'light' | 'dark' | 'sunset' | 'vaporwave' | 'terminal' | 'arctic' | 'sepia' | 'contrast';
/** What the user picked: a theme, or the default theme following the system's light or dark mode. */
export type ThemeChoice = Theme | 'system';

export interface ThemeInfo {
  readonly id: Theme;
  /** English name, translated where it is shown. */
  readonly label: string;
  /** Native controls, `dark:` utilities and dark-only rules follow this. */
  readonly scheme: 'light' | 'dark';
}

export const THEMES: readonly ThemeInfo[] = [
  { id: 'light', label: 'Default light', scheme: 'light' },
  { id: 'dark', label: 'Default dark', scheme: 'dark' },
  { id: 'sunset', label: 'Sunset', scheme: 'dark' },
  { id: 'vaporwave', label: 'Vaporwave', scheme: 'dark' },
  { id: 'terminal', label: 'Terminal', scheme: 'dark' },
  { id: 'arctic', label: 'Arctic', scheme: 'light' },
  { id: 'sepia', label: 'Sepia', scheme: 'light' },
  { id: 'contrast', label: 'High contrast', scheme: 'dark' },
];

const STORAGE_KEY = 'dbf-inspector:theme';
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
const listeners = new Set<() => void>();

export function isTheme(value: unknown): value is Theme {
  return THEMES.some((theme) => theme.id === value);
}

/** The saved choice; earlier versions saved only 'light' or 'dark', which stay valid. */
function savedChoice(): Theme | null {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return isTheme(saved) ? saved : null;
  } catch { return null; }
}

let preference = savedChoice();
const resolve = (): Theme => preference ?? (darkQuery.matches ? 'dark' : 'light');
let theme: Theme = resolve();

export const themeInfo = (id: Theme): ThemeInfo => THEMES.find((t) => t.id === id) ?? THEMES[0];

function applyTheme(): void {
  const { scheme } = themeInfo(theme);
  const root = document.documentElement;
  root.classList.toggle('dark', scheme === 'dark');
  root.dataset.theme = theme;
  // Native inputs, select menus and scrollbars should follow the chosen theme too.
  root.style.colorScheme = scheme;
}

function updateTheme(): void {
  const next = resolve();
  if (next === theme && document.documentElement.dataset.theme === theme) return;
  theme = next;
  applyTheme();
  listeners.forEach((listener) => listener());
}

// Apply before React renders, including when reopening a saved session.
applyTheme();
darkQuery.addEventListener('change', updateTheme);
window.addEventListener('storage', (event) => {
  if (event.key !== STORAGE_KEY && event.key !== null) return;
  preference = savedChoice();
  updateTheme();
  listeners.forEach((listener) => listener());
});

/** Picks a theme, or 'system' to follow the system's light or dark mode again. */
export function setTheme(next: ThemeChoice): void {
  if (next !== 'system' && !isTheme(next)) return;
  preference = next === 'system' ? null : next;
  try {
    if (preference) localStorage.setItem(STORAGE_KEY, preference);
    else localStorage.removeItem(STORAGE_KEY);
  } catch { /* Keep the choice in memory. */ }
  updateTheme();
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const getTheme = (): Theme => theme;
const getChoice = (): ThemeChoice => preference ?? 'system';

/** The theme on screen. */
export function useTheme(): Theme {
  return useSyncExternalStore(subscribe, getTheme, getTheme);
}

/** What the picker shows: the chosen theme, or 'system'. */
export function useThemeChoice(): ThemeChoice {
  return useSyncExternalStore(subscribe, getChoice, getChoice);
}
