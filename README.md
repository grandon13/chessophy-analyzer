# chessophy-analyzer

On-demand cloud analysis for **Chessophy Review** (games of `grandon13` only).

- **Review button** → the Review preview starts `analyze.yml` with one PGN. Three parallel jobs run native Stockfish over interleaved plies with the same pipeline as the app (`lib/`, copied from `chess-repertoire-trainer@chessophy-review/chessophy/src/review`), then one job combines them into `record.json`, uploaded as artifact `game-<id>`.
- Practice positions (owner moves losing ≥ 5 points) carry precomputed accepted / rejected answers, so feedback in the app is immediate.
- **Backfill** → edit `backfill.json` (`since`) and push: every owner game since that date without a `game-<id>` artifact is queued.
- **Bulk backfill** (`mode=batch`, and once a day at 06:17 UTC): your last 500 blitz, rapid and classical games (input `window`), newest first, those without a result, up to 400 per run. ChessDB is queried for 8 games at a time and Stockfish runs only for positions ChessDB cannot score; each game is still saved as its own `game-<id>` artifact. Measured: 20 games in one 8-minute job (about 0.45 billed minutes per game, against 3.3 one game per run). Bullet and daily games are never queued.
- **Training pack** (after each bulk run, or `mode=pack`): `training-pack.json`, one entry per analyzed game for the newest 500 analyzed blitz, rapid and classical games (built from the saved results; no chess.com or Lichess call): headers, summary and the self-contained Mistakes and Blunders (`lib/library.mjs`, a copy of Review's). Entries are reused while their `game-<id>` artifact is unchanged. Review downloads it instead of the games.
- `mode=count` prints games per month and time class without starting anything.
- Apart from the daily backfill, nothing runs on a schedule. No Drive or other secrets are stored here; the Review preview downloads the artifact with a token limited to this repository's Actions and saves it to the phone and Drive.
- `data/practice-cards.json` is a byte-identical copy of the served Chessophy repertoire, so opening comparisons carry the same SHA-256 version as the app. Refresh it when the repertoire changes.

Local run: `STOCKFISH=/path/to/stockfish node analyze.mjs game --pgn-file game.pgn --out part.json`, then `node analyze.mjs merge --pgn-file game.pgn --dir <parts>`.
