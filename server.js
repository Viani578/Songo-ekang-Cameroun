/**
 * SONGO V2 — Backend Node.js / Express
 * ======================================
 * API REST pour la version multijoueur AJAX.
 * Stockage des parties en mémoire (Map).
 * Déployable sur Render (free tier).
 *
 * Endpoints :
 *   POST /api/create          → Créer une partie
 *   POST /api/join            → Rejoindre une partie
 *   POST /api/play            → Jouer un coup
 *   GET  /api/poll/:id?t=ts   → Polling de l'état
 *   POST /api/reset           → Réinitialiser une partie
 */

const express = require('express');
const cors    = require('cors');
const app     = express();

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ── Stockage en mémoire ────────────────────────────────────
// Map gameId → state
const GAMES = new Map();

// Nettoyage automatique des parties inactives depuis 2h
setInterval(() => {
  const limit = Date.now() / 1000 - 7200;
  for (const [id, state] of GAMES) {
    if (state.updated_at < limit) GAMES.delete(id);
  }
}, 60_000);

// ══════════════════════════════════════════════════════════
// ROUTES
// ══════════════════════════════════════════════════════════

// Sanity check
app.get('/', (req, res) => {
  res.json({ status: 'Songo API en ligne', parties: GAMES.size });
});

// Créer une partie
app.post('/api/create', (req, res) => {
  const name   = (req.body.name || 'Joueur 1').trim().slice(0, 20);
  const gameId = genId();
  const state  = newGameState(gameId, name);
  GAMES.set(gameId, state);
  res.json({ success: true, game_id: gameId, player: 0, state });
});

// Rejoindre une partie
app.post('/api/join', (req, res) => {
  const gameId = (req.body.game_id || '').toUpperCase().trim();
  const name   = (req.body.name || 'Joueur 2').trim().slice(0, 20);

  const state = GAMES.get(gameId);
  if (!state) return res.status(404).json({ error: `Partie "${gameId}" introuvable.` });
  if (state.players[1] !== null) return res.status(400).json({ error: 'Cette partie est déjà complète.' });

  state.players[1] = name;
  state.status     = 'playing';
  state.updated_at = ts();
  res.json({ success: true, game_id: gameId, player: 1, state });
});

// Jouer un coup
app.post('/api/play', (req, res) => {
  const gameId   = (req.body.game_id || '').toUpperCase().trim();
  const player   = parseInt(req.body.player ?? -1);
  const pitIndex = parseInt(req.body.pit ?? -1);

  const state = GAMES.get(gameId);
  if (!state) return res.status(404).json({ error: 'Partie introuvable.' });
  if (state.status !== 'playing') return res.status(400).json({ error: 'La partie est terminée ou en attente.' });
  if (state.current_player !== player) return res.status(400).json({ error: "Ce n'est pas votre tour." });
  if (pitIndex < 0 || pitIndex > 13) return res.status(400).json({ error: 'Case invalide.' });
  if (player === 0 && pitIndex >= 7) return res.status(400).json({ error: 'Jouez dans votre camp (cases 1–7).' });
  if (player === 1 && pitIndex < 7)  return res.status(400).json({ error: 'Jouez dans votre camp (cases 8–14).' });
  if (state.board[pitIndex] === 0) return res.status(400).json({ error: 'Cette case est vide.' });

  const result = applyMove(state, player, pitIndex);
  checkEndGame(state);
  state.updated_at = ts();
  GAMES.set(gameId, state);

  res.json({ success: true, state, move: result });
});

// Polling
app.get('/api/poll/:id', (req, res) => {
  const gameId   = (req.params.id || '').toUpperCase();
  const lastSeen = parseInt(req.query.t || 0);

  const state = GAMES.get(gameId);
  if (!state) return res.status(404).json({ error: 'Partie introuvable.' });

  res.json({ state, changed: state.updated_at > lastSeen });
});

// Réinitialiser
app.post('/api/reset', (req, res) => {
  const gameId = (req.body.game_id || '').toUpperCase().trim();
  const state  = GAMES.get(gameId);
  if (!state) return res.status(404).json({ error: 'Partie introuvable.' });

  const p1 = state.players[0];
  const p2 = state.players[1];
  const newState = newGameState(gameId, p1);
  newState.players[1] = p2;
  if (p2 !== null) newState.status = 'playing';
  GAMES.set(gameId, newState);

  res.json({ success: true, state: newState });
});

// ══════════════════════════════════════════════════════════
// LOGIQUE DE JEU
// ══════════════════════════════════════════════════════════

