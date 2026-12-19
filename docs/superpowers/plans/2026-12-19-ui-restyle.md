# UI Restyle (Tactical Acid × Vaporwave) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restyle the client UI in both themes as a mix of Marathon-2026-style graphic design and retro vaporwave, without layout or behaviour changes.

**Architecture:** Almost all colour flows from the shadcn tokens in `client/src/index.css` (`:root` = light, `.dark` = dark). Swap the palette there, add a few new tokens (`--acid`, `--neon-cyan`, `--neon-violet`, `--sunset`, `--ok`, `--warn`), restyle chrome selectors in the same file, then point `sql-editor.css`'s hard-coded colours at the tokens. A node test guards contrast and "no stray hex colours".

**Tech Stack:** React 19, Tailwind v4, shadcn tokens, CodeMirror 6, Vite, `@fontsource-variable/*`, `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-19-ui-restyle-design.md`

## Global Constraints

- Visual language only — no Bungie logos, marks, glyphs or assets.
- Both themes restyled. Light = Marathon side (off-white, black type, acid-lime + hot-pink). Dark = vaporwave night (violet-black, magenta + cyan neon).
- Fonts bundled via `@fontsource-variable` (desktop app is offline). Display font: **Tektur Variable** (has cyrillic + latin-ext for uk/pl); fallback stack ends in the system sans so ja/ko render.
- Text pairs meet WCAG AA (≥ 4.5:1).
- Decoration (grid, scanlines, gradient, tick marks) only on chrome; never behind grids, query results or the editor.
- Square corners stay (`--radius: 0rem`).
- **No commits during this plan:** `index.css` and `sql-editor.css` already hold uncommitted v0.1.7 work; committing would sweep it in. The user commits when ready.

## Review Focus

1. Long uppercase, wide-tracked labels in uk/de (sidebar, step bar, section headings) must ellipsize, not overflow or wrap the 236px sidebar — screenshot check in Task 4.
2. ja/ko UI: display font falls back cleanly (no tofu) — screenshot with `ja` in Task 4.
3. Focus ring visible on the acid-lime active nav block and on magenta primary buttons in both themes — keyboard Tab check in Task 4.
4. Selection highlight and dirty-cell/warning markers stay readable in grid and editor in both themes — Task 3 test + Task 4 screenshot.
5. Scanlines/grid never show through the SQL workspace, cards or dialogs (they need opaque backgrounds) — Task 4 screenshot in dark.

---

### Task 1: Palette, fonts, and the theme test

**Files:**
- Create: `client/scripts/test-theme.cjs`
- Modify: `client/src/index.css` (imports, `:root`, `.dark`, `@theme inline`)
- Modify: `client/package.json` (dependency + `test:theme` script)

**Interfaces:**
- Produces tokens (both themes): `--acid`, `--acid-foreground`, `--neon-cyan`, `--neon-violet`, `--sunset` (a `linear-gradient(...)`), `--ok`, `--warn`, plus existing shadcn tokens with new values; `--shadow-hard` becomes coloured. `@theme` gains `--font-display`.
- Produces `scripts/test-theme.cjs` with helpers `tokens(block: ':root'|'.dark') -> Record<string,string>` and `contrast(a: string, b: string) -> number` (oklch strings, alpha-free) that Task 3 extends.

- [ ] **Step 1: Write the failing test** `client/scripts/test-theme.cjs` (`node:test`, reads `src/index.css`; implement oklch → linear sRGB → relative luminance inline, no deps):
  - `test('both themes define the new tokens')`: for `:root` and `.dark`, each of `--acid --acid-foreground --neon-cyan --neon-violet --sunset --ok --warn` exists.
  - `test('text pairs meet AA in both themes')`: for each theme, `contrast(fg, bg) >= 4.5` for pairs `foreground/background`, `card-foreground/card`, `popover-foreground/popover`, `primary-foreground/primary`, `secondary-foreground/secondary`, `muted-foreground/background`, `muted-foreground/card`, `accent-foreground/accent`, `sidebar-foreground/sidebar`, `sidebar-primary-foreground/sidebar-primary`, `acid-foreground/acid`, `primary/background` (primary is used as text colour).
  - `test('display font is bundled')`: `index.css` contains `@import "@fontsource-variable/tektur"` and `--font-display:` containing `"Tektur Variable"`; `package.json` dependencies contain `@fontsource-variable/tektur`.
