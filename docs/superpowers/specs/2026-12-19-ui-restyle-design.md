# UI restyle: tactical acid × vaporwave — short design

**Intent.** Give the app its own personality (instead of a generic admin-panel look) by restyling the whole UI as a mix of Marathon's (2026) graphic language and retro vaporwave. Visual language only — no Bungie logos, marks or assets.

**Goals.** New palette for both themes; technical display type; tagged panel headers; colored hard shadows; vaporwave accents; editor syntax colors from the same palette.
**Non-goals.** No layout or behaviour changes; no component rewrites; no new features.
**Anti-goals.** Data (grids, query results, editor text) becoming hard to read; decoration behind data; failing contrast.

**Constraints.** Desktop app runs offline → fonts must be bundled (`@fontsource`). Styling is token-driven (`client/src/index.css` `:root` / `.dark`) plus hand-set colors in `client/src/components/sql-editor.css`. Existing tests/smoke scripts must keep passing.

**Approaches.**
1. *Both themes restyled (picked).* Light = Marathon side: off-white, black type, acid-lime + hot-pink accents. Dark = vaporwave night: violet-black, magenta + cyan neon. Cost: two palettes to tune.
2. *Dark only.* One louder palette, drop the toggle. Cheaper, loses a daytime theme.
Picked 1 (user: "do it" on the proposal recommending it).

**Design (as approved).**
- Type: condensed technical display font for headings and nav labels, uppercase, wide tracking; small mono tags on panel headers (`// SQL_01`, `SYS.READY`); body and grids stay plain.
- Panels: square corners, thin outlines with corner tick marks, hard shadow in color (magenta dark, lime light).
- Accents: active nav item = solid acid block with black text; buttons solid, invert on hover; neon focus rings.
- Vaporwave: one sunset gradient (pink→orange→violet) only on brand strip and progress bars; dark theme gets a faint perspective grid + scanlines on the shell, never behind data.
- Editor: keywords magenta, strings lime, numbers cyan, types violet.
- Rule: decoration lives on the chrome; data stays calm.

**Left to the builder.** Exact color values (meet WCAG AA for text), the display font choice, where tags appear, tick-mark implementation (CSS pseudo-elements preferred over markup changes).
