import { Palette } from 'lucide-react';
import { translate, useLanguage } from '@/i18n';
import { isTheme, setTheme, THEMES, useThemeChoice } from '@/lib/theme';

/** The colour theme: the default one (following the system, or fixed light or dark) and the others. */
export function ThemePicker() {
  useLanguage();
  const choice = useThemeChoice();
  return (
    <label className="flex shrink-0 items-center gap-2 text-xs">
      <Palette className="size-4 text-muted-foreground" aria-hidden="true" />
      <select
        aria-label={translate("Theme")}
        data-theme-picker
        value={choice}
        onChange={(event) => {
          const value = event.target.value;
          if (value === 'system' || isTheme(value)) setTheme(value);
        }}
        className="h-8 max-w-40 cursor-pointer rounded-md border border-input bg-background px-2 text-foreground focus-visible:outline-2 focus-visible:outline-ring"
      >
        <option value="system">{translate("Default (system)")}</option>
        {THEMES.map(({ id, label }) => <option key={id} value={id}>{translate(label)}</option>)}
      </select>
    </label>
  );
}
