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
| 2026-12-13-yayax8270 | all 63 plies, labels and evals |
| 2026-12-11-rachadian | all 37 plies, labels and evals |
| 2026-12-10-mannbjorn | all 109 plies, labels and evals, plus Retry alternatives |
| 2026-12-09-WPSANTOS | all 45 plies, labels and evals |
| 2026-02-09-183jsj2i | all 80 plies, labels and evals; bullet, many moves in lost positions |
| 2026-02-10-letsplaychess20111496 | all 64 plies, labels and evals; bullet, many moves in lost positions |
| BlundersaurusRex | all 76 plies, labels and evals; you are Black; first Tricky (!?) example, 24...Qd2 |
| Juanpablo037 | all 99 plies, labels and evals; first Brilliant (!!) example, 29.Rg8+ |
| brilliant-galoubilla | 27 Brilliant (!!) positions from a friend's (GaloUbilla) chess.com Insights page, transcribed from screenshots; before/after FENs and ChessDB evaluations; captured pieces inferred where noted |
| brilliant-galoubilla-queen | 22 more Brilliant positions from the same page, Queen Sacrifice filter; every possible captured piece evaluated separately |
