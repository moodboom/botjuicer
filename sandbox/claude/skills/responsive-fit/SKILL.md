---
name: responsive-fit
description: How a web page must adapt to its space - by what FITS, never by a guessed pixel width. Use whenever you build or change a web page, app screen, toolbar, navigation bar, header, menu, card row or dashboard that has to work at more than one size; whenever the member says "responsive", "mobile", "small window", "narrow", "breakpoint", "hamburger menu", "does not fit", "gets cut off", "overflows", "wraps badly" or "labels disappear too early"; and before you write any `@media (max-width: ...)` rule.
---

# responsive-fit — draw the widest layout that fits

**The rule.** A component has an ordered list of layouts, widest first. At every moment it shows the FIRST one that fits the space it
really has. If the wide layout fits, draw it. If it does not, draw the next narrower one. Nothing else decides.

A pixel breakpoint (`@media (max-width: 760px)`) is a guess about content the page does not control: the length of a name, a
translated label, a longer email address, one more button, a bigger font, a side panel that is open. The guess is wrong in both
directions: things are cut off above the breakpoint, and things are hidden below it while there was room.

## How to do it

1. **Name the layouts**, widest first. Example for a button group in a top bar: icons with labels, icons only, moved into the menu.
   Keep every action reachable in every layout; a narrower layout moves or shortens things, it does not drop them.
2. **Let CSS do it when CSS can.** These adapt to the real space with no script and no breakpoint:
   - `flex-wrap`, and `grid-template-columns: repeat(auto-fit, minmax(MIN, 1fr))` for rows of cards or fields;
   - `min-width: 0` plus `text-overflow: ellipsis` for the ONE element that may shorten (usually a name);
   - container queries (`container-type: inline-size` and `@container (min-width: ...)`) when a component depends on the width of
     its own box. This is still a number, so derive it from the component's content and use it only where the content is fixed.
3. **Measure when the content varies.** When the choice depends on text or neighbours you do not control, measure and choose:
   - needed width = every neighbour at its natural width + gaps + padding + this component in the layout being tried;
   - measure a candidate layout on a hidden copy (`visibility: hidden; position: absolute`), never by switching the visible one
     back and forth;
   - write the result as one attribute (`data-fit="full|icons|menu"`) and let CSS style each value.
4. **Measure again when anything changes**: a `ResizeObserver` on the container and on the neighbours, and a call after the
   component's own content changes. Not only the window `resize` event: a panel opening or a late-loading element changes the room
   without it.
5. **The answer must not depend on the layout currently shown**, or it flips back and forth forever. A crowded flex row squeezes
   its items, so widths read from it are too small: take the component out of the flow while you measure the neighbours
   (`display: none` for the length of the measurement), or read `scrollWidth`.
6. **Fixed-height boxes: no minimum taller than the box.** A `min-height` larger than the space is cut off by the parent's
   `overflow`, and it is always the bottom that goes: the input line, the Send button. Give the floor to the part that can scroll,
   and let the other pane shrink first.

A media query is still right for what truly depends on the device: `hover`, `pointer`, `prefers-reduced-motion`,
`prefers-color-scheme`, print, safe-area insets.

## An existing app keeps its look

The `frontend-design` skill (Anthropic's plugin, installed in every workspace) is for a NEW page, site or dashboard: it picks a
distinct typeface, palette and layout. Inside an app that already has a look, do not restyle: use its fonts, colours, spacing and
components, and change only what was asked. This skill's rule (fit, not breakpoints) applies in both cases.

## Check before you say it works

Look at it; do not reason about it. Open the page at several widths, including the widths just above and just below every
switch, with the longest realistic content (a long name, a long email, every optional button present) and the shortest. At each
width: nothing cut off, nothing overlapping, no horizontal scroll bar, and the wide layout is there whenever it would fit. Use the
`web-browser` skill or `mam-browser -- --window-size=W,H --screenshot=...` for the screenshots.