- [ ] **Step 2: Run** `node --test scripts/test-theme.cjs` from `client/` — Expected: FAIL (tokens missing, font missing).
- [ ] **Step 3: Install** `npm install @fontsource-variable/tektur` in `client/`; add script `"test:theme": "node --test scripts/test-theme.cjs"`; add the import after the JetBrains Mono import.
- [ ] **Step 4: Set the palettes.** Starting values (adjust lightness only, if the test demands):

  | token | light (`:root`) | dark (`.dark`) |
  |---|---|---|
  | background | `oklch(0.968 0.008 105)` | `oklch(0.14 0.035 300)` |
  | foreground | `oklch(0.16 0.012 280)` | `oklch(0.96 0.015 320)` |
  | card / popover | `oklch(0.995 0.004 105)` | `oklch(0.18 0.04 300)` / `oklch(0.2 0.045 300)` |
  | primary (hot pink) | `oklch(0.55 0.24 355)` | `oklch(0.74 0.19 350)` |
  | primary-foreground | `oklch(0.99 0 0)` | `oklch(0.14 0.035 300)` |
  | acid (lime) / acid-foreground | `oklch(0.9 0.21 125)` / `oklch(0.16 0.012 280)` | same lime / `oklch(0.14 0.035 300)` |
  | neon-cyan / neon-violet | `oklch(0.6 0.12 210)` / `oklch(0.5 0.22 295)` | `oklch(0.86 0.13 200)` / `oklch(0.74 0.16 300)` |
  | muted-foreground | `oklch(0.45 0.02 280)` | `oklch(0.76 0.04 310)` |
  | border / frame | `oklch(0.8 0.01 280)` / `oklch(0.16 0.012 280)` | `oklch(0.78 0.14 330 / 26%)` / `oklch(0.78 0.18 340 / 60%)` |
  | ring | primary | neon-cyan |
  | shadow-hard | acid | `oklch(0.6 0.25 350)` |
  | ok / warn | `oklch(0.5 0.14 150)` / `oklch(0.6 0.16 60)` | `oklch(0.86 0.18 140)` / `oklch(0.84 0.15 75)` |
  | sunset (both) | `linear-gradient(90deg, oklch(0.72 0.22 350), oklch(0.8 0.17 50), oklch(0.6 0.2 300))` | same |

  Sidebar tokens mirror background/foreground/primary; accent = `color-mix` of acid 18% (light) / primary 16% (dark) over card, with its foreground = foreground; charts = primary, acid, neon-cyan, neon-violet, warn. `@theme inline`: `--font-display: "Tektur Variable", "Segoe UI Variable Display", system-ui, sans-serif;` and `--font-heading` = `var(--font-display)`; also expose `--color-acid`, `--color-acid-foreground`.
- [ ] **Step 5: Run** `npm run test:theme` — Expected: PASS (3 tests).

### Task 2: Chrome restyle

**Files:**
- Modify: `client/src/index.css` (selectors from `.app-shell` through `.workspace-clear-dialog`)
- Modify: `client/src/components/ui/button.tsx` (variant classes only)
- Test: `client/scripts/test-theme.cjs` (extend)

**Interfaces:**
- Consumes: Task 1 tokens and `--font-display`.

