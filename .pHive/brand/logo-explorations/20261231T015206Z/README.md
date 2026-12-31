# Minerva identity exploration

PANT-4653 — awaiting the owner's logo choice.

The issue's final-result comment carries `minerva-logo-contact-sheet.png` and
`minerva-logo-exploration.zip`. The ZIP includes this HTML contact sheet, all
12 original generated PNGs, and exact prompt provenance. Extract it and open
`contact-sheet.html`. The PNGs are intentionally excluded from Git according
to plugin-hive's exploration artifact convention; a Git checkout alone does
not include the candidate images.

Directions: 1 — Watchful owl; 2 — Architectural M; 3 — Decision path.
Each has candidates 0–3. Sheet labels combine them, e.g. 1.2.

No candidate has been selected. Do not reuse the historical December 18
`selected.yaml` as approval for this exploration. Record the owner's explicit
choice in a new `selected.yaml` here, including their feedback.

After selection:

1. Refine as needed, redraw the selected mark as production SVG, and prepare
   mono, inverse, favicon, and wordmark variants.
2. Apply plugin-hive `brand-system` and `design-system`.
3. Update the page with `design`, then `visual-qa` and `polish-audit`.
4. Run and commit three Ariadne evidence passes: light, dark, and motion.

Validation in this pass: all 12 PNGs packaged; desktop contact sheet rendered
in Chromium and visually inspected. No production code or existing branding
was changed. This is not evidence of the later Ariadne passes.
