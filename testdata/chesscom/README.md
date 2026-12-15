# chess.com Game Review reference data

Hand transcriptions of official chess.com Game Reviews of grandon13's games, used to
test and calibrate Chessophy's review grading. Text only (no videos).

Each file: `game` (players, date, recordId when known), `summary` (accuracy, game
rating, label counts per side, phase grades), `source`, `coverage`, `notes`,
`moves` (`ply` 1 = White's first move, `move` in SAN, chess.com `label`, `eval` in
pawns from White's view, `M` = mate), and optionally `alternatives` (moves tried in
chess.com's Retry, not played in the game).

| File | Coverage |
|---|---|
| 2026-12-15-BrillatSavarin | all 94 plies, labels and evals |
| 2026-12-13-yayax8270 | 63 plies |
| 2026-12-11-rachadian | all 38 plies (one label inferred from counts) |
| 2026-12-10-mannbjorn | key moments + retries; full counts |
| 2026-12-09-WPSANTOS | summary + 4 moves |