- [ ] **Step 1: Extend the test:** `test('no hard-coded colours in index.css outside token blocks')` — after stripping the `:root{}` and `.dark{}` blocks, no `#rgb/#rrggbb` literal remains (today: `#168052`, log colours `#f58a8a #e5c57a #78c9a6 #dc4444 #ad7918`). Run it: FAIL.
- [ ] **Step 2: Map those literals** to `var(--ok)`, `var(--warn)`, `var(--destructive)`; run test: PASS.
- [ ] **Step 3: Type.** Display font, `text-transform:uppercase`, `letter-spacing:.06em` on `.app-sidebar-title h1`, `.workspace-intro h2`, `.workspace-section-heading h2`, `.workspace-home-heading h2`, `.workspace-scenario h3`, `.workspace-navigation a`, `.workspace-step strong`. Keep `overflow:hidden; text-overflow:ellipsis; white-space:nowrap` where those already exist (Review Focus 1). Body text, descriptions and grids untouched.
- [ ] **Step 4: Tags.** `.workspace-eyebrow::before`, `.workspace-section-tag::before`, `.workspace-navigation-label::before` get `content:"// "`; tags use `var(--font-mono)` uppercase, colour `var(--primary)`.
- [ ] **Step 5: Panels.** `.workspace-card`, `.workspace-scenario`, `.workspace-clear-dialog`: `border-color:var(--frame)`, `box-shadow:var(--shadow-card)` (now coloured), corner tick marks via `::before`/`::after` (8px L-shaped 2px borders in `var(--primary)` at top-left and bottom-right; `position:relative` on the host; `pointer-events:none`). Scenario hover shadow → `6px 6px 0 var(--shadow-hard)`.
- [ ] **Step 6: Accents.** `.workspace-navigation a[aria-current="page"]` and `.workspace-step[aria-current="step"]`: `background:var(--acid); color:var(--acid-foreground)`, svg colour inherit; focus-visible outline on them `2px solid var(--foreground)` with `outline-offset:2px` (Review Focus 3). `.app-sidebar-brand` gets a 3px `::after` bar filled with `var(--sunset)` along its bottom. Progress bars (find with `grep -rn "progress" client/src`) fill with `var(--sunset)`. `.workspace-status.is-ready .workspace-status-dot` uses `var(--ok)` with a `0 0 6px` glow in dark.
- [ ] **Step 7: Buttons** (`button.tsx`): `default` → `hover:bg-foreground hover:text-background`; `outline` → `border-[var(--frame)] hover:bg-acid hover:text-acid-foreground`; add `dark:focus-visible:shadow-[0_0_10px_var(--ring)]` to the base string. No other variant or size changes.
- [ ] **Step 8: Dark shell backdrop.** `.dark .app-shell` gets layered `background-image`: scanlines (`repeating-linear-gradient(0deg, oklch(1 0 0 / 3%) 0 1px, transparent 1px 3px)`) and a faint magenta grid (`linear-gradient` 1px lines every 40px at ~6% alpha), fixed attachment. Ensure `.workspace-card`, `.sql-workspace`, `.workspace-console`, `.app-sidebar` and dialogs have opaque backgrounds (Review Focus 5).
- [ ] **Step 9: Run** `npm run test:theme && npm run build` — Expected: tests PASS, build succeeds with no TS errors.

### Task 3: SQL editor colours

**Files:**
- Modify: `client/src/components/sql-editor.css`
- Test: `client/scripts/test-theme.cjs` (extend)

**Interfaces:**
- Consumes: Task 1 tokens (`--primary --acid --neon-cyan --neon-violet --ok --warn`) and the `tokens()`/`contrast()` helpers.

- [ ] **Step 1: Extend the test:**
  - `test('sql editor has no hard-coded colours')`: `sql-editor.css` contains no hex literal (today 21: syntax colours, `#16a34a`, amber `#f59e0b #d97706 #b45309 #fbbf24`).
  - `test('syntax colours read on the editor background')`: in each theme `contrast(primary, card) >= 4.5`, `contrast(neon-cyan, card) >= 4.5`, `contrast(neon-violet, card) >= 4.5` (light values may need darker L — adjust in `index.css`). Run: FAIL.
- [ ] **Step 2: Map:** `--editor-keyword: var(--primary)`, `--editor-type: var(--neon-violet)`, `--editor-number: var(--neon-cyan)`, `--editor-string`: dark `var(--acid)`, light `var(--ok)` (lime text fails AA on off-white), `--editor-identifier: var(--foreground)` at weight 500; delete the `.dark .sql-workspace` syntax overrides now redundant. `#16a34a` → `var(--ok)`; every amber literal → `var(--warn)` keeping each existing `color-mix` percentage (Review Focus 4).
- [ ] **Step 3: Run** `npm run test:theme && npm run test:editor` — Expected: theme PASS; editor tests PASS.

### Task 4: Verify in the running app

**Files:** none (fix-ups go back into the files above).

- [ ] **Step 1:** `npm run test:english; npm run test:i18n; npm run test:editor; npm run test:schema; npm run test:session; npm run test:theme` — Expected: all PASS except the 2 English tests already failing before this work (record their names; any other failure is ours).
- [ ] **Step 2:** `npm run test:editor:browser` and `npm run test:desktop:browser` — Expected: PASS (they select by role/class; restyle must not break them).
- [ ] **Step 3:** Launch with the `run` skill and take screenshots of Home, SQL editor with results, Migrations step bar — in light and dark, plus `uk` (Review Focus 1), `ja` (Review Focus 2), dark SQL workspace (Review Focus 5). Tab through the sidebar and a primary button in both themes (Review Focus 3). Fix anything that fails and re-run Step 1.
