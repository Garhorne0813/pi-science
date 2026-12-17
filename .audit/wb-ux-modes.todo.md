# wb-ux-modes

Goal: align Pi-Science workbench UI/UX with shared Astryx/app patterns, add single-chain/multi-chain linkage modes with automatic homomultimer detection, and push verified evidence to the current PR.

## Baseline / audit

- [x] Capture real-app baseline: DOM, computed styles, accessibility tree, screenshots, raw-control count, keyboard/Escape, widths, themes, locales.
- [x] Trace workbench shell/hub/mapping/sequence data flow and shared UI primitives.
- [x] Define typed mode state model: mode, active chain, mapped chains, homomer eligibility/reason, filtered copies, sequence detector.

## Prototyping and decisions

- [x] Prototype experiment-decidable choices behind default-off flags: settings surface, mode/chain control placement, chain switch behavior, default toolbar density.
- [x] Measure and choose; productize chosen choices, remove temporary flags.
- [x] Record decisions in .audit/wb-ux-modes.tsv with options, evidence, choice, flip location.

## Implementation

- [x] Homomultimer detection from raw polymer sequence with terminal unresolved-residue tolerance; tests for 1LVM, heteromer, single chain, missing copies.
- [x] Hub link-state + structure single/multi resolution + active chain switching + footer/details filtering + disabled reason; preserve existing linkage behavior.
- [x] Mode/chain UI controls using shared/Astryx primitives; i18n en/zh parity; keyboard access.
- [x] UI alignment: shared controls/Astryx subpaths and tokens across Workbench list/board/panel headers/settings/footer/details/overlays/loading/error/empty states; no barrel imports; document viewer exceptions.
- [x] Add guardrail tests/scripts (mode behavior, UX audit, axe/keyboard, source control/import audit).

## Verification / delivery

- [x] Re-run mode + UX audit before/after; record numbers and screenshots.
- [x] Run targeted tests (27 files / 179 tests), Playwright science.spec (P95 18ms), axe/keyboard audit, i18n coverage, root typecheck, root lint, check-format, build, bundle budget (initial 1,182,480 B / gzip 383,866 B), linkage-check 14/14, compact-numbering pass, modes-check 9/9, numbering-report pass.
- [x] Commit 095a33abd and push to PR #347 (fork/codex/scientific-viewers).

- [x] Final verification: root typecheck ok; root lint ok (includes format/boundaries); 27 vitest files 179 tests ok; build ok; bundle budget ok; science.spec 1 passed P95 18ms; linkage-check 14/14; compact-numbering ok (footer 29px / 34px at 380); modes-check 9/9; audit final no errors, unnamed controls 0, toolbar 28px no overflow, settings/details Esc close true, keyboard open + focus return true. PR #347 MERGEABLE, no GitHub checks reported on branch.
