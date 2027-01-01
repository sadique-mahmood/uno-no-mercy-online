'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { server, io, rooms } = require('../server');

// Minimal Engine.IO / Socket.IO v4 polling client using built-in fetch (zero extra deps)
class MiniSocket {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.sid = null;
    this.events = new Map();
    this.closed = false;
    this.pollLoopPromise = null;
  }

  on(event, fn) {
    if (!this.events.has(event)) this.events.set(event, []);
    this.events.get(event).push(fn);
  }

  once(event, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for event: ${event}`)), timeoutMs);
      const handler = (data) => {
        clearTimeout(timer);
        const list = this.events.get(event) || [];
        const idx = list.indexOf(handler);
        if (idx >= 0) list.splice(idx, 1);
        resolve(data);
      };
      this.on(event, handler);
    });
  }

  _dispatch(event, data) {
    const list = this.events.get(event) || [];
    for (const fn of [...list]) fn(data);
  }

  async connect() {
    const r = await fetch(`${this.baseUrl}/socket.io/?EIO=4&transport=polling`);
    const body = await r.text();
    const openJson = JSON.parse(body.slice(1));
    this.sid = openJson.sid;
    // Connect default Socket.IO namespace
    await this._post('40');
    await this._pollOnce();
    this.pollLoopPromise = this._pollLoop();
    return this;
  }

  async emit(event, data) {
    const payload = data === undefined ? JSON.stringify([event]) : JSON.stringify([event, data]);
    await this._post(`42${payload}`);
  }

  async _post(body) {
    if (this.closed) return;
    await fetch(`${this.baseUrl}/socket.io/?EIO=4&transport=polling&sid=${this.sid}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body
    });
  }

  async _pollOnce() {
    if (this.closed) return;
    const r = await fetch(`${this.baseUrl}/socket.io/?EIO=4&transport=polling&sid=${this.sid}`);
    if (!r.ok || this.closed) return;
    const text = await r.text();
    const packets = text.split('\x1e');
    for (const pkt of packets) {
      if (!pkt) continue;
      if (pkt === '2') {
        await this._post('3');
      } else if (pkt.startsWith('42')) {
        const parsed = JSON.parse(pkt.slice(2));
        this._dispatch(parsed[0], parsed[1]);
      } else if (pkt.startsWith('41')) {
        this.closed = true;
      }
    }
  }

  async _pollLoop() {
    while (!this.closed) {
      try {
        await this._pollOnce();
      } catch (_) {
        break;
      }
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      await fetch(`${this.baseUrl}/socket.io/?EIO=4&transport=polling&sid=${this.sid}`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: '41'
      });
    } catch (_) {}
  }
}

function clearAllRooms() {
  for (const room of rooms.values()) {
    clearTimeout(room.botTimer);
    clearTimeout(room.turnTimer);
    clearTimeout(room.cleanupTimer);
    for (const m of room.members) clearTimeout(m.disconnectTimer);
  }
  rooms.clear();
}

