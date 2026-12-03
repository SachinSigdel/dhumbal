// One online Dhumbal table: the members, the lobby, and the match itself.
// Pure logic with no Cloudflare APIs, so it can be tested in Node. The Durable Object in
// index.js feeds it messages and delivers what it puts in `outbox`.
//
// The match runs on the same rules engine as the extension (extension/js/game.js). Inside the
// engine the players are called by seat ids (p0, p1, …); every member gets their own copy of
// the state in which they are "You", the others go by their names, and the cards they must
// not see (other hands, the deck) are replaced by placeholders.

import {
  CALL_LIMITS, GameError, MAX_PLAYERS, MIN_PLAYERS, Match, OPENING, PICK, QUICK, RACE, THROW, chooseBotThrow,
  loadMatch, saveMatch,
} from '../../extension/js/game.js';

export const ROOM_VERSION = 1;
export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no 0/O or 1/I
export const CODE_LENGTH = 4;
const YOU = 'You';
const MAX_NAME = 16;

// how long a stand-in bot waits before playing (the clients animate in between)
export const BOT_DELAY_MS = 1500;
export const BOT_DELAY_AFTER_DEAL_MS = 6000;
// a dropped connection usually comes straight back (the extension reconnects in half a second):
// only after this long is someone treated as away (lobby seat freed, host handed on, bot plays)
export const GRACE_MS = 10000;
// each player has this long for their turn (or their Salami decision); then a move is made for them
export const TURN_MS = 30000;
const TURN_START_AFTER_MOVE_MS = 1500, TURN_START_AFTER_DEAL_MS = 6000;   // the clients animate first
// a table where nobody has made a move for this long is closed
export const INACTIVE_MS = 30 * 60 * 1000;
const MESSAGE_TYPES = new Set(['start', 'next', 'again', 'leave', 'throw', 'pick', 'call', 'pass', 'ping']);

/** Shuffles with the platform's cryptographic randomness, so the deck can't be predicted
 *  from a seed. Same interface as the engine's Rng. */
export class CryptoRng {
  constructor() { this.state = 0; }
  random() {
    const [a, b] = crypto.getRandomValues(new Uint32Array(2));
    return (a * 2 ** 21 + (b >>> 11)) / 2 ** 53;
  }
  randrange(n) { return Math.floor(this.random() * n); }
  choice(items) { return items[this.randrange(items.length)]; }
  shuffle(items) {
    for (let i = items.length - 1; i > 0; i--) {
      const j = this.randrange(i + 1);
      [items[i], items[j]] = [items[j], items[i]];
    }
    return items;
  }
}

export const isValidCode = (code) => typeof code === 'string' && code.length === CODE_LENGTH
  && [...code].every((ch) => CODE_ALPHABET.includes(ch));
export const isValidId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(id);

export function newCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

export function validSettings(s) {
  if (!s || typeof s !== 'object') return null;
  const players = Number(s.players), jokers = Number(s.jokers), callLimit = Number(s.callLimit);
  if (!(players >= MIN_PLAYERS && players <= MAX_PLAYERS && Number.isInteger(players))) return null;
  if (jokers !== 1 && jokers !== 2) return null;
  if (!CALL_LIMITS.includes(callLimit)) return null;
  if (s.mode !== QUICK && s.mode !== RACE) return null;
  return { players, jokers, mode: s.mode, callLimit };
}

/** A display name: trimmed, at most 16 characters, never "You" or a bot's name, unique here. */
function cleanName(raw, taken) {
  // no control or text-direction characters (they could make one name look like another), and
  // no leading "?" (hidden cards are written "?p1.0")
  let name = String(raw ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
    .replace(/\s+/g, ' ').trim().replace(/^\?+/, '').trim().slice(0, MAX_NAME).trim();
  if (!name || name.toLowerCase() === YOU.toLowerCase() || /^bot\d$/i.test(name)) name = 'Player';
  const lower = new Set(taken.map((t) => t.toLowerCase()));
  if (!lower.has(name.toLowerCase())) return name;
  for (let k = 2; ; k++) {
    const candidate = `${name.slice(0, MAX_NAME - String(k).length - 1)} ${k}`;
    if (!lower.has(candidate.toLowerCase())) return candidate;
  }
}

/** Replace every string (values and object keys) found in `map`. */
function renameDeep(value, map) {
  if (typeof value === 'string') return Object.hasOwn(map, value) ? map[value] : value;
  if (Array.isArray(value)) return value.map((v) => renameDeep(v, map));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [Object.hasOwn(map, k) ? map[k] : k, renameDeep(v, map)]));
  }
  return value;
}

