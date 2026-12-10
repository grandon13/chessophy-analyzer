# chessophy-analyzer

On-demand cloud analysis for **Chessophy Review** (games of `grandon13` only).

- **Review button** → the Review preview starts `analyze.yml` with one PGN. Three parallel jobs run native Stockfish over interleaved plies with the same pipeline as the app (`lib/`, copied from `chess-repertoire-trainer@chessophy-review/chessophy/src/review`), then one job combines them into `record.json`, uploaded as artifact `game-<id>`.
- Practice positions (owner moves losing ≥ 5 points) carry precomputed accepted / rejected answers, so feedback in the app is immediate.
- **Backfill** → edit `backfill.json` (`since`) and push: every owner game since that date without a `game-<id>` artifact is queued.
- Nothing runs on a schedule. No Drive or other secrets are stored here; the Review preview downloads the artifact with a token limited to this repository's Actions and saves it to the phone and Drive.
- `data/practice-cards.json` is a byte-identical copy of the served Chessophy repertoire, so opening comparisons carry the same SHA-256 version as the app. Refresh it when the repertoire changes.

Local run: `STOCKFISH=/path/to/stockfish node analyze.mjs game --pgn-file game.pgn --out part.json`, then `node analyze.mjs merge --pgn-file game.pgn --dir <parts>`.
