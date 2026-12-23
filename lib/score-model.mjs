export const SCORE_MODEL = 'lichess-logistic-0.00368208-clip1000-review-v1';
export const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
export function expected(score) {
  if (!score || !Number.isFinite(score.value)) return null;
  if (score.type === 'mate') return score.value > 0 ? 100 : 0;
  if (score.type === 'draw') return 50;
  if (score.type !== 'cp') return null;
  return 100 / (1 + Math.exp(-0.00368208 * clamp(score.value, -1000, 1000)));
}
export function formatScore(score, whiteSign = 1) {
  if (!score) return '—';
  if (score.type === 'mate') return (score.value * whiteSign < 0 ? '−' : '') + 'M' + Math.abs(score.value);
  if (score.type === 'draw') return '0.00';
  // Tablebase (7 pieces or fewer) without a mate distance: the exact result, not a number.
  if (score.tablebase) return score.value === 0 ? '½-½' : score.value * whiteSign > 0 ? '1-0' : '0-1';
  const value = score.value * whiteSign / 100;
  return (value > 0 ? '+' : '') + value.toFixed(2);
}
export function loss(best, played) {
  const a = expected(best), b = expected(played);
  return a === null || b === null ? null : Math.max(0, a - b);
}
export function mateTransition(best, played) {
  if (best?.type === 'mate' && best.value > 0 && played?.type === 'draw') return 'Mate lost · drawn position';
  if (best?.type === 'mate' && best.value > 0 && !(played?.type === 'mate' && played.value > 0)) return 'Mate not confirmed after played move';
  if (best?.type === 'mate' && best.value > 0 && played?.type === 'mate' && played.value > 0) return 'Mate retained';
  if (best?.type !== 'mate' && played?.type === 'mate' && played.value < 0) return 'Allows forced mate';
  return null;
}
// Grading curve: chess.com's labels fit a steeper curve than the display one (fitted on 11 reviewed
// games, 337 graded moves): win chance with 0.0045 per centipawn, and wider Inaccuracy/Mistake bands.
const gradeExpected = s => s?.type === 'cp' ? 100 / (1 + Math.exp(-0.0045 * clamp(s.value, -1000, 1000))) : expected(s);
export function gradeLoss(best, played) {
  const a = gradeExpected(best), b = gradeExpected(played);
  return a === null || b === null ? null : Math.max(0, a - b);
}
export function grade(best, played, isBest = false, stable = true) {
  const value = gradeLoss(best, played);
  if (value === null) return 'Pending analysis';
  // Best: the top move, or one with exactly the same score; anything below it is Excellent or lower,
  // even when the win chance no longer moves (a decided position).
  if (isBest) return 'Best';
  if (value < 2.5) return 'Excellent';
  if (value < 5) return 'Good';
  if (value < 12) return 'Inaccuracy';
  if (value < 28) return 'Mistake';
  return 'Blunder';
}
// A short mate (mate in 3 or less) must be taken: a move that only mates much later,
// or wins without mating, misses it. Mate in 1 → mate in 4 is a miss; mate in 2 → mate in 3 is not.
export const SHORT_MATE=3;
export function slowerMate(best, played) {
  if(best?.type!=='mate'||!(best.value>0)||best.value>SHORT_MATE)return false;
  // Mate in 1 must be played; a longer short mate may take one move more.
  return !(played?.type==='mate'&&played.value>0&&played.value<=best.value+(best.value===1?0:1));
}