export class Room {
  /** `data` is the plain JSON kept in storage (see toJSON). */
  constructor(data) {
    this.data = data;
    this.match = data.match ? loadMatch(data.match) : null;
    if (this.match) {
      const rng = new CryptoRng();
      this.match.rng = rng;
      if (this.match.game) this.match.game.rng = rng;
    }
    this.outbox = [];      // [{ to: memberId, msg }]
    this.closed = false;   // set when the table closes for inactivity (the Durable Object then deletes it)
    data.activeAt ??= data.touchedAt ?? data.createdAt;   // (tables saved before the timers existed)
    data.turnAt ??= null;
    this.now = () => Date.now();   // tests replace the clock
  }

  static create(code, settings, host, now = Date.now()) {
    const room = new Room({
      v: ROOM_VERSION, code, settings, hostId: host.id, status: 'lobby', members: [],
      match: null, botAt: null, settleAt: null, turnAt: null, createdAt: now, touchedAt: now, activeAt: now,
    });
    room.join(host.id, host.name);
    room.members[0].awaySince = now;    // the host's connection is on its way: don't hand the table to whoever lands first
    return room;
  }

  toJSON() {
    return { ...this.data, match: this.match ? saveMatch(this.match) : null };
  }

  get members() { return this.data.members; }
  member(id) { return this.members.find((m) => m.id === id) ?? null; }
  memberBySeat(seat) { return this.members.find((m) => m.seat === seat) ?? null; }
  /** Here, or dropped only moments ago (they're probably reconnecting). */
  present(m) {
    return m.connected || (!m.left && m.awaySince != null && this.now() - m.awaySince < GRACE_MS);
  }
  get connected() { return this.members.filter((m) => this.present(m)); }

  send(to, msg) { this.outbox.push({ to, msg }); }
  error(to, message) { this.send(to, { type: 'error', message }); }

  // ---------- members ----------
  /** Add someone, or welcome back a member. Returns an error message, or null. */
  join(id, name) {
    const existing = this.member(id);
    if (existing) return null;
    if (this.data.status !== 'lobby') return 'This game has already started.';
    if (this.members.length >= this.data.settings.players) return 'This table is full.';
    this.members.push({
      id, name: cleanName(name, this.members.map((m) => m.name)), seat: null, connected: false, left: false,
      awaySince: null,
    });
    return null;
  }

  connect(id, now = this.now()) {
    const m = this.member(id);
    if (!m) return;
    m.connected = true;
    m.left = false;
    m.awaySince = null;
    this.data.touchedAt = now;
    const host = this.member(this.data.hostId);
    if (!host || !this.present(host)) this.data.hostId = id;
    this.broadcastRoom();
    this.scheduleBot(now, BOT_DELAY_MS);
    // back for their own turn after a bot was about to play it: their clock starts again
    const game = this.match?.game;
    if (game && !game.over && game.currentPlayer === m.seat && !this.data.turnAt) this.scheduleTurn(now, 0);
    if (this.match) this.send(id, { type: 'sync', view: this.viewFor(id), timer: this.timerLeft(now) });
  }

  /** Their connection closed: give them GRACE_MS to come back before anything changes. */
  disconnect(id, now = this.now()) {
    const m = this.member(id);
    if (!m) return;
    m.connected = false;
    m.awaySince = m.left ? now - GRACE_MS : now;
    this.data.touchedAt = now;
    this.settle(now);
  }

  /** Leaving on purpose: in the lobby the seat is freed; in a game a bot plays for you. */
  leave(id, now = this.now()) {
    const m = this.member(id);
    if (!m) return;
    m.left = true;
    this.disconnect(id, now);
  }

  /** Apply what being away means for anyone whose grace period is over. */
  settle(now = this.now()) {
    if (this.data.status === 'lobby' && !this.match) {
      // nobody has been dealt in yet: free the seats of people who are gone
      this.data.members = this.members.filter((x) => this.present(x));
    }
    this.passHost();
    const pending = this.members.filter((x) => !x.connected && this.present(x)).map((x) => x.awaySince + GRACE_MS);
    this.data.settleAt = pending.length ? Math.min(...pending) : null;
    this.broadcastRoom();
    this.scheduleBot(now, BOT_DELAY_MS);
  }

  passHost() {
    const host = this.member(this.data.hostId);
    if (host && this.present(host)) return;
    const next = this.connected[0];
    if (next) this.data.hostId = next.id;
  }

  roomInfo(viewerId) {
    const { code, settings, status, hostId } = this.data;
    return {
      code, settings, status,
      members: this.members.map((m) => ({
        name: m.id === viewerId ? YOU : m.name, connected: this.present(m), left: m.left,
        host: m.id === hostId, you: m.id === viewerId,
      })),
      isHost: viewerId === hostId,
    };
  }

  broadcastRoom() {
    for (const m of this.members) this.send(m.id, { type: 'room', room: this.roomInfo(m.id) });
  }

  // ---------- what one member is allowed to see ----------
  nameMap(viewerId) {
    const map = {};
    for (const m of this.members) if (m.seat) map[m.seat] = m.id === viewerId ? YOU : m.name;
    return map;
  }

  viewFor(viewerId) {
    if (!this.match) return null;
    const me = this.member(viewerId)?.seat ?? null;
    const data = JSON.parse(JSON.stringify(saveMatch(this.match)));   // a copy: saveMatch shares the live arrays
    data.rng = 0;                                  // never hand out the random state
    const g = data.game;
    if (g && !g.result) {
      g.deck = g.deck.map((_, k) => `?d${k}`);
      for (const p of g.players) if (p !== me) g.hands[p] = g.hands[p].map((_, k) => `?${p}.${k}`);
    }
    const view = renameDeep(data, this.nameMap(viewerId));
    const i = view.seats.indexOf(YOU);              // the table is drawn with you at the bottom
    if (i > 0) view.seats = [...view.seats.slice(i), ...view.seats.slice(0, i)];
    return view;
  }

  /** Tell everyone what just happened, each with their own copy of the new state. */
  emit(event) {
    for (const m of this.members) {
      const mine = m.seat === event.actor;
      let ev = event;
      if (event.pick && !event.pick.fromFloor && !mine && event.pick.card !== null) {
        ev = { ...event, pick: { ...event.pick, card: null, hidden: true } };   // a card drawn from the deck is secret
      }
      this.send(m.id, {
        type: 'event', event: renameDeep(ev, this.nameMap(m.id)), view: this.viewFor(m.id), timer: this.timerLeft(),
      });
    }
  }

  // ---------- messages from a member ----------
  handle(id, msg, now = this.now()) {
    const m = this.member(id);
    if (!m || !msg || typeof msg !== 'object') return;
    if (!MESSAGE_TYPES.has(msg.type)) return this.error(id, 'Unknown message.');   // (changes nothing to save)
    this.data.touchedAt = now;
    if (msg.type !== 'ping' && msg.type !== 'leave') this.data.activeAt = now;   // someone is playing
    try {
      switch (msg.type) {
        case 'start': return this.start(id, now);
        case 'next': return this.next(id, now);
        case 'again': return this.again(id);
        case 'leave': return this.leave(id, now);
        case 'throw': case 'pick': case 'call': case 'pass': return this.play(m, msg, now);
        case 'ping': return this.send(id, { type: 'pong' });
        default: return this.error(id, 'Unknown message.');
      }
    } catch (e) {
      if (e instanceof GameError) return this.error(id, e.message);
      throw e;
    }
  }

  start(id, now) {
    if (id !== this.data.hostId) return this.error(id, 'Only the host can start the game.');
    if (this.data.status !== 'lobby') return this.error(id, 'The game has already started.');
    const { players, jokers, mode, callLimit } = this.data.settings;
    if (this.members.length !== players) {
      const missing = players - this.members.length;
      return this.error(id, `Not enough players: waiting for ${missing} more to join.`);
    }
    this.members.forEach((member, k) => { member.seat = `p${k}`; });
    this.match = new Match({ names: this.members.map((x) => x.seat), jokers, mode, callLimit, rng: new CryptoRng() });
    this.data.status = 'playing';
    this.broadcastRoom();
    this.deal(now);
  }

  deal(now) {
    this.match.newRound();
    this.scheduleBot(now, BOT_DELAY_AFTER_DEAL_MS);
    this.scheduleTurn(now, TURN_START_AFTER_DEAL_MS);
    this.emit({ kind: 'deal' });
  }

  /** Race: the host deals the next round once everyone has seen the result. */
  next(id, now) {
    const match = this.match;
    if (!match || !match.game?.over || match.over) return this.error(id, 'There is no next round to deal.');
    if (id !== this.data.hostId) return this.error(id, 'The host deals the next round.');
    this.deal(now);
  }

  /** After a finished game: back to the lobby with the same people (those who left make room). */
  again(id) {
    if (id !== this.data.hostId) return this.error(id, 'Only the host can set up a new game.');
    if (!this.match?.over) return this.error(id, 'The game is still being played.');
    this.match = null;
    this.data.status = 'lobby';
    this.data.botAt = this.data.turnAt = null;
    this.data.members = this.members.filter((x) => !x.left);
    this.members.forEach((x) => { x.seat = null; });
    for (const x of this.members) this.send(x.id, { type: 'sync', view: null });
    this.settle(this.now());   // anyone who dropped out and stayed away frees their seat (and updates everyone)
  }

  play(member, msg, now) {
    const game = this.match?.game;
    if (!game || game.over) return this.error(member.id, 'There is no round being played.');
    const seat = member.seat;
    if (game.currentPlayer !== seat) return this.error(member.id, "It isn't your turn.");
    let event;
    if (msg.type === 'throw') {
      if (typeof msg.card !== 'string') return this.error(member.id, 'Which card?');
      const joker = typeof msg.joker === 'string' ? msg.joker : null;
      const thrown = game.throw(seat, msg.card, { alone: !!msg.alone, joker });
      event = { kind: 'throw', actor: seat, thrown };      // still their turn: their clock keeps running
    } else if (msg.type === 'pick') {
      const pick = game.pick(seat, !!msg.fromFloor, typeof msg.card === 'string' ? msg.card : null);
      if (pick.roundOver) this.match.finishRound();
      event = { kind: 'pick', actor: seat, pick };
    } else if (msg.type === 'call') {
      game.call(seat);
      this.match.finishRound();
      event = { kind: 'call', actor: seat };
    } else if (msg.type === 'pass') {
      game.passOpening(seat);
      event = { kind: 'pass', actor: seat };
    }
    if (msg.type !== 'throw') this.scheduleTurn(now, TURN_START_AFTER_MOVE_MS);
    this.scheduleBot(now, BOT_DELAY_MS);
    this.emit(event);
  }

  // ---------- the turn timer ----------
  /** Start the clock for whoever's turn it is now (people only: away players get a bot). */
  scheduleTurn(now, startIn) {
    const game = this.match?.game;
    const member = game && !game.over ? this.memberBySeat(game.currentPlayer) : null;
    this.data.turnAt = member && this.present(member) ? now + startIn + TURN_MS : null;
  }

  /** Milliseconds left on the current turn's clock, or null. */
  timerLeft(now = this.now()) {
    return this.data.turnAt ? Math.max(0, this.data.turnAt - now) : null;
  }