function newGameState(gameId, p1Name) {
  return {
    id:             gameId,
    board:          Array(14).fill(5),
    scores:         [0, 0],
    current_player: 0,
    players:        [p1Name, null],
    status:         'waiting',
    winner:         null,
    last_move:      null,
    log:            [],
    created_at:     ts(),
    updated_at:     ts(),
  };
}

// Ordre de traversal (identique JS client)
const TRAVERSAL = [
  [6,5,4,3,2,1,0, 7,8,9,10,11,12,13],  // Joueur 0
  [8,9,10,11,12,13, 6,5,4,3,2,1,0, 7], // Joueur 1
];

function buildSequence(startPit, seeds, player) {
  const trav    = TRAVERSAL[player];
  let   pos     = trav.indexOf(startPit);
  const bigTour = seeds > 13;
  const seq     = [];

  for (let s = 0; s < seeds; s++) {
    do { pos = (pos + 1) % 14; }
    while (bigTour && trav[pos] === startPit);
    seq.push(trav[pos]);
  }
  return seq;
}

function applyMove(state, player, startPit) {
  const board  = state.board;
  const seeds  = board[startPit];
  board[startPit] = 0;

  const seq = buildSequence(startPit, seeds, player);
  seq.forEach(pit => board[pit]++);

  const lastPit  = seq[seq.length - 1];
  let   captured = 0;
  let   capMsg   = '';

  const pitLabel = player === 0 ? startPit + 1 : startPit - 6;
  let   message  = `Joueur ${player + 1} joue la case ${pitLabel} (${seeds} graine${seeds > 1 ? 's' : ''}).`;

  // Captures
  const isAdverse = (player === 0 && lastPit >= 7) || (player === 1 && lastPit < 7);
  if (isAdverse) {
    const forbidden = player === 0 ? 7 : 0;
    if (lastPit !== forbidden && board[lastPit] >= 2 && board[lastPit] <= 4) {
      const chain = buildCaptureChain(board, lastPit, player, forbidden);

      const advTotal   = player === 0
        ? board.slice(7).reduce((a, b) => a + b, 0)
        : board.slice(0, 7).reduce((a, b) => a + b, 0);
      const chainTotal = chain.reduce((sum, p) => sum + board[p], 0);

      if (chainTotal < advTotal && chain.length > 0) {
        chain.forEach(p => { captured += board[p]; board[p] = 0; });
        state.scores[player] += captured;
        capMsg = ` Capture de ${captured} graine${captured > 1 ? 's' : ''} !`;
      }
    }
  }

  // Passer la main
  state.current_player = 1 - player;

  // Si le joueur suivant ne peut pas jouer → récolte
  if (!canPlay(board, state.current_player)) {
    const active    = state.current_player === 0 ? 1 : 0;
    const remaining = board.reduce((a, b) => a + b, 0);
    state.scores[active] += remaining;
    state.board = Array(14).fill(0);
  }

  const logEntry = message + capMsg;
  state.log.push(logEntry);
  if (state.log.length > 30) state.log.shift();
  state.last_move = { player, pit: startPit, captured, message: logEntry, timestamp: ts() };

  return { captured, message: logEntry };
}

function buildCaptureChain(board, lastPit, player, forbidden) {
  const trav  = TRAVERSAL[player];
  let   idx   = trav.indexOf(lastPit);
  const chain = [];

  while (true) {
    const pit      = trav[idx];
    const inAdverse = (player === 0 && pit >= 7) || (player === 1 && pit < 7);
    if (!inAdverse || pit === forbidden) break;
    const c = board[pit];
    if (c < 2 || c > 4) break;
    chain.push(pit);
    idx = (idx - 1 + 14) % 14;
  }
  return chain;
}

function canPlay(board, player) {
  return player === 0
    ? board.slice(0, 7).some(s => s > 0)
    : board.slice(7).some(s => s > 0);
}

function checkEndGame(state) {
  if (!canPlay(state.board, 0) || !canPlay(state.board, 1)) {
    state.status = 'finished';
    const [s0, s1] = state.scores;
    state.winner = s0 > s1 ? 0 : s1 > s0 ? 1 : -1;
    state.log.push(
      `Fin de partie ! J1: ${s0} — J2: ${s1}. ` +
      (state.winner === -1 ? 'Égalité !' : `Joueur ${state.winner + 1} gagne !`)
    );
  }
}

// ── Utilitaires ───────────────────────────────────────────
function ts()    { return Math.floor(Date.now() / 1000); }
function genId() {
  return Math.random().toString(36).slice(2, 8).toUpperCase();
}

// ── Démarrage ─────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Songo API démarré sur le port ${PORT}`));