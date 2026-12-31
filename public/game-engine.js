(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.UnoEngine = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const COLORS = ['red', 'blue', 'green', 'yellow'];
  const COLOR_BN = { red: 'লাল', blue: 'নীল', green: 'সবুজ', yellow: 'হলুদ', wild: 'ওয়াইল্ড' };
  const COLOR_HEX = { red: '#ef4444', blue: '#3b82f6', green: '#22c55e', yellow: '#facc15' };
  const AVATARS = ['😎', '🦊', '🐯', '🐼'];
  const BOT_NAMES = ['রাফি (বট)', 'তানহা (বট)', 'সাকিব (বট)', 'নিহা (বট)'];
  const MERCY_LIMIT = 25;
  const MAX_DRAW_UNTIL_PLAYABLE = 14;

  const COLOR_ORDER = { red: 0, blue: 1, green: 2, yellow: 3, wild: 4 };
  const VALUE_ORDER = {
    '0': 0, '1': 1, '2': 2, '3': 3, '4': 4,
    '5': 5, '6': 6, '7': 7, '8': 8, '9': 9,
    'skip': 10, 'reverse': 11, 'skip_all': 12, 'discard_all': 13,
    '+2': 14, '+4': 15, 'rev+4': 16, '+6': 17, '+10': 18, 'roulette': 19
  };

  function makeCard(state, color, value) {
    return {
      id: state.cardUid++,
      color,
      value,
      rot: Math.floor(Math.random() * 34) - 17,
      ox: Math.floor(Math.random() * 14) - 7,
      oy: Math.floor(Math.random() * 14) - 7
    };
  }

  function shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  function buildDeck(state) {
    const d = [];
    for (const c of COLORS) {
      d.push(makeCard(state, c, '0'));
      for (let n = 1; n <= 9; n++) {
        d.push(makeCard(state, c, String(n)));
        d.push(makeCard(state, c, String(n)));
      }
      for (const act of ['skip', 'reverse', 'skip_all', 'discard_all', '+2', '+4']) {
        d.push(makeCard(state, c, act));
        d.push(makeCard(state, c, act));
      }
    }
    for (let i = 0; i < 4; i++) {
      d.push(makeCard(state, 'wild', 'rev+4'));
      d.push(makeCard(state, 'wild', '+6'));
      d.push(makeCard(state, 'wild', '+10'));
      d.push(makeCard(state, 'wild', 'roulette'));
    }
    return shuffle(d);
  }

  function drawOne(state) {
    if (state.deck.length === 0) {
      if (state.discard.length <= 1) {
        state.deck = shuffle(buildDeck(state).slice(0, 60));
      } else {
        const top = state.discard.pop();
        state.deck = shuffle(state.discard);
        state.discard = [top];
      }
    }
    return state.deck.pop();
  }

  function drawValue(card) {
    if (!card) return 0;
    if (card.value === '+2') return 2;
    if (card.value === '+4' || card.value === 'rev+4') return 4;
    if (card.value === '+6') return 6;
    if (card.value === '+10') return 10;
    return 0;
  }

  function isPlayable(state, card, top) {
    if (!card) return false;
    if (state.pendingDraw > 0) return drawValue(card) >= state.minStackVal;
    if (card.color === 'wild') return true;
    if (card.color === state.currentColor) return true;
    if (top && card.value === top.value) return true;
    return false;
  }

  function compareCards(a, b) {
    const ca = COLOR_ORDER[a.color] ?? 99;
    const cb = COLOR_ORDER[b.color] ?? 99;
    if (ca !== cb) return ca - cb;
    const va = VALUE_ORDER[a.value] ?? 99;
    const vb = VALUE_ORDER[b.value] ?? 99;
    if (va !== vb) return va - vb;
    return String(a.value).localeCompare(String(b.value));
  }

  function activePlayers(state) {
    return state.players.filter(p => !p.eliminated);
  }

  function nextActiveIndex(state, fromIdx, steps = 1) {
    const len = state.players.length;
    if (len === 0) return 0;
    if (steps === 0) {
      if (!state.players[fromIdx] || !state.players[fromIdx].eliminated) return fromIdx;
      steps = 1;
    }
    let idx = fromIdx;
    let moved = 0;
    let guard = 0;
    const limit = len * steps + 8;
    while (moved < steps && guard < limit) {
      idx = (idx + state.direction + len) % len;
      if (!state.players[idx].eliminated) moved++;
      guard++;
    }
    return idx;
  }

  function pickBestColor(player) {
    const counts = { red: 0, blue: 0, green: 0, yellow: 0 };
    for (const c of player.hand) {
      if (counts[c.color] !== undefined) counts[c.color]++;
    }
    return COLORS.reduce((best, col) => (counts[col] > counts[best] ? col : best), 'red');
  }

  function pickSwapTarget(state, player) {
    const others = activePlayers(state).filter(p => p.id !== player.id);
    if (!others.length) return null;
    others.sort((a, b) => a.hand.length - b.hand.length);
    return others[0];
  }

  function pickUniqueBotName(existingNames) {
    const used = new Set(existingNames || []);
    for (const name of BOT_NAMES) {
      if (!used.has(name)) return name;
    }
    let n = 1;
    while (used.has(`বট ${n}`)) n++;
    return `বট ${n}`;
  }

  function scoreBotCard(card, bot) {
    if (card.value === '+10') return 95;
    if (card.value === '+6') return 85;
    if (card.value === 'discard_all') return 80;
    if (card.value === 'skip_all') return 75;
    if (card.value === 'rev+4') return 72;
    if (card.value === '+4') return 68;
    if (card.value === 'roulette') return 66;
    if (card.value === '+2') return 60;
    if (card.value === '7' && bot.hand.length >= 6) return 65;
    if (card.value === 'skip' || card.value === 'reverse') return 50;
    return 10 + (Number(card.value) || 0);
  }

  function checkMercy(state, player) {
    if (!player.eliminated && player.hand.length >= MERCY_LIMIT) {
      player.eliminated = true;
      state.deck.push(...player.hand);
      player.hand = [];
      shuffle(state.deck);
      const message = `💀 ${player.name} ২৫+ কার্ডে নো মার্সি আউট!`;
      state.ticker = message;
      return { eliminated: true, message };
    }
    return { eliminated: false, message: null };
  }

  function checkWinner(state) {
    const alive = activePlayers(state);
    const emptyWinner = alive.find(p => p.hand.length === 0);
    if (emptyWinner) {
      return {
        winner: emptyWinner,
        title: `🏆 ${emptyWinner.name} জিতেছেন!`,
        desc: `${emptyWinner.name} সব কার্ড শেষ করে চ্যাম্পিয়ন হয়েছেন!`
      };
    }
    if (alive.length === 1) {
      return {
        winner: alive[0],
        title: `🏆 ${alive[0].name} জিতেছেন!`,
        desc: `বাকি সবাই ২৫ কার্ডে আউট! ${alive[0].name} শেষ টিকে থাকা বিজয়ী!`
      };
    }
    return null;
  }

  function initMatch(state, players) {
    state.cardUid = 1;
    state.deck = buildDeck(state);
    state.discard = [];
    state.currentIdx = 0;
    state.direction = 1;
    state.pendingDraw = 0;
    state.minStackVal = 0;
    state.gameOver = false;
    state.winnerTitle = '';
    state.winnerDesc = '';
    state.players = players;

    for (let r = 0; r < 7; r++) {
      for (const p of state.players) {
        p.hand.push(drawOne(state));
      }
    }

    let first = drawOne(state);
    let tries = 0;
    while (first.color === 'wild' && tries < 30) {
      state.deck.unshift(first);
      first = drawOne(state);
      tries++;
    }
    if (first.color === 'wild') first = makeCard(state, 'red', '5');
    first.rot = -6;
    first.ox = 0;
    first.oy = 0;
    state.discard.push(first);
    state.currentColor = first.color;
    state.ticker = 'খেলা শুরু! কার্ড খেলুন বা ডেক থেকে টানুন।';
  }

  function takeStackedPenalty(state, player) {
    const amt = state.pendingDraw;
    state.pendingDraw = 0;
    state.minStackVal = 0;
    for (let i = 0; i < amt; i++) {
      player.hand.push(drawOne(state));
    }
    const toasts = [];
    const baseMsg = `💥 ${player.name} +${amt} কার্ড খেয়েছে!`;
    state.ticker = baseMsg;
    toasts.push({ text: baseMsg, isDanger: true });

    const mercy = checkMercy(state, player);
    if (mercy.eliminated) {
      toasts.push({ text: mercy.message, isDanger: true });
    }

    const winner = checkWinner(state);
    if (!winner) {
      state.currentIdx = nextActiveIndex(state, state.currentIdx, 1);
    }

    return {
      amt,
      eliminated: mercy.eliminated,
      toasts,
      isDanger: true,
      sfx: mercy.eliminated ? 'ko' : 'boom',
      winner
    };
  }

  function drawUntilPlayable(state, player) {
    const top = state.discard[state.discard.length - 1];
    let drawn = 0;
    let found = null;
    const toasts = [];
    let eliminated = false;

    while (!found && drawn < MAX_DRAW_UNTIL_PLAYABLE && !player.eliminated) {
      const c = drawOne(state);
      player.hand.push(c);
      drawn++;
      const mercy = checkMercy(state, player);
      if (mercy.eliminated) {
        eliminated = true;
        toasts.push({ text: mercy.message, isDanger: true });
        break;
      }
      if (isPlayable(state, c, top)) {
        found = c;
      }
    }

    const winner = eliminated ? checkWinner(state) : null;
    if (!eliminated) {
      const msg = `${player.name} ${drawn}টি কার্ড টেনেছে`;
      state.ticker = msg;
      toasts.push({ text: msg, isDanger: false });
    }

    return {
      drawn,
      found,
      eliminated,
      toasts,
      sfx: eliminated ? 'ko' : 'draw',
      isDanger: eliminated,
      winner
    };
  }

  function applyPlayCard(state, player, card, chosenColor = null, swapTarget = null) {
    if (state.gameOver) return null;
    const idx = player.hand.findIndex(c => c.id === card.id);
    if (idx === -1) return null;

    player.hand.splice(idx, 1);
    card.rot = Math.floor(Math.random() * 34) - 17;
    card.ox = Math.floor(Math.random() * 14) - 7;
    card.oy = Math.floor(Math.random() * 14) - 7;
    state.discard.push(card);
    const playedCards = [card];

    state.currentColor = card.color === 'wild'
      ? (COLORS.includes(chosenColor) ? chosenColor : pickBestColor(player))
      : card.color;

    const toasts = [];
    let isDanger = false;
    let sfx = 'play';
    let stepAdvance = 1;
    let victimEliminated = false;
    let burstColors = null;
    let mainMsg = '';

    const dv = drawValue(card);

    // Resolve discard_all BEFORE UNO & empty-hand checks so all discarded cards
    // count as a single move and penalty cards are never accidentally discarded.
    if (card.value === 'discard_all') {
      const sameColor = player.hand.filter(c => c.color === card.color);
      if (sameColor.length > 0) {
        player.hand = player.hand.filter(c => c.color !== card.color);
        sameColor.forEach(sc => {
          sc.rot = Math.floor(Math.random() * 34) - 17;
          state.discard.push(sc);
          playedCards.push(sc);
        });
      }
      burstColors = [COLOR_HEX[card.color], '#fde047'];
      mainMsg = `🗑️ ${player.name} সব ${COLOR_BN[card.color]} কার্ড ফেলেছে! (${sameColor.length + 1}টি)`;
      state.ticker = mainMsg;
      toasts.push({ text: mainMsg, isDanger: false });
    }

    // Immediate win check: playing your last card (including 7, 0, or roulette)
    // ends the match immediately without swapping an empty hand away.
    const emptiedHand = player.hand.length === 0;

    if (!emptiedHand) {
      if (dv > 0) {
        state.pendingDraw += dv;
        state.minStackVal = Math.max(state.minStackVal, dv);
        if (card.value === 'rev+4') state.direction *= -1;
        sfx = 'stack';
        isDanger = dv >= 6;
        mainMsg = `🔥 ${player.name}: ${card.value.toUpperCase()}! স্ট্যাক এখন +${state.pendingDraw}`;
        state.ticker = mainMsg;
        toasts.push({ text: mainMsg, isDanger });
      } else if (card.value === 'skip') {
        sfx = 'skip';
        stepAdvance = 2;
        mainMsg = `🚫 ${player.name} পরের জনকে স্কিপ করেছে!`;
        state.ticker = mainMsg;
        toasts.push({ text: mainMsg, isDanger: false });
      } else if (card.value === 'reverse') {
        sfx = 'reverse';
        state.direction *= -1;
        if (activePlayers(state).length === 2) stepAdvance = 2;
        mainMsg = `⇄ ${player.name} খেলার দিক উল্টে দিয়েছে!`;
        state.ticker = mainMsg;
        toasts.push({ text: mainMsg, isDanger: false });
      } else if (card.value === 'skip_all') {
        sfx = 'skip';
        stepAdvance = 0;
        mainMsg = `⏭️ ${player.name}: Skip Everyone! আবার ওর পালা!`;
        state.ticker = mainMsg;
        toasts.push({ text: mainMsg, isDanger: false });
      } else if (card.value === 'discard_all') {
        // Already handled above
      } else if (card.value === '7') {
        const target = (swapTarget && !swapTarget.eliminated && swapTarget.id !== player.id)
          ? swapTarget
          : pickSwapTarget(state, player);
        if (target) {
          const tmp = player.hand;
          player.hand = target.hand;
          target.hand = tmp;
          sfx = 'swap';
          mainMsg = `🔄 ${player.name} আর ${target.name} হাত বদল করেছে!`;
          state.ticker = mainMsg;
          toasts.push({ text: mainMsg, isDanger: false });
        }
      } else if (card.value === '0') {
        const alive = activePlayers(state);
        if (alive.length > 1) {
          const saved = alive.map(p => p.hand);
          if (state.direction === 1) {
            for (let i = 0; i < alive.length; i++) alive[(i + 1) % alive.length].hand = saved[i];
          } else {
            for (let i = 0; i < alive.length; i++) alive[(i - 1 + alive.length) % alive.length].hand = saved[i];
          }
          sfx = 'swap';
          mainMsg = '🔁 ০ কার্ড! সবার হাত পরের জনের কাছে চলে গেছে!';
          state.ticker = mainMsg;
          toasts.push({ text: mainMsg, isDanger: false });
        }
      } else if (card.value === 'roulette') {
        const victim = state.players[nextActiveIndex(state, state.currentIdx, 1)];
        let drawnCount = 0;
        let hit = false;
        let mercyMsg = null;
        while (!hit && drawnCount < MERCY_LIMIT && !victim.eliminated) {
          const c = drawOne(state);
          victim.hand.push(c);
          drawnCount++;
          if (c.color === state.currentColor) hit = true;
          const mercy = checkMercy(state, victim);
          if (mercy.eliminated) {
            victimEliminated = true;
            mercyMsg = mercy.message;
            break;
          }
        }
        sfx = victimEliminated ? 'ko' : 'boom';
        isDanger = true;
        mainMsg = `🎡 কালার রুলেট (${COLOR_BN[state.currentColor]})! ${victim.name} ${drawnCount}টি কার্ড টেনেছে!`;
        state.ticker = mercyMsg || mainMsg;
        toasts.push({ text: mainMsg, isDanger: true });
        if (mercyMsg) toasts.push({ text: mercyMsg, isDanger: true });
        // If victim was eliminated, nextActiveIndex(..., 1) already skips them.
        // Stepping by 2 would wrongly skip an innocent active player!
        stepAdvance = victimEliminated ? 1 : 2;
      } else {
        state.ticker = `${player.name} ${COLOR_BN[card.color]} ${card.value} খেলেছে।`;
      }

      // UNO check runs AFTER card effect so discard_all counts cleanly and
      // 7/0 swaps never hand unintended penalty cards to another player.
      if (player.isHuman && !player.disconnected && !player.eliminated && player.hand.length === 1) {
        if (!player.unoSaid) {
          const unoPenaltyMsg = `⚠️ ${player.name} UNO চাপেননি! +2 পেনাল্টি!`;
          player.hand.push(drawOne(state), drawOne(state));
          isDanger = true;
          sfx = 'boom';
          toasts.push({ text: unoPenaltyMsg, isDanger: true });
        } else {
          const unoOkMsg = `🔥 ${player.name}: UNO!`;
          if (sfx === 'play') sfx = 'uno';
          toasts.push({ text: unoOkMsg, isDanger: false });
        }
        player.unoSaid = false;
      } else if (player.hand.length !== 1) {
        player.unoSaid = false;
      }
    } else {
      player.unoSaid = false;
    }

    const winner = checkWinner(state);
    if (!winner) {
      state.currentIdx = nextActiveIndex(state, state.currentIdx, stepAdvance);
    }

    return {
      actorId: player.id,
      playedCards,
      toasts,
      toast: toasts.length ? toasts[toasts.length - 1] : null,
      isDanger,
      sfx,
      victimEliminated,
      burstColors,
      winner
    };
  }

  return {
    COLORS,
    COLOR_BN,
    COLOR_HEX,
    AVATARS,
    BOT_NAMES,
    MERCY_LIMIT,
    MAX_DRAW_UNTIL_PLAYABLE,
    makeCard,
    shuffle,
    buildDeck,
    drawOne,
    drawValue,
    isPlayable,
    compareCards,
    activePlayers,
    nextActiveIndex,
    pickBestColor,
    pickSwapTarget,
    pickUniqueBotName,
    scoreBotCard,
    checkMercy,
    checkWinner,
    initMatch,
    takeStackedPenalty,
    drawUntilPlayable,
    applyPlayCard
  };
});