  /** Time's up: make a safe move for them (pass on Salami, or throw and draw; never a showdown). */
  timeUp(now) {
    this.data.turnAt = null;
    const game = this.match?.game;
    if (!game || game.over) return;
    const seat = game.currentPlayer, member = this.memberBySeat(seat);
    if (!member || !this.present(member)) return;          // they're away: the bot has it
    let event;
    if (game.phase === OPENING) {
      game.passOpening(seat);
      event = { kind: 'pass', actor: seat, timedOut: true };
    } else if (game.phase === THROW) {
      const choice = chooseBotThrow(game.hands[seat], game.floorUnlocked.has(seat));
      const thrown = game.throw(seat, choice.card, { alone: choice.alone, joker: choice.joker });
      const pick = game.botPick(seat, thrown);
      event = { kind: 'turn', actor: seat, passed: false, thrown, pick, showdown: false, timedOut: true };
    } else if (game.phase === PICK) {
      event = { kind: 'pick', actor: seat, pick: game.botPick(seat), timedOut: true };
    }
    if (game.over) this.match.finishRound();
    this.scheduleTurn(now, TURN_START_AFTER_MOVE_MS);
    this.scheduleBot(now, BOT_DELAY_MS);
    this.emit(event);
  }

  /** Nobody has made a move for INACTIVE_MS: tell everyone the table is closing. */
  close() {
    this.closed = true;
    this.data.botAt = this.data.turnAt = this.data.settleAt = null;
    for (const m of this.members) {
      this.send(m.id, { type: 'closed', message: 'This table closed after 30 minutes without anyone playing.' });
    }
  }

  // ---------- stand-in bots for people who are away ----------
  /** Whose turn needs a bot right now (null if nobody's). */
  botSeat() {
    const game = this.match?.game;
    if (!game || game.over || !this.connected.length) return null;   // nobody watching: wait
    const member = this.memberBySeat(game.currentPlayer);
    return member && !this.present(member) ? member.seat : null;
  }

  scheduleBot(now, delay) {
    this.data.botAt = this.botSeat() ? now + delay : null;
  }

  /** The Durable Object's alarm: close an inactive table; settle anyone whose grace ran out;
   *  then a bot's move or a timed-out turn, if due. */
  tick(now = this.now()) {
    if (now >= this.data.activeAt + INACTIVE_MS) { this.close(); return; }
    if (this.data.settleAt && now >= this.data.settleAt) this.settle(now);
    if (this.data.botAt && now >= this.data.botAt) this.botStep(now);
    if (this.data.turnAt && now >= this.data.turnAt) this.timeUp(now);
  }

  /** A stand-in bot's move. */
  botStep(now = this.now()) {
    this.data.botAt = null;
    const seat = this.botSeat();
    if (!seat) return;
    const game = this.match.game;
    if (game.phase === PICK) {             // they threw, then dropped out: finish their turn
      const pick = game.botPick(seat);
      if (pick.roundOver) this.match.finishRound();
      this.scheduleTurn(now, TURN_START_AFTER_MOVE_MS);
      this.scheduleBot(now, BOT_DELAY_MS);
      this.emit({ kind: 'pick', actor: seat, pick });
      return;
    }
    const turn = game.botTurn();
    if (game.over) this.match.finishRound();
    this.scheduleTurn(now, TURN_START_AFTER_MOVE_MS);
    this.scheduleBot(now, BOT_DELAY_MS);
    this.emit({
      kind: 'turn', actor: seat, passed: turn.passed, thrown: turn.thrown,
      pick: turn.pick, showdown: !!turn.showdown,
    });
  }

  /** When the Durable Object should wake up next: a bot's move, a turn running out, a grace
   *  period ending, or closing the table for inactivity. */
  nextWake() {
    const due = [this.data.botAt, this.data.settleAt, this.data.turnAt, this.data.activeAt + INACTIVE_MS].filter((t) => t);
    return Math.min(...due);
  }
}

export { OPENING };
