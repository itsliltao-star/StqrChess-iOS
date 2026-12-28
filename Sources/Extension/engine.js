// StqrChess local engine: alpha-beta with full legal move generation
// (castling, en passant, promotions). Board is 64 squares, index 0 = a8,
// white pieces negative, black positive.
(function (global) {
  "use strict";

  const VALUES = { 1: 100, 2: 320, 3: 330, 4: 500, 5: 900, 6: 20000 };
  const PST = {
    1: [0,0,0,0,0,0,0,0, 5,10,10,-20,-20,10,10,5, 5,-5,-10,0,0,-10,-5,5, 0,0,0,20,20,0,0,0, 5,5,10,25,25,10,5,5,10,10,20,30,30,20,10,10,50,50,50,50,50,50,50,50,0,0,0,0,0,0,0,0],
    2: [-50,-40,-30,-30,-30,-30,-40,-50,-40,-20,0,5,5,0,-20,-40,-30,5,10,15,15,10,5,-30,-30,0,15,20,20,15,0,-30,-30,5,15,20,20,15,5,-30,-30,0,10,15,15,10,0,-30,-40,-20,0,0,0,0,-20,-40,-50,-40,-30,-30,-30,-30,-40,-50],
    3: [-20,-10,-10,-10,-10,-10,-10,-20,-10,0,0,5,5,0,0,-10,-10,0,5,10,10,5,0,-10,-10,0,10,10,10,10,0,-10,-10,5,5,10,10,5,5,-10,-10,0,5,10,10,5,0,-10,-10,0,0,0,0,0,0,-10,-20,-10,-10,-10,-10,-10,-10,-20],
    4: [0,0,5,10,10,5,0,0,-5,0,0,0,0,0,0,-5,-5,0,0,0,0,0,0,-5,-5,0,0,0,0,0,0,-5,-5,0,0,0,0,0,0,-5,-5,0,0,0,0,0,0,-5,5,10,10,10,10,10,10,5,0,0,0,0,0,0,0,0],
    5: [-20,-10,-10,-5,-5,-10,-10,-20,-10,0,0,0,0,5,0,-10,-10,0,5,5,5,5,0,-10,-5,0,5,5,5,5,0,-5,-5,0,5,5,5,5,0,-5,-10,0,5,5,5,5,0,-10,-10,0,0,0,0,0,0,-10,-20,-10,-10,-5,-5,-10,-10,-20],
    6: [20,30,10,0,0,10,30,20,20,20,0,0,0,0,20,20,-10,-20,-20,-20,-20,-20,-20,-10,-20,-30,-30,-40,-40,-30,-30,-20,-30,-40,-40,-50,-50,-40,-40,-30,-30,-40,-40,-50,-50,-40,-40,-30,-30,-40,-40,-50,-50,-40,-40,-30,-30,-40,-40,-50,-50,-40,-40,-30]
  };

  const KNIGHT_DELTAS = [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]];
  const BISHOP_DIRS = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
  const ROOK_DIRS = [[-1, 0], [1, 0], [0, -1], [0, 1]];
  const CHAR_TO_PIECE = { p: 1, n: 2, b: 3, r: 4, q: 5, k: 6 };

  // Search budget: a corrupted board must never freeze the page.
  let nodeBudget = 0;
  const MATE = 100000;
  // Positions on the current search path: a repeat is a draw, so a winning
  // side avoids shuffling and a losing side seeks it.
  let searchPath = new Set();
  // Move ordering: quiet moves that caused cutoffs are tried first.
  let killers = [];
  let historyTable = new Int32Array(64 * 64);
  // Transposition table: same position reached by different move orders is
  // searched once. Keyed by positionKey, cleared per analyze call.
  let tt = new Map();

  function onBoard(r, c) { return r >= 0 && r < 8 && c >= 0 && c < 8; }
  function idxToSq(i) { return "abcdefgh"[i % 8] + String(8 - Math.floor(i / 8)); }
  function sqToIdx(sq) {
    if (!sq || sq.length < 2) return -1;
    const f = "abcdefgh".indexOf(sq[0].toLowerCase());
    const r = 8 - Number(sq[1]);
    if (f < 0 || Number.isNaN(r) || r < 0 || r > 7) return -1;
    return r * 8 + f;
  }
  function isWhite(p) { return p < 0; }
  function isBlack(p) { return p > 0; }
  function sameSide(p, turn) { return turn === "w" ? isWhite(p) : isBlack(p); }
  function enemyOf(p, turn) { return turn === "w" ? isBlack(p) : isWhite(p); }

  function parseFEN(fen) {
    const parts = String(fen || "").trim().split(/\s+/);
    const rows = (parts[0] || "").split("/");
    if (rows.length !== 8) throw new Error("Invalid FEN");
    const board = Array(64).fill(0);
    for (let r = 0; r < 8; r++) {
      let c = 0;
      for (const ch of rows[r]) {
        if (/\d/.test(ch)) { c += Number(ch); continue; }
        const lc = ch.toLowerCase();
        if (!(lc in CHAR_TO_PIECE)) throw new Error("Invalid piece in FEN");
        if (c > 7) throw new Error("Invalid FEN (columns)");
        board[r * 8 + c] = ch === lc ? CHAR_TO_PIECE[lc] : -CHAR_TO_PIECE[lc];
        c++;
      }
      if (c !== 8) throw new Error("Invalid FEN (columns)");
    }
    const rights = parts[2] || "-";
    return {
      board,
      turn: parts[1] === "b" ? "b" : "w",
      castling: {
        K: rights.includes("K"), Q: rights.includes("Q"),
        k: rights.includes("k"), q: rights.includes("q")
      },
      ep: parts[3] && parts[3] !== "-" ? sqToIdx(parts[3]) : -1
    };
  }

  function addPawnMove(moves, from, to, promo) {
    if (promo) {
      for (const q of ["q", "r", "b", "n"]) moves.push({ from, to, promo: q });
    } else {
      moves.push({ from, to, promo: null });
    }
  }

  function generateMoves(state) {
    const { board, turn } = state;
    const moves = [];
    const forward = turn === "w" ? -1 : 1;
    const startRank = turn === "w" ? 6 : 1;
    const promoRank = turn === "w" ? 0 : 7;
    const enemy = turn === "w" ? "b" : "w";

    for (let i = 0; i < 64; i++) {
      const p = board[i];
      if (!sameSide(p, turn)) continue;
      const r = Math.floor(i / 8), c = i % 8;
      const ap = Math.abs(p);

      if (ap === 1) {
        const r1 = r + forward;
        if (onBoard(r1, c) && board[r1 * 8 + c] === 0) {
          addPawnMove(moves, i, r1 * 8 + c, r1 === promoRank);
          const r2 = r + forward * 2;
          if (r === startRank && onBoard(r2, c) && board[r2 * 8 + c] === 0) {
            moves.push({ from: i, to: r2 * 8 + c, promo: null });
          }
        }
        for (const dc of [-1, 1]) {
          const cc = c + dc, rr = r + forward;
          if (!onBoard(rr, cc)) continue;
          const target = rr * 8 + cc;
          const t = board[target];
          if (enemyOf(t, turn)) {
            addPawnMove(moves, i, target, rr === promoRank);
          } else if (t === 0 && state.ep === target) {
            const captured = board[r * 8 + cc];
            if (captured !== 0 && enemyOf(captured, turn) && Math.abs(captured) === 1) {
              moves.push({ from: i, to: target, promo: null, ep: true });
            }
          }
        }
      } else if (ap === 2) {
        for (const [dr, dc] of KNIGHT_DELTAS) {
          const rr = r + dr, cc = c + dc;
          if (!onBoard(rr, cc)) continue;
          const t = board[rr * 8 + cc];
          if (t === 0 || enemyOf(t, turn)) moves.push({ from: i, to: rr * 8 + cc, promo: null });
        }
      } else if (ap === 6) {
        for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
          if (!dr && !dc) continue;
          const rr = r + dr, cc = c + dc;
          if (!onBoard(rr, cc)) continue;
          const t = board[rr * 8 + cc];
          if (t === 0 || enemyOf(t, turn)) moves.push({ from: i, to: rr * 8 + cc, promo: null });
        }
        // Castling: rights from FEN, squares empty, king not in/through check.
        const home = turn === "w" ? 60 : 4; // e1 / e8
        if (i === home && !attacked(board, home, enemy)) {
          const canK = turn === "w" ? state.castling.K : state.castling.k;
          const canQ = turn === "w" ? state.castling.Q : state.castling.q;
          if (canK && board[home + 1] === 0 && board[home + 2] === 0 &&
              !attacked(board, home + 1, enemy) && !attacked(board, home + 2, enemy)) {
            moves.push({ from: i, to: home + 2, promo: null });
          }
          if (canQ && board[home - 1] === 0 && board[home - 2] === 0 && board[home - 3] === 0 &&
              !attacked(board, home - 1, enemy) && !attacked(board, home - 2, enemy)) {
            moves.push({ from: i, to: home - 2, promo: null });
          }
        }
      } else {
        const dirs = [];
        if (ap === 3 || ap === 5) dirs.push(...BISHOP_DIRS);
        if (ap === 4 || ap === 5) dirs.push(...ROOK_DIRS);
        for (const [dr, dc] of dirs) {
          let rr = r + dr, cc = c + dc;
          while (onBoard(rr, cc)) {
            const t = board[rr * 8 + cc];
            if (t === 0) {
              moves.push({ from: i, to: rr * 8 + cc, promo: null });
            } else {
              if (enemyOf(t, turn)) moves.push({ from: i, to: rr * 8 + cc, promo: null });
              break;
            }
            rr += dr; cc += dc;
          }
        }
      }
    }

    // Legal filter: the move must not leave our own king in check.
    const legal = [];
    for (const m of moves) {
      const next = makeMove(state, m);
      if (!inCheck(next.board, turn)) legal.push(m);
    }
    return legal;
  }

  function makeMove(state, move) {
    const b = state.board.slice();
    const turn = state.turn;
    const castling = { ...state.castling };
    let ep = -1;
    const piece = b[move.from];
    const ap = Math.abs(piece);
    b[move.from] = 0;

    if (move.ep) {
      const capRow = Math.floor(move.from / 8);
      b[capRow * 8 + (move.to % 8)] = 0;
    }

    if (move.promo) {
      const map = { q: 5, r: 4, b: 3, n: 2 };
      b[move.to] = turn === "w" ? -map[move.promo] : map[move.promo];
    } else {
      b[move.to] = piece;
    }

    // King moved two files: castle, bring the rook along.
    if (ap === 6 && Math.abs(move.to - move.from) === 2) {
      if (move.to > move.from) {
        b[move.from + 1] = b[move.from + 3];
        b[move.from + 3] = 0;
      } else {
        b[move.from - 1] = b[move.from - 4];
        b[move.from - 4] = 0;
      }
    }

    // Pawn double push: en passant square for the next move only.
    if (ap === 1 && Math.abs(move.to - move.from) === 16) {
      ep = (move.from + move.to) / 2;
    }

    // Castling rights: king moves clear both, rook moves/captures clear a side.
    if (ap === 6) {
      if (turn === "w") { castling.K = false; castling.Q = false; }
      else { castling.k = false; castling.q = false; }
    }
    if (move.from === 63 || move.to === 63) castling.K = false;
    if (move.from === 56 || move.to === 56) castling.Q = false;
    if (move.from === 7 || move.to === 7) castling.k = false;
    if (move.from === 0 || move.to === 0) castling.q = false;

    return { board: b, turn: turn === "w" ? "b" : "w", castling, ep };
  }

  function findKing(board, turn) {
    const target = turn === "w" ? -6 : 6;
    for (let i = 0; i < 64; i++) if (board[i] === target) return i;
    return -1;
  }

  function attacked(board, square, byTurn) {
    const r = Math.floor(square / 8), c = square % 8;
    const forward = byTurn === "w" ? -1 : 1;

    // Pawns attack from the square behind their forward direction.
    for (const dc of [-1, 1]) {
      const rr = r - forward, cc = c + dc;
      if (onBoard(rr, cc)) {
        const p = board[rr * 8 + cc];
        if (sameSide(p, byTurn) && Math.abs(p) === 1) return true;
      }
    }
    for (const [dr, dc] of KNIGHT_DELTAS) {
      const rr = r + dr, cc = c + dc;
      if (!onBoard(rr, cc)) continue;
      const p = board[rr * 8 + cc];
      if (sameSide(p, byTurn) && Math.abs(p) === 2) return true;
    }
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
      if (!dr && !dc) continue;
      const rr = r + dr, cc = c + dc;
      if (!onBoard(rr, cc)) continue;
      const p = board[rr * 8 + cc];
      if (sameSide(p, byTurn) && Math.abs(p) === 6) return true;
    }
    for (const [dr, dc] of BISHOP_DIRS) {
      let rr = r + dr, cc = c + dc;
      while (onBoard(rr, cc)) {
        const p = board[rr * 8 + cc];
        if (p !== 0) {
          if (sameSide(p, byTurn) && (Math.abs(p) === 3 || Math.abs(p) === 5)) return true;
          break;
        }
        rr += dr; cc += dc;
      }
    }
    for (const [dr, dc] of ROOK_DIRS) {
      let rr = r + dr, cc = c + dc;
      while (onBoard(rr, cc)) {
        const p = board[rr * 8 + cc];
        if (p !== 0) {
          if (sameSide(p, byTurn) && (Math.abs(p) === 4 || Math.abs(p) === 5)) return true;
          break;
        }
        rr += dr; cc += dc;
      }
    }
    return false;
  }

  function inCheck(board, turn) {
    const k = findKing(board, turn);
    if (k < 0) return true; // king missing: nothing legal
    return attacked(board, k, turn === "w" ? "b" : "w");
  }

  function evaluate(board) {
    let score = 0; // positive = white advantage
    const heavy = { w: 0, b: 0 }; // non-king, non-pawn pieces
    const pawns = { w: 0, b: 0 };
    const bishops = { w: 0, b: 0 };
    const pawnFiles = { w: [0, 0, 0, 0, 0, 0, 0, 0], b: [0, 0, 0, 0, 0, 0, 0, 0] };
    const pawnList = [];
    for (let i = 0; i < 64; i++) {
      const p = board[i];
      if (!p) continue;
      const ap = Math.abs(p);
      const color = isWhite(p) ? "w" : "b";
      if (ap !== 6) heavy[color]++;
      if (ap === 1) { pawns[color]++; pawnFiles[color][i % 8]++; pawnList.push(i); }
      if (ap === 3) bishops[color]++;
      const pst = PST[ap];
      const tableVal = pst ? pst[isWhite(p) ? i : (56 - (Math.floor(i / 8) * 8) + (i % 8))] : 0;
      let val = VALUES[ap] + tableVal;
      // Mobility for sliders: a blocked rook or bishop is worth less, so the
      // engine prefers moves that give its pieces room.
      if (ap >= 3 && ap <= 5) val += sliderMobility(board, i, ap) * 2;
      score += isWhite(p) ? val : -val;
    }

    // Pawn structure: doubled, isolated, passed.
    for (const i of pawnList) {
      const white = isWhite(board[i]);
      const file = i % 8, rank = Math.floor(i / 8); // rank 0 = rank 8
      const own = white ? pawnFiles.w : pawnFiles.b;
      const enemy = white ? pawnFiles.b : pawnFiles.w;
      const sign = white ? 1 : -1;
      if (own[file] > 1) score -= sign * 8; // doubled
      const isolated = (file === 0 || own[file - 1] === 0) && (file === 7 || own[file + 1] === 0);
      if (isolated) score -= sign * 12;
      // Passed: no enemy pawn on this or adjacent files ahead of it.
      let passed = true;
      for (let f = Math.max(0, file - 1); f <= Math.min(7, file + 1) && passed; f++) {
        if (!enemy[f]) continue;
        for (let r = 0; r < 8; r++) {
          const q = board[r * 8 + f];
          if (!q || Math.abs(q) !== 1 || isWhite(q) === white) continue;
          if (white ? r < rank : r > rank) { passed = false; break; }
        }
      }
      if (passed) {
        const advance = white ? (6 - rank) : (rank - 1); // 0..6
        score += sign * (12 + advance * advance * 4);
      }
    }

    // Rooks on open / semi-open files.
    for (let i = 0; i < 64; i++) {
      const p = board[i];
      if (!p || Math.abs(p) !== 4) continue;
      const file = i % 8;
      const ownPawns = isWhite(p) ? pawnFiles.w[file] : pawnFiles.b[file];
      const anyPawns = pawnFiles.w[file] + pawnFiles.b[file];
      score += (isWhite(p) ? 1 : -1) * (anyPawns === 0 ? 15 : ownPawns === 0 ? 8 : 0);
    }

    // Bishop pair.
    if (bishops.w >= 2) score += 30;
    if (bishops.b >= 2) score -= 30;

    // Mop-up: with a bare enemy king and winning material, drive it to the
    // edge, bring our own king in, and keep the heavy piece near it. Without
    // this the engine shuffles.
    const wk = findKing(board, "w");
    const bk = findKing(board, "b");
    if (wk >= 0 && bk >= 0) {
      if (score > 300 && heavy.b === 0 && pawns.b === 0) score += mopUp(bk, wk, strongestPiece(board, "w"));
      else if (score < -300 && heavy.w === 0 && pawns.w === 0) score -= mopUp(wk, bk, strongestPiece(board, "b"));
    }
    return score;
  }

  // Number of squares a slider can reach (pseudo-legal, blockers included).
  function sliderMobility(board, idx, ap) {
    const r = Math.floor(idx / 8), c = idx % 8;
    const dirs = ap === 3 ? BISHOP_DIRS : ap === 4 ? ROOK_DIRS : [...BISHOP_DIRS, ...ROOK_DIRS];
    let n = 0;
    for (const [dr, dc] of dirs) {
      let rr = r + dr, cc = c + dc;
      while (onBoard(rr, cc)) {
        const t = board[rr * 8 + cc];
        if (t !== 0) { if ((t > 0) !== (board[idx] > 0)) n++; break; }
        n++;
        rr += dr; cc += dc;
      }
    }
    return n;
  }

  function strongestPiece(board, color) {    let best = -1, bestVal = 0;
    for (let i = 0; i < 64; i++) {
      const p = board[i];
      if (!p || Math.abs(p) < 4) continue; // rook or queen
      if ((color === "w") !== isWhite(p)) continue;
      if (VALUES[Math.abs(p)] > bestVal) { bestVal = VALUES[Math.abs(p)]; best = i; }
    }
    return best;
  }

  // Bigger when the enemy king is near the edge/corner, our king is close,
  // and the heavy piece is near it too.
  function mopUp(enemyKing, ownKing, attacker) {
    const ef = enemyKing % 8, er = Math.floor(enemyKing / 8);
    const edge = Math.min(ef, 7 - ef, er, 7 - er); // 0 = on the edge
    const corner = Math.abs(ef - (ef < 4 ? 0 : 7)) + Math.abs(er - (er < 4 ? 0 : 7));
    const kd = Math.abs(ef - (ownKing % 8)) + Math.abs(er - Math.floor(ownKing / 8));
    let score = (3 - Math.min(3, edge)) * 60 + (14 - corner) * 20 + (14 - kd) * 20;
    if (attacker >= 0) {
      const ad = Math.abs(ef - (attacker % 8)) + Math.abs(er - Math.floor(attacker / 8));
      score += (14 - ad) * 8;
    }
    return score;
  }

  function moveScore(m, board) {
    const target = board[m.to];
    let s = 0;
    if (target) s += 10 * VALUES[Math.abs(target)] - VALUES[Math.abs(board[m.from])];
    if (m.promo) s += 800;
    if (m.ep) s += 100;
    return s;
  }

  // Quiescence: keep searching captures (and check evasions) past the depth
  // limit so the engine never evaluates a position one capture before mate.
  function quiesce(state, alpha, beta, maximizing, ply) {
    if (nodeBudget-- <= 0) return evaluate(state.board);
    const inChk = inCheck(state.board, state.turn);
    if (!inChk) {
      const stand = evaluate(state.board);
      if (maximizing) {
        if (stand >= beta) return beta;
        if (stand > alpha) alpha = stand;
      } else {
        if (stand <= alpha) return alpha;
        if (stand < beta) beta = stand;
      }
    }
    let moves = generateMoves(state);
    if (!inChk) moves = moves.filter(m => state.board[m.to] !== 0 || m.promo || m.ep);
    if (moves.length === 0) {
      if (inChk) return maximizing ? -(MATE - ply) : (MATE - ply);
      return evaluate(state.board);
    }
    moves.sort((a, b) => moveScore(b, state.board) - moveScore(a, state.board));
    for (const m of moves) {
      const score = quiesce(makeMove(state, m), alpha, beta, !maximizing, ply + 1);
      if (maximizing) {
        if (score >= beta) return beta;
        if (score > alpha) alpha = score;
      } else {
        if (score <= alpha) return alpha;
        if (score < beta) beta = score;
      }
    }
    return maximizing ? alpha : beta;
  }

  function alphabeta(state, depth, alpha, beta, maximizing, ply) {
    if (nodeBudget-- <= 0) return { score: evaluate(state.board), move: null };
    if (depth === 0) return { score: quiesce(state, alpha, beta, maximizing, ply || 0), move: null };
    const key = positionKey(state);
    if (searchPath.has(key)) return { score: 0, move: null }; // repetition = draw
    searchPath.add(key);
    try {
      const alpha0 = alpha, beta0 = beta;
      const entry = tt.get(key);
      if (entry && entry.depth >= depth) {
        if (entry.flag === 0) return { score: entry.score, move: entry.move };
        if (entry.flag === 1) alpha = Math.max(alpha, entry.score);
        else if (entry.flag === 2) beta = Math.min(beta, entry.score);
        if (alpha >= beta) return { score: entry.score, move: entry.move };
      }
      const moves = generateMoves(state);
      if (moves.length === 0) {
        // Mate score carries distance: faster mates win, longer losses resist.
        if (inCheck(state.board, state.turn)) return { score: maximizing ? -(MATE - ply) : (MATE - ply), move: null };
        return { score: 0, move: null }; // stalemate
      }
      // Check extension: forcing lines get one extra ply (capped), so a lone
      // check that leads nowhere gets refuted instead of scored as progress.
      if (ply < 16 && inCheck(state.board, state.turn)) depth += 1;
      moves.sort((a, b) =>
        (moveScore(b, state.board) - moveScore(a, state.board)) ||
        (orderBonus(b, ply) - orderBonus(a, ply))
      );
      let bestMove = moves[0];
      let best;

      if (maximizing) {
        best = -Infinity;
        for (const m of moves) {
          const r = alphabeta(makeMove(state, m), depth - 1, alpha, beta, false, ply + 1);
          if (r.score > best) { best = r.score; bestMove = m; }
          alpha = Math.max(alpha, best);
          if (beta <= alpha) { recordCutoff(m, state.board, ply, depth); break; }
        }
      } else {
        best = Infinity;
        for (const m of moves) {
          const r = alphabeta(makeMove(state, m), depth - 1, alpha, beta, true, ply + 1);
          if (r.score < best) { best = r.score; bestMove = m; }
          beta = Math.min(beta, best);
          if (beta <= alpha) { recordCutoff(m, state.board, ply, depth); break; }
        }
      }
      // Skip mate scores: their value depends on the root ply.
      if (nodeBudget > 0 && Math.abs(best) < MATE - 1000) {
        if (tt.size > 150000) tt.clear();
        tt.set(key, { depth, score: best, flag: best <= alpha0 ? 2 : (best >= beta0 ? 1 : 0), move: bestMove });
      }
      return { score: best, move: bestMove };
    } finally {
      searchPath.delete(key);
    }
  }

  function positionKey(state) {
    return state.board.join("") + state.turn +
      (state.castling.K ? "K" : "") + (state.castling.Q ? "Q" : "") +
      (state.castling.k ? "k" : "") + (state.castling.q ? "q" : "") +
      "|" + state.ep;
  }

  function sameMove(a, b) {
    return a.from === b.from && a.to === b.to && (a.promo || "") === (b.promo || "");
  }

  function orderBonus(m, ply) {
    const ks = killers[ply] || [];
    let s = historyTable[m.from * 64 + m.to];
    if (ks.some(k => sameMove(k, m))) s += 100000;
    return s;
  }

  function recordCutoff(m, board, ply, depth) {
    if (board[m.to] !== 0 || m.promo || m.ep) return; // captures already order well
    const ks = killers[ply] || (killers[ply] = []);
    if (!ks.some(k => sameMove(k, m))) {
      ks.unshift(m);
      if (ks.length > 2) ks.pop();
    }
    historyTable[m.from * 64 + m.to] += depth * depth;
  }

  function toUci(m) {
    if (!m) return null;
    return idxToSq(m.from) + idxToSq(m.to) + (m.promo || "");
  }

  function analyzeFen(fen, depth, history) {
    const state = parseFEN(fen);
    nodeBudget = 250000;
    searchPath = new Set();
    killers = [];
    historyTable = new Int32Array(64 * 64);
    tt = new Map();
    // Seed with recent game positions: a repeat is a draw, so the winning side
    // stops shuffling instead of cycling forever across separate analyses.
    if (Array.isArray(history)) {
      for (const h of history) {
        try { searchPath.add(positionKey(parseFEN(h))); } catch (_) {}
      }
    }
    searchPath.add(positionKey(state));
    const maximizing = state.turn === "w";
    let moves = generateMoves(state);
    if (moves.length === 0) return { best: null, lines: [], evalCp: 0, turn: state.turn };

    // Mate-in-1 first: a quiet mating move must never be pruned by ordering.
    for (const m of moves) {
      const next = makeMove(state, m);
      if (!inCheck(next.board, next.turn)) continue;
      if (generateMoves(next).length === 0) {
        const uci = toUci(m);
        const score = maximizing ? MATE - 1 : -(MATE - 1);
        return { best: uci, evalCp: score, turn: state.turn, lines: [{ uci, scoreCp: score, sanLike: uci }] };
      }
    }

    moves.sort((a, b) => moveScore(b, state.board) - moveScore(a, state.board));
    let entries = moves.map(m => ({ move: m, uci: toUci(m), score: maximizing ? -Infinity : Infinity }));
    let bestLines = null;
    let bestScore = 0;

    // Iterative deepening over every root move. Later moves get a narrowed
    // window from the best so far, so the cost stays low without ever pruning
    // a quiet move (mates often start with one).
    for (let d = 1; d <= depth; d++) {
      if (nodeBudget <= 0) break;
      let aborted = false;
      let rootBound = maximizing ? -Infinity : Infinity;
      for (const e of entries) {
        if (nodeBudget <= 0) { aborted = true; break; }
        const child = makeMove(state, e.move);
        if (d === 1) {
          // First pass only ranks; static eval is cheap and good enough.
          e.score = evaluate(child.board);
          continue;
        }
        const r = maximizing
          ? alphabeta(child, d - 1, rootBound, Infinity, false, 1)
          : alphabeta(child, d - 1, -Infinity, rootBound, true, 1);
        e.score = r.score;
        if (maximizing ? r.score > rootBound : r.score < rootBound) rootBound = r.score;
        if (nodeBudget <= 0) { aborted = true; break; }
      }
      entries.sort((a, b) => maximizing ? b.score - a.score : a.score - b.score);
      if (aborted) break;
      bestScore = entries[0].score;
      bestLines = entries.slice(0, 3).map(e => ({ uci: e.uci, scoreCp: e.score, sanLike: e.uci }));
      if (Math.abs(bestScore) > MATE - 1000) break; // mate found
    }

    if (!bestLines) {
      // Budget died in the first iteration: fall back to what we have.
      bestLines = entries.slice(0, 3).map(e => ({
        uci: e.uci,
        scoreCp: Number.isFinite(e.score) ? e.score : 0,
        sanLike: e.uci
      }));
      bestScore = bestLines[0] ? bestLines[0].scoreCp : 0;
    }
    return { best: bestLines[0] ? bestLines[0].uci : null, evalCp: bestScore, turn: state.turn, lines: bestLines };
  }

  function boardPlacement(board) {
    const chars = { 1: "p", 2: "n", 3: "b", 4: "r", 5: "q", 6: "k" };
    let out = "";
    for (let row = 0; row < 8; row++) {
      let empty = 0;
      for (let col = 0; col < 8; col++) {
        const p = board[row * 8 + col];
        if (!p) { empty++; continue; }
        if (empty) { out += String(empty); empty = 0; }
        const ch = chars[Math.abs(p)];
        out += p < 0 ? ch.toUpperCase() : ch;
      }
      if (empty) out += String(empty);
      if (row < 7) out += "/";
    }
    return out;
  }

  // Given the previous position (full FEN) and the new placement string,
  // return whose turn it is now, or null if no single legal move explains
  // the change (new game, move undo, takeback, read error...).
  function transitionTurn(prevFen, currPlacement) {
    try {
      const state = parseFEN(prevFen);
      if (boardPlacement(state.board) === currPlacement) return state.turn;
      for (const m of generateMoves(state)) {
        const next = makeMove(state, m);
        if (boardPlacement(next.board) === currPlacement) return next.turn;
      }
    } catch (_) {}
    return null;
  }

  global.StqrEngine = {
    parseFEN,
    analyzeFen,
    toUci,
    idxToSq,
    sqToIdx,
    // Debug helper: legal moves for a FEN, as UCI strings.
    legalMoves: (fen) => generateMoves(parseFEN(fen)).map(toUci),
    boardPlacement,
    transitionTurn,
    // True when the side not to move is not in check: a FEN with the wrong
    // turn would leave the opponent in check.
    isPositionLegal: (fen) => {
      try {
        const s = parseFEN(fen);
        return !inCheck(s.board, s.turn === "w" ? "b" : "w");
      } catch (_) {
        return false;
      }
    },
    // Debug helper: perft node counts, for verifying move generation.
    perft: (fen, depth) => {
      const count = (state, d) => {
        if (d === 0) return 1;
        const ms = generateMoves(state);
        if (d === 1) return ms.length;
        let n = 0;
        for (const m of ms) n += count(makeMove(state, m), d - 1);
        return n;
      };
      return count(parseFEN(fen), depth);
    }
  };
})(typeof window !== "undefined" ? window : (typeof self !== "undefined" ? self : globalThis));