test('server integration: health privacy, anti-cheat masking, bot names, reconnect, ghost-free rematch', async (t) => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const sockets = [];

  t.after(async () => {
    for (const s of sockets) await s.close();
    clearAllRooms();
    await new Promise(resolve => io.close(() => server.close(resolve)));
  });

  // 1. Static assets served
  const engineRes = await fetch(`${baseUrl}/game-engine.js`);
  assert.equal(engineRes.status, 200);
  const htmlRes = await fetch(`${baseUrl}/`);
  assert.equal(htmlRes.status, 200);

  // 2. Host & Join
  const host = await new MiniSocket(baseUrl).connect();
  sockets.push(host);
  const hostTokenP = host.once('session_token');
  const hostLobbyP = host.once('lobby_update');
  await host.emit('host_room', { name: 'সাদিক' });
  const hostSession = await hostTokenP;
  const hostLobby = await hostLobbyP;
  const roomCode = hostLobby.roomCode;
  assert.match(roomCode, /^\d{4}$/);
  assert.ok(hostSession.token.length >= 16);

  // 3. /health must NOT leak room codes
  const health = await (await fetch(`${baseUrl}/health`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.activeRooms, 1);
  assert.equal(health.rooms, undefined);
  assert.equal(JSON.stringify(health).includes(roomCode), false);

  // 3b. /api/admin/overview must reject unauthenticated & forged requests
  const adminNoAuth = await fetch(`${baseUrl}/api/admin/overview`);
  assert.equal(adminNoAuth.status, 401);
  const adminBadAuth = await fetch(`${baseUrl}/api/admin/overview`, {
    headers: { Authorization: 'Bearer fake.invalid.token1234567890' }
  });
  assert.equal(adminBadAuth.status, 401);

  // 4. Guest joins
  const guest = await new MiniSocket(baseUrl).connect();
  sockets.push(guest);
  const guestTokenP = guest.once('session_token');
  const guestLobbyP = guest.once('lobby_update');
  await guest.emit('join_room', { code: roomCode, name: 'রাফি' });
  const guestSession = await guestTokenP;
  const guestLobby = await guestLobbyP;
  assert.equal(guestLobby.members.length, 2);

  // 5. Host adds two bots — unique names required (respecting 200ms rate limit)
  const botLobby1P = host.once('lobby_update');
  await host.emit('add_bot');
  const botLobby1 = await botLobby1P;
  await new Promise(r => setTimeout(r, 230));
  const botLobby2P = host.once('lobby_update');
  await host.emit('add_bot');
  const botLobby2 = await botLobby2P;
  const names = botLobby2.members.map(m => m.name);
  assert.equal(new Set(names).size, 4);
  assert.equal(botLobby1.members.length, 3);

  // 6. Non-host cannot change bot speed
  await guest.emit('set_bot_speed', { fast: true });
  await new Promise(r => setTimeout(r, 150));
  assert.equal(rooms.get(roomCode).botSpeedFast, false);

  // 7. Start game & check anti-cheat hand masking
  const hostStateP = host.once('game_state');
  const guestStateP = guest.once('game_state');
  await host.emit('start_game');
  const hostState = await hostStateP;
  const guestState = await guestStateP;

  assert.equal(hostState.players[hostState.seatIdx].hand.length, 7);
  assert.ok(hostState.players[hostState.seatIdx].hand.every(c => c.id > 0));
  assert.ok(hostState.players[guestState.seatIdx].hand.every(c => c.id === -1 && c.value === '?'));
  assert.ok(guestState.players[hostState.seatIdx].hand.every(c => c.id === -1 && c.value === '?'));

  // 8. Unauthorized out-of-turn action is ignored
  const beforeDeck = rooms.get(roomCode).deck.length;
  await guest.emit('player_action', { kind: 'draw' });
  await new Promise(r => setTimeout(r, 120));
  assert.equal(rooms.get(roomCode).deck.length, beforeDeck);

  // 9. Reconnect with valid session token restores seat cleanly
  const hostReloaded = await new MiniSocket(baseUrl).connect();
  sockets.push(hostReloaded);
  const rejoinStateP = hostReloaded.once('game_state');
  await hostReloaded.emit('rejoin_room', { code: roomCode, token: hostSession.token });
  const rejoinedState = await rejoinStateP;
  assert.equal(rejoinedState.seatIdx, hostState.seatIdx);
  assert.equal(rejoinedState.players[rejoinedState.seatIdx].disconnected, false);

  // 10. Simulate guest unexpected disconnect, then end match & rematch:
  // ghost player MUST be dropped from room.members on rematch!
  const room = rooms.get(roomCode);
  room.members[1].disconnected = true;
  room.started = false;
  room.gameOver = true;
  clearTimeout(room.botTimer);
  clearTimeout(room.turnTimer);

  await new Promise(r => setTimeout(r, 400));
  const rematchStateP = hostReloaded.once('game_state');
  await hostReloaded.emit('start_game');
  const rematchState = await rematchStateP;
  assert.equal(rematchState.players.length, 3); // host + 2 bots, NO ghost guest!
  assert.ok(rematchState.players.every(p => p.name !== 'রাফি'));

  // 11. Voluntary leave removes member cleanly
  const afterGuestLeave = await new MiniSocket(baseUrl).connect();
  sockets.push(afterGuestLeave);
  await afterGuestLeave.emit('rejoin_room', { code: roomCode, token: guestSession.token });
  await new Promise(r => setTimeout(r, 80));
  assert.equal(rooms.get(roomCode).members.length, 3); // old guest token no longer valid

  // 12. Verify calm bot pacing: bot must NOT act instantaneously (<1.7s) after host moves
  const r2 = rooms.get(roomCode);
  r2.currentIdx = 0;
  r2.discard.push({ id: 9999, color: 'red', value: '5', rot: 0, ox: 0, oy: 0 });
  r2.currentColor = 'red';
  r2.pendingDraw = 0;
  r2.minStackVal = 0;
  r2.players[0].hand = [
    { id: 9998, color: 'red', value: '6', rot: 0, ox: 0, oy: 0 },
    { id: 9997, color: 'blue', value: '2', rot: 0, ox: 0, oy: 0 }
  ];
  r2.players[0].unoSaid = true;

  const t0 = Date.now();
  const hostPlayAckP = hostReloaded.once('game_state');
  await hostReloaded.emit('player_action', { kind: 'play', cardId: 9998 });
  const afterHostPlay = await hostPlayAckP;
  assert.equal(afterHostPlay.currentIdx, 1); // Bot seat 1 is now thinking

  // Next game_state comes when bot 1 takes its turn
  const botTurnState = await hostReloaded.once('game_state', 5000);
  const botElapsedMs = Date.now() - t0;
  assert.ok(botElapsedMs >= 1700, `Expected calm bot delay >= 1700ms, got ${botElapsedMs}ms`);
  assert.ok(botTurnState);
});
