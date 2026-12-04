# Code Hawk site design: Ledger

The site should read like a calm, well-edited technical journal. Generous whitespace, a serif display face, soft surfaces, and rounded geometry carry the layout. Vermilion is an accent, never a surface. Show the product's real output inside a quiet product window. The docs use the same system at a reading scale.

## Tokens and artwork

- Light: background `#F6F5F1`, surface `#FFFFFF`, sunken `#EFEDE7`, text ink `#17151A`, muted `#5E5A57`, hairline `#E3E0D9`. Dark: background `#111113`, surface `#18181B`, sunken `#212125`, text `#F3F1EC`, muted `#A8A39D`, hairline `#2A2A2F`.
- Brand vermilion `#E3150D`, sampled from the logo, for underlines, dots, focus rings, and large type only (the italic display words and the large numerals). It reaches 4.4:1 on the light background and 3.9:1 on the dark one, which passes AA for large text but not for small text, so labels use ink with a red dot. The one small red text, a failing test in the fix example, uses `#FF6F63`. Status green (`#23845A` / `#4CC38A`) is reserved for passing checks and added diff lines.
- Fraunces (variable, optical sizing) for display headings, with italic phrases in the accent color. Instrument Sans for interface and prose. IBM Plex Mono for code, triggers, and filenames. All are self-hosted through Fontsource.
- Use the committed files in `../assets/` as documented in its usage guide. The hawk's head appears as a round emblem (the badge and the closing card). The top bar and the footer pair the transparent `logo-mark.png` with the name set as live text in Fraunces, so the name follows the theme and the type scale; the name drops out below 360 px and the text links below 480 px, leaving the mark and the button.

## Components and layout

- Radii: 999px for pills and chips, 12–14px for inner panels, 18–22px for cards, 28px for the closing card. Shadows are soft and layered; there are no hard offset shadows or heavy rules.
- The hero is centred: emblem badge, serif headline, deck, and pill actions, followed by an illustrative pull request window (scan checks, the review summary, and a line comment with a suggested change). It is captioned as an example.
- Jobs are a tab explorer: a vertical tab list beside one detail panel with stat tiles for model, posts, and default cap. Without JavaScript the tab list stays hidden and every panel is shown. Arrow keys, Home, and End move between tabs.
- Security is a sticky intro beside a numbered list of guarantees. Quick start is four step cards followed by a dark code window with PR scan and PR review tabs, both read from `docs/repository-setup.md`, and a copy button that appears only when the clipboard API is available.
- Starlight keeps its sidebar, search, content, and code components, restyled with the same tokens: serif titles and headings, pill search, a tinted pill for the current page, and rounded code frames.
- Stack the window, explorer, trust list, and steps at narrow widths. Verify 360, 390, 768, and 1440 px in both themes, keyboard focus and tab interaction, reduced motion, and navigation with JavaScript disabled.
