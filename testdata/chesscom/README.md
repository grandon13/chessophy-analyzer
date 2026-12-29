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
| 2026-12-26-Wuanbule | all 116 plies (second account, Blunderdasein, Black), labels and most evals; held out from the 0.19-0.22 rules |
| 2026-03-02-Tigriske2 | all 121 plies, labels and most evals; two Brilliants (15...Bxg3, 24.Nxg6); held out from the 0.19-0.22 rules |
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

## Engine and strength

Chess.com's Game Review has two settings that change its labels: Chess Engine (Torch Human by default, or
Stockfish) and Strength (Fast, Standard; Deep and Maximum need Diamond). The files here are taken as Torch
Human at Standard (the owner's settings on 27 Dec 2026; not confirmed for the older videos). New reviews: keep
those settings. Reviews with Stockfish go in `../chesscom-stockfish/`, which the harness does not read.
Same game with both engines (183jsj2i, 80 plies, grades 0.20): the two chess.com engines agree with each other
on 46 labels; we agree with Torch Human on 45 and with Stockfish on 38. Our scores were fitted to Torch Human's.
