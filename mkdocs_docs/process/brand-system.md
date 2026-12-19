# Brand system

Minerva has one small brand system, used by three surfaces: the
[landing page](https://mdostal.github.io/minerva/), this documentation site and the offline
`minerva report --html` file. The source files live in
[`.pHive/brand/`](https://github.com/mdostal/minerva/tree/main/.pHive/brand).

## Brand guide

The guide below is the HTML sidecar produced during brand planning, published unchanged.
[Open it on its own page](brand/brand-guide.html).

<iframe src="../brand/brand-guide.html" title="Minerva brand guide" loading="lazy"
  style="width:100%;height:720px;border:1px solid var(--md-default-fg-color--lightest);border-radius:8px"></iframe>

## Palette

| Name | Hex | Used for |
|------|-----|----------|
| Midnight | `#1E2A4A` | Owl badge ground; text on light |
| Laurel | `#C99A46` | Beak and pupils in the mark; decorative on light |
| Ivory | `#F4E9D8` | Owl body; page ground on light; text on dark |
| Ink | `#12162A` | Page ground on dark |
| Laurel ink | `#6E5220` | Gold-family text on light (`#E3BC72` on dark) |

Gold on ivory fails contrast, which is why text uses Laurel ink on light and a lighter gold on
dark. Status is never shown by colour alone: every state pairs a colour with an icon and a word.

## Tokens

[`design-tokens.json`](brand/design-tokens.json) is the source of truth, in W3C Design Tokens
format. A test in the repo (`src/brand-tokens.test.ts`) fails if the report stylesheet or the
landing page drifts from it, or if a text pair drops below WCAG AA contrast. This site's
stylesheet (`mkdocs_docs/stylesheets/brand.css`) mirrors the same values.
