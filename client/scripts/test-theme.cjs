// Guards the UI palette: new tokens exist, text stays readable (WCAG AA), fonts are bundled
// and colours come from tokens rather than stray hex literals.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const css = fs.readFileSync(path.join(root, 'src', 'index.css'), 'utf8');
const editorCss = fs.readFileSync(path.join(root, 'src', 'components', 'sql-editor.css'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

/** The declarations of the first top-level block opened by `selector {`. */
function block(selector) {
  const start = css.search(new RegExp('^' + selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{', 'm'));
  assert.ok(start >= 0, `${selector} block not found`);
  const open = css.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}' && --depth === 0) return { start, end: i + 1, body: css.slice(open + 1, i) };
  }
  throw new Error(`${selector} block not closed`);
}

/** The themes of src/lib/theme.ts, with their scheme: dark-scheme themes also get the `.dark` class. */
const themeSource = fs.readFileSync(path.join(root, 'src', 'lib', 'theme.ts'), 'utf8');
const THEME_LIST = [...themeSource.matchAll(/\{ id: '([\w-]+)', label: '[^']+', scheme: '(light|dark)' \}/g)].map(m => ({ id: m[1], scheme: m[2] }));
const selectorOf = (id) => id === 'light' ? ':root' : id === 'dark' ? '.dark' : `:root[data-theme="${id}"]`;

/** Custom properties a theme ends up with: `:root`, then `.dark` for dark schemes, then its own block. */
function tokens(selector) {
  const read = (sel) => Object.fromEntries([...block(sel).body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]));
  if (selector === ':root') return read(':root');
  if (selector === '.dark') return { ...read(':root'), ...read('.dark') };
  const scheme = THEME_LIST.find(t => selectorOf(t.id) === selector)?.scheme;
  return { ...read(':root'), ...(scheme === 'dark' ? read('.dark') : {}), ...read(selector) };
}

/** Resolves var(--x) chains within a theme. */
function resolve(theme, value) {
  let v = value;
  for (let i = 0; i < 10 && /^var\(/.test(v); i++) v = theme[v.match(/^var\((--[\w-]+)\)/)[1]];
  assert.ok(typeof v === 'string', `token resolves to nothing: ${value}`);
  return v;
}

function oklchToLinearRgb(value) {
  const m = value.match(/^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)\s*\)$/);
  assert.ok(m, `not an opaque oklch() colour: ${value}`);
  const L = m[2] ? Number(m[1]) / 100 : Number(m[1]);
  const C = Number(m[3]);
  const h = (Number(m[4]) * Math.PI) / 180;
  const a = C * Math.cos(h), b = C * Math.sin(h);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const mm = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const clamp = x => Math.min(1, Math.max(0, x));
  return [
    clamp(4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s),
    clamp(-1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s),
    clamp(-0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s),
  ];
}

function luminance(value) {
  const [r, g, b] = oklchToLinearRgb(value);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio of two opaque oklch colours. */
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const THEMES = THEME_LIST.map(t => selectorOf(t.id));
const hexIn = text => text.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];

function assertPairs(pairs) {
  for (const selector of THEMES) {
    const theme = tokens(selector);
    for (const [fg, bg] of pairs) {
      const ratio = contrast(resolve(theme, theme['--' + fg]), resolve(theme, theme['--' + bg]));
      assert.ok(ratio >= 4.5, `${selector} ${fg} on ${bg}: ${ratio.toFixed(2)} < 4.5`);
    }
  }
}

test('every theme of the picker has its palette, and no palette is left over', () => {
  assert.ok(THEME_LIST.length >= 8, 'themes found in theme.ts: ' + THEME_LIST.map(t => t.id).join(', '));
  for (const id of ['light', 'dark', 'sunset', 'vaporwave']) assert.ok(THEME_LIST.some(t => t.id === id), id);
  for (const selector of THEMES) block(selector);
  const blocks = [...css.matchAll(/^:root\[data-theme="([\w-]+)"\]\s*\{/gm)].map(m => m[1]);
  assert.deepEqual(blocks.sort(), THEME_LIST.filter(t => !['light', 'dark'].includes(t.id)).map(t => t.id).sort());
});

test('each added theme sets every colour itself, instead of borrowing the default ones', () => {
  const base = [...block(':root').body.matchAll(/(--[\w-]+)\s*:/g)].map(m => m[1]).filter(n => n !== '--radius');
  for (const { id } of THEME_LIST.filter(t => !['light', 'dark'].includes(t.id))) {
    const own = new Set([...block(selectorOf(id)).body.matchAll(/(--[\w-]+)\s*:/g)].map(m => m[1]));
    const missing = base.filter(n => !own.has(n));
    assert.deepEqual(missing, [], id + ' leaves out ' + missing.join(', '));
  }
});

test('both themes define the new tokens', () => {
  for (const selector of THEMES) {
    const own = Object.fromEntries([...block(selector).body.matchAll(/(--[\w-]+)\s*:/g)].map(m => [m[1], true]));
    for (const name of ['--acid', '--acid-foreground', '--neon-cyan', '--neon-violet', '--sunset', '--ok', '--warn']) {
      assert.ok(own[name], `${selector} is missing ${name}`);
    }
  }
});

test('text pairs meet AA in both themes', () => {
  assertPairs([
    ['foreground', 'background'], ['card-foreground', 'card'], ['popover-foreground', 'popover'],
    ['primary-foreground', 'primary'], ['secondary-foreground', 'secondary'],
    ['muted-foreground', 'background'], ['muted-foreground', 'card'], ['accent-foreground', 'accent'],
    ['sidebar-foreground', 'sidebar'], ['sidebar-primary-foreground', 'sidebar-primary'],
    ['acid-foreground', 'acid'], ['primary', 'background'],
  ]);
});

test('display font is bundled', () => {
  assert.match(css, /@import "@fontsource-variable\/tektur";/);
  assert.match(css, /--font-display:[^;]*"Tektur Variable"/);
  assert.ok(pkg.dependencies['@fontsource-variable/tektur'], 'package.json lacks @fontsource-variable/tektur');
});

test('the Sepia font is bundled and used only by Sepia', () => {
  const files = [...css.matchAll(/@font-face \{ font-family:"IvyPresto Text"; src:url\("([^"]+)"\)/g)].map(m => m[1]);
  assert.equal(files.length, 3);
  for (const file of files) assert.ok(fs.existsSync(path.join(root, 'src', file)), file + ' is missing');
  const users = [...css.matchAll(/^([^\n@]+)\{[^}]*--font-(?:sans|display):"IvyPresto Text"/gm)].map(m => m[1].trim());
  assert.deepEqual(users, ['html[data-theme="sepia"]']);
});

test('no hard-coded colours in index.css outside token blocks', () => {
  let rest = css;
  for (const selector of THEMES) { const { body } = block(selector); rest = rest.replace(body, ''); }
  assert.deepEqual(hexIn(rest), []);
});

test('sql editor has no hard-coded colours', () => {
  assert.deepEqual(hexIn(editorCss), []);
});

test('syntax colours read on the editor background', () => {
  // The editor paints var(--background); results and panels paint var(--card).
  for (const bg of ['card', 'background']) assertPairs(['primary', 'neon-cyan', 'neon-violet', 'ok', 'warn'].map(fg => [fg, bg]));
});

/** The declarations of the rule whose selector list is exactly `selector` (whitespace-insensitive). */
function rule(selector) {
  const want = selector.replace(/\s+/g, ' ').trim();
  for (const m of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)) if (m[1].replace(/\s+/g, ' ').trim() === want) return m[2];
  return null;
}

test('the current step keeps its acid block on hover', () => {
  assert.equal(rule('.workspace-step:not(.is-disabled):hover'), null, 'hover rule must exclude the current step');
  assert.match(rule('.workspace-step:not(.is-disabled):not([aria-current="step"]):hover') ?? '', /background:var\(--muted\)/);
});

test('the current step has an inset foreground focus outline', () => {
  const body = rule('.workspace-step[aria-current="step"]:focus-visible') ?? '';
  assert.match(body, /outline-color:var\(--foreground\)/);
  assert.match(body, /outline-offset:-\d+px/);
});

test('section tags keep the case of what they show (paths, endpoints)', () => {
  const body = rule('.workspace-section-tag') ?? '';
  assert.ok(body, '.workspace-section-tag rule not found');
  assert.doesNotMatch(body, /text-transform:uppercase/);
});

test('decorative // tags are silent to screen readers', () => {
  assert.match(css, /::before \{ content:"\/\/ " \/ ""; \}/);
});

const button = fs.readFileSync(path.join(root, 'src', 'components', 'ui', 'button.tsx'), 'utf8');

test('native file pickers look like the outline buttons', () => {
  const body = rule('input[type="file"]::file-selector-button') ?? '';
  assert.match(body, /border:1px solid var\(--frame\)/);
  assert.match(body, /font-family:var\(--font-display\)/);
  assert.match(rule('input[type="file"]::file-selector-button:hover') ?? '', /background:var\(--acid\)/);
});

test('disabled primary buttons read as disabled, not as faded pink', () => {
  const primary = button.match(/default: "([^"]*)"/)[1];
  for (const cls of ['disabled:bg-muted', 'disabled:text-muted-foreground', 'disabled:border-dashed', 'disabled:opacity-100']) assert.ok(primary.includes(cls), cls);
});

test('scrollbars follow the palette', () => {
  assert.match(rule('html') ?? '', /scrollbar-color:/);
});

test('the dark backdrop is a composited layer, not a fixed background', () => {
  assert.doesNotMatch(css, /background-attachment:\s*fixed/);
  const layer = rule('.dark .app-shell::before') ?? '';
  assert.match(layer, /position:fixed/);
  assert.match(layer, /pointer-events:none/);
  assert.match(rule('.dark .app-shell') ?? '', /isolation:isolate/);
});

test('drop zones and the clear dialog carry corner ticks', () => {
  const ticks = css.match(/([^{}]+)\{[^{}]*border:0 solid var\(--primary\)/)?.[1] ?? '';
  for (const host of ['.workspace-dropzone', '.workspace-dump-upload', '.workspace-clear-dialog']) {
    assert.ok(ticks.includes(host + '::before') && ticks.includes(host + '::after'), host);
  }
});

test('text fields show a ring on keyboard focus in dark', () => {
  assert.match(rule('.dark :is(input, select, textarea):focus-visible') ?? '', /box-shadow:[^;]*var\(--ring\)/);
});

test('no duplicate dark warning rule in the SQL editor', () => {
  assert.doesNotMatch(editorCss, /\.dark \.sql-log-line\.is-warning/);
});

/** Hue and chroma of an opaque or translucent oklch() token. */
const hueChroma = v => { const m = v.match(/^oklch\(\s*[\d.]+%?\s+([\d.]+)\s+([\d.]+)/); return m ? { c: Number(m[1]), h: Number(m[2]) } : null; };

test('the dark theme is a strict blue: blue accents, no pink or magenta', () => {
  const dark = tokens('.dark');
  for (const name of ['--primary', '--ring', '--acid', '--sidebar-primary']) {
    const { c, h } = hueChroma(resolve(dark, dark[name]));
    assert.ok(h >= 220 && h <= 265, name + ' hue ' + h + ' is not blue');
    assert.ok(c <= 0.14, name + ' chroma ' + c + ' is too loud for a strict blue');
  }
  for (const [name, value] of Object.entries(Object.fromEntries([...block('.dark').body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(x => [x[1], x[2]])))) {
    for (const color of value.match(/oklch\([^)]*\)/g) ?? []) {
      const { c, h } = hueChroma(color);
      assert.ok(!(c > 0.06 && (h >= 300 || h <= 15)), name + ' is pink/magenta: ' + color);
    }
  }
});

test('no neon glow in the dark theme', () => {
  const darkRules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]*\.dark[^{}]*)\{([^{}]*)\}/g)].map(x => x[2]).join('\n');
  assert.doesNotMatch(darkRules, /(?:box-shadow:|,)\s*0 0 [1-9]\d*px/, 'blurred glow shadow');
  assert.doesNotMatch(button, /dark:focus-visible:shadow-\[0_0_\d+px/);
  assert.doesNotMatch(darkRules, /repeating-linear-gradient/, 'scanlines');
});

module.exports = { tokens, contrast, resolve, block, hexIn, assertPairs, css, editorCss };
