/* ============================================================
   multi.js — Paintab マルチ(みんなで描く)
   ・各自が「自分のレイヤー」に描き、全員のレイヤーを重ねて1枚の絵にする
   ・線は「ブラシの設定+点列」で送り、受け取った側が同じブラシエンジンで描き直す
   ・Undo/Redo は、変わった範囲を画像(PNG)で送って反映する
   ・通信は Firebase Realtime Database(匿名ログイン)。firebase-config.js に設定を書く
   ============================================================ */
const DEFAULT_MAX = 8, MAX_LIMIT = 32, MAX_OWN_LAYERS = 6;
const maxOf = () => (S && S.meta && S.meta.max >= 2 && S.meta.max <= MAX_LIMIT) ? S.meta.max | 0 : DEFAULT_MAX;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const COLORS = [0xff6b6b, 0xffa94d, 0xffd43b, 0x69db7c, 0x38d9a9, 0x4dabf7, 0x9775fa, 0xf783ac];
const hx = v => '#' + (v >>> 0).toString(16).padStart(6, '0');
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const $ = id => document.getElementById(id);
let S = null; // いまのルームの状態(入っていなければ null)

/* ---------------- 通信(Firebase Realtime Database) ---------------- */
async function firebaseBackend() {
  let cfg;
  try { cfg = (await import('./firebase-config.js')).default; } catch (e) { throw new Error('NO_CONFIG'); }
  if (!cfg || !cfg.apiKey || !cfg.databaseURL || /YOUR_|ここに/.test(cfg.apiKey + cfg.databaseURL)) throw new Error('NO_CONFIG');
  const B = 'https://www.gstatic.com/firebasejs/10.12.2/';
  const [{ initializeApp }, { getAuth, signInAnonymously }, D] = await Promise.all([
    import(B + 'firebase-app.js'), import(B + 'firebase-auth.js'), import(B + 'firebase-database.js')]);
  const app = initializeApp(cfg), auth = getAuth(app), db = D.getDatabase(app);
  return {
    async init() { if (!auth.currentUser) await signInAnonymously(auth); return auth.currentUser.uid; },
    room(code) {
      const R = p => D.ref(db, `rooms/${code}/${p}`), offs = [];
      const val = async p => (await D.get(R(p))).val();
      const watch = (p, cb) => offs.push(D.onValue(R(p), s => cb(s.val() || {})));
      return {
        getMeta: () => val('meta'),
        async createMeta(meta) { if (await val('meta')) return false; await D.set(R('meta'), meta); return true; },
        getPlayers: async () => (await val('players')) || {},
        setPlayer: (uid, v) => D.set(R('players/' + uid), v),
        getOnline: async () => (await val('online')) || {},
        onPlayers: cb => watch('players', cb), onOnline: cb => watch('online', cb), onCursors: cb => watch('cur', cb),
        onOps: cb => offs.push(D.onChildAdded(R('ops'), s => cb(s.key, s.val()))),
        onLive: (uid, cb) => offs.push(D.onChildAdded(R('live/' + uid), s => cb(s.key, s.val()))),
        pushOp: v => D.push(R('ops'), v),
        pushLive: (uid, v) => D.push(R('live/' + uid), v),
        pushChat: v => D.push(R('chat'), v),
        onChat: cb => offs.push(D.onChildAdded(D.query(R('chat'), D.limitToLast(50)), s => cb(s.key, s.val()))),
        clearLive: uid => D.remove(R('live/' + uid)),
        setPresence(uid) {
          const r = R('online/' + uid), c = R('cur/' + uid);
          offs.push(D.onValue(D.ref(db, '.info/connected'), s => {
            if (s.val()) { D.onDisconnect(r).remove(); D.onDisconnect(c).remove(); D.set(r, true); }
          }));
        },
        clearPresence: uid => Promise.all([D.remove(R('online/' + uid)), D.remove(R('cur/' + uid))]),
        setCursor: (uid, v) => v ? D.set(R('cur/' + uid), v) : D.remove(R('cur/' + uid)),
        deleteRoom: () => D.remove(D.ref(db, `rooms/${code}`)),
        close() { offs.forEach(f => { try { f(); } catch (e) { } }); offs.length = 0; }
      };
    }
  };
}

/* ---------------- ブラシ(受け取った線を描き直す) ---------------- */
const tips = new Map();
function tip(col, hard) {
  const k = col + '|' + hard; let c = tips.get(k); if (c) return c;
  const N = 128; c = document.createElement('canvas'); c.width = c.height = N;
  const x = c.getContext('2d'), g = x.createRadialGradient(N / 2, N / 2, 0, N / 2, N / 2, N / 2), h = clamp(hard / 100, 0, .995);
  const rgb = `${col >> 16 & 255},${col >> 8 & 255},${col & 255}`;
  g.addColorStop(0, `rgba(${rgb},1)`); g.addColorStop(h, `rgba(${rgb},1)`); g.addColorStop(1, `rgba(${rgb},0)`);
  x.fillStyle = g; x.fillRect(0, 0, N, N);
  if (tips.size > 64) tips.clear(); tips.set(k, c); return c;
}
// 本体の stamp / strokeSeg と同じ計算(同じ絵になるように)
class Run {
  constructor(cv, p) { this.cv = cv; this.c = cv.getContext('2d'); this.p = p; this.last = null; this.carry = 0; this.bb = null; this.col = hx(p.c); }
  raw(pr) { return this.p.z * (this.p.a ? (0.2 + 0.8 * pr) : 1); }
  stamp(x, y, pr) {
    const p = this.p, d = Math.max(1, this.raw(pr)), r = d / 2, c = this.c;
    c.globalAlpha = clamp(p.f * (p.b ? (0.15 + 0.85 * pr) : 1), 0.01, 1);
    if (p.h >= 98) { c.fillStyle = p.e ? '#000' : this.col; c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.fill(); }
    else c.drawImage(tip(p.e ? 0 : p.c, p.h), x - r, y - r, d, d);
    const m = r + 2, b = this.bb || (this.bb = { x0: x - m, y0: y - m, x1: x + m, y1: y + m });
    b.x0 = Math.min(b.x0, x - m); b.y0 = Math.min(b.y0, y - m); b.x1 = Math.max(b.x1, x + m); b.y1 = Math.max(b.y1, y + m);
  }
  begin(x, y, pr) { this.last = { x, y, p: pr }; this.stamp(x, y, pr); this.carry = Math.max(0.6, this.raw(pr) * this.p.s); }
  seg(x1, y1, p1) {
    const { x: x0, y: y0, p: p0 } = this.last, dx = x1 - x0, dy = y1 - y0, d = Math.hypot(dx, dy);
    if (d === 0) return;
    let t = this.carry;
    while (t <= d) {
      const f = t / d, pr = p0 + (p1 - p0) * f;
      this.stamp(x0 + dx * f, y0 + dy * f, pr);
      t += Math.max(0.6, this.raw(pr) * this.p.s);
    }
    this.carry = t - d; this.last = { x: x1, y: y1, p: p1 };
  }
  box(W, H) {
    const b = this.bb; if (!b) return null;
    const x = clamp(Math.floor(b.x0), 0, W), y = clamp(Math.floor(b.y0), 0, H);
    return { x, y, w: clamp(Math.ceil(b.x1), 0, W) - x, h: clamp(Math.ceil(b.y1), 0, H) - y };
  }
  clear(W, H) { const b = this.box(W, H); if (b && b.w > 0 && b.h > 0) this.c.clearRect(b.x, b.y, b.w, b.h); this.c.globalAlpha = 1; }
}
const enc = pts => pts.map(q => `${+q[0].toFixed(1)},${+q[1].toFixed(1)},${+q[2].toFixed(2)}`).join(' ');
const dec = s => s ? s.split(' ').map(t => t.split(',').map(Number)) : [];
const paramsOf = s => ({ e: s.erase ? 1 : 0, c: s.col, z: s.size, o: s.op, f: s.flow, h: s.hard, s: s.sp, a: s.pS ? 1 : 0, b: s.pO ? 1 : 0 });

/* ---------------- ルームに入る ---------------- */
const genCode = () => Array.from({ length: 6 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
const send = fn => { if (!S) return; const s = S; s.sendQ = s.sendQ.then(fn).catch(e => { console.warn('[multi] send', e); if (S === s && !s.warned) { s.warned = 1; s.api.msg('通信に失敗しました。接続を確認してください'); } }); };

export const active = () => !!S;

export async function enter(api, { code, name, create, size, max }) {
  if (S) throw new Error('すでにルームに入っています');
  const be = window.PAINTAB_BACKEND || await firebaseBackend();
  const uid = await be.init();
  let room, meta;
  if (create) {
    for (let k = 0; k < 5 && !room; k++) {
      const c = genCode(), r = be.room(c), m = { w: size[0], h: size[1], t: Date.now(), owner: uid, max: Math.min(MAX_LIMIT, Math.max(2, max | 0 || DEFAULT_MAX)) };
      if (await r.createMeta(m)) { room = r; meta = m; code = c; } else r.close();
    }
    if (!room) throw new Error('ルームを作れませんでした。もう一度お試しください');
  } else {
    code = (code || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(code)) throw new Error('コードは6文字です');
    room = be.room(code); meta = await room.getMeta();
    if (!meta) { room.close(); throw new Error('ルームが見つかりません(コードを確かめてください)'); }
  }
  try {
    const [online, players] = await Promise.all([room.getOnline(), room.getPlayers()]);
    if (!online[uid] && Object.keys(online).length >= ((meta.max >= 2 && meta.max <= MAX_LIMIT) ? meta.max : DEFAULT_MAX)) throw new Error(`このルームは満員です(最大${(meta.max >= 2 && meta.max <= MAX_LIMIT) ? meta.max : DEFAULT_MAX}人)`);
    const used = new Set(Object.values(players).map(p => p.k));
    const me = players[uid] || { j: Date.now(), k: COLORS.find(c => !used.has(c)) ?? COLORS[Object.keys(players).length % COLORS.length] };
    me.n = (name || 'ゲスト').slice(0, 12);
    await room.setPlayer(uid, me);
    S = {
      api, be, room, code, uid, meta, name: me.n, players: { ...players, [uid]: me }, online: {}, cursors: {},
      layersBy: new Map(), order: new Map(), sigBy: new Map(), lastSig: '', mineIds: new Set(), runs: new Map(), liveCv: new Map(), done: new Set(), liveSeen: new Set(),
      applyQ: Promise.resolve(), sendQ: Promise.resolve(), seq: 0, cur: null, curT: 0, curOn: false,
      tmp: null, bg: null, mine: null, warned: 0
    };
  } catch (e) { room.close(); throw e; }

  api.startRoomDoc(meta.w, meta.h, 'ルーム ' + code);
  S.bg = api.getLayers()[0];
  S.tmp = document.createElement('canvas'); S.tmp.width = meta.w; S.tmp.height = meta.h;
  S.mine = layerFor(uid, '0'); S.mine.name = S.name; api.setAL(S.mine); api.setTool('brush');
  S.lastSig = sigMine();

  room.onPlayers(map => {
    if (!S) return;
    S.players = map;
    for (const u of Object.keys(map)) { if (!S.order.has(u)) layerFor(u, '0'); attachLive(u); }
    relayout(); updateUI();
  });
  room.onOnline(map => {
    if (!S) return;
    S.online = map;
    for (const u of [...S.runs.keys()]) if (!map[u]) dropRun(u);
    updateUI();
  });
  room.onCursors(map => { if (!S) return; S.cursors = map; api.ovlDirty(); });
  room.onOps((key, op) => { if (!S) return; const s = S; s.applyQ = s.applyQ.then(() => applyOp(op)).catch(e => console.warn('[multi] apply', e)); });
  room.setPresence(uid);
  room.onChat((k, v) => { if (S) addChat(v); });
  buildChat();

  api.setHooks({ strokeBegin, strokeEnd, strokeCancel, regionChanged, cursor, drawCursors, openPanel, leave, layersChanged, canAdd, ownCount, canEdit, canDelete, isLeader });
  updateUI();
  api.msg(`ルーム ${code} に入りました`);
  return code;
}

/* ---------------- レイヤー(1人が複数枚。並びは「人ごとのまとまり」) ---------------- */
function layerFor(uid, lid) {
  lid = lid || '0';
  const key = uid + '/' + lid;
  let L = S.layersBy.get(key);
  if (!L) {
    L = S.api.makeLayer('…'); L.mp = { uid, lid, mine: uid === S.uid, color: 0x888888, n: '' };
    S.layersBy.set(key, L);
    if (!S.order.has(uid)) S.order.set(uid, []);
    S.order.get(uid).push(L);
  }
  return L;
}
const mineNow = () => S.api.getLayers().filter(l => l.mp && l.mp.mine || (!l.mp && l !== S.bg));
function tagMine() {                                       // 自分で追加したレイヤーに共有用IDを付ける(新しく付けたものを返す)
  const p = S.players[S.uid], fresh = [];
  for (const l of S.api.getLayers()) {
    if (l === S.bg || l.mp) continue;
    let k = 1; while (S.layersBy.has(S.uid + '/' + k)) k++;
    l.mp = { uid: S.uid, lid: String(k), mine: true, color: p ? p.k : 0x888888, n: '' };
    S.layersBy.set(S.uid + '/' + k, l); fresh.push(l);
  }
  return fresh;
}
function hasPixels(l) {
  const d = l.ctx.getImageData(0, 0, S.meta.w, S.meta.h).data;
  for (let i = 3; i < d.length; i += 4) if (d[i]) return true;
  return false;
}
const ownCount = () => S ? mineNow().length : 0;
const isLeader = () => !!S && S.meta.owner === S.uid;                 // ルームを作った人は、全員のレイヤーを触れる
const canEdit = l => !S || !l.mp || l.mp.mine || isLeader();
function canDelete(l) {
  if (!S) return true; if (!l || !l.mp) return false;
  if (!canEdit(l)) return false;
  return S.api.getLayers().filter(x => x.mp && x.mp.uid === l.mp.uid).length >= 2;
}
function rawName(l) {                                              // 共有する名前(表示用の「人の名前・」は付けない)
  const own = S.players[l.mp.uid], pn = own ? own.n : '…';
  if (l.mp.mine) return l.name === S.name ? '' : l.name;
  if (l.name === pn) return '';
  return l.name.startsWith(pn + '・') ? l.name.slice(pn.length + 1) : l.name;
}
const sigOf = arr => JSON.stringify(arr.map(l => [l.mp.lid, rawName(l), +l.op.toFixed(3), l.blend, l.clip ? 1 : 0]));
const entriesOf = arr => arr.map(l => ({ l: l.mp.lid, n: rawName(l), o: +l.op.toFixed(3), b: l.blend, c: l.clip ? 1 : 0 }));
function canAdd() { if (!S) return true; if (ownCount() >= MAX_OWN_LAYERS) { S.api.msg(`レイヤーは1人${MAX_OWN_LAYERS}枚までです`); return false; } return true; }
const sigMine = () => sigOf(S.order.get(S.uid) || []);
function layersChanged() {                                 // 自分のレイヤー構成が変わったら、一覧を送る
  if (!S || S.applying) return;
  const fresh = tagMine();
  S.order.set(S.uid, S.api.getLayers().filter(l => l.mp && l.mp.mine));
  { const f = S.order.get(S.uid)[0]; if (f && f.clip) f.clip = false; }   // 一番下の自分のレイヤーは、他人のレイヤーに切り抜かれないように
  const al = S.api.getAL();
  if (!al || !al.mp || (!al.mp.mine && !isLeader())) { const m = S.order.get(S.uid); if (m.length) S.api.setAL(m[m.length - 1]); }
  if (isLeader()) leaderSync();
  const sig = sigMine(); if (sig === S.lastSig && !fresh.length) return;
  S.lastSig = sig;
  const id = S.uid.slice(0, 4) + Date.now().toString(36) + (S.seq++).toString(36);
  S.mineIds.add(id);
  const ls = entriesOf(S.order.get(S.uid));
  const op = { t: 'L', u: S.uid, i: id, ls };
  send(() => S.room.pushOp(op));
  for (const l of fresh) if (hasPixels(l)) regionChanged(l, 0, 0, S.meta.w, S.meta.h);   // 複製・貼り付けで増えた絵を送る
}
function leaderSync() {                                             // リーダーが他の人のレイヤー構成を変えたら、その人の分も送る
  const by = new Map();
  for (const l of S.api.getLayers()) if (l.mp && !l.mp.mine) { if (!by.has(l.mp.uid)) by.set(l.mp.uid, []); by.get(l.mp.uid).push(l); }
  for (const [u, arr] of by) {
    const sig = sigOf(arr); if (sig === S.sigBy.get(u)) continue;
    S.sigBy.set(u, sig);
    for (const l of arr) l.mp.n = rawName(l);
    S.order.set(u, arr);
    const id = S.uid.slice(0, 4) + Date.now().toString(36) + (S.seq++).toString(36);
    S.mineIds.add(id);
    const op = { t: 'LM', u: S.uid, lu: u, i: id, ls: entriesOf(arr) };
    send(() => S.room.pushOp(op));
  }
}
function relayout() {
  if (!S) return;
  const uids = [...new Set([...Object.keys(S.players), ...S.order.keys()])].sort((a, b) => {
    const pa = S.players[a], pb = S.players[b];
    return ((pa ? pa.j : 1e15) - (pb ? pb.j : 1e15)) || (a < b ? -1 : 1);
  });
  const arr = [];
  for (const u of uids) {
    const p = S.players[u];
    for (const L of S.order.get(u) || []) {
      L.mp.color = p ? p.k : 0x888888;
      if (!L.mp.mine) L.name = L.mp.n ? ((p ? p.n : '…') + '・' + L.mp.n) : (p ? p.n : '…');
      arr.push(L);
    }
  }
  S.applying = true;
  try { S.api.setLayers([S.bg, ...arr]); } finally { S.applying = false; }
  const al = S.api.getAL(), m = S.order.get(S.uid) || [];
  if ((!al || !al.mp || (!al.mp.mine && !isLeader())) && m.length) S.api.setAL(m[m.length - 1]);
  S.lastSig = sigMine();
  for (const u of S.order.keys()) if (u !== S.uid) S.sigBy.set(u, sigOf(S.order.get(u)));
}
function attachLive(uid) {
  if (uid === S.uid || S.liveSeen.has(uid)) return;
  S.liveSeen.add(uid);
  S.room.onLive(uid, (key, v) => { if (S) handleChunk(uid, v); });
}

/* ---------------- 受信: 描いている途中の線 ---------------- */
function handleChunk(uid, v) {
  if (!v || S.done.has(v.i)) return;
  let r = S.runs.get(uid);
  if (!r || r.id !== v.i) {
    if (!v.m) return;                               // 最初のかたまりが無い線は無視
    if (r) dropRun(uid);
    let cv = S.liveCv.get(uid);
    if (!cv) { cv = document.createElement('canvas'); cv.width = S.meta.w; cv.height = S.meta.h; S.liveCv.set(uid, cv); }
    const lu = (v.yu && (v.yu === uid || uid === S.meta.owner)) ? v.yu : uid;
    r = { id: v.i, run: new Run(cv, v.m), cv, lid: v.y || '0', lu };
    S.runs.set(uid, r);
    const L = layerFor(r.lu, r.lid); L.live = { cv, op: v.m.o, erase: !!v.m.e };
  }
  for (const q of dec(v.p)) { if (!r.run.last) r.run.begin(q[0], q[1], q[2]); else r.run.seg(q[0], q[1], q[2]); }
  S.api.requestCompose();
}
function dropRun(uid, id) {
  const r = S.runs.get(uid); if (!r || (id && r.id !== id)) return;
  r.run.clear(S.meta.w, S.meta.h); S.runs.delete(uid);
  const L = S.layersBy.get(r.lu + '/' + r.lid); if (L) L.live = null;
  S.api.requestCompose();
}

/* ---------------- 受信: 確定した操作 ---------------- */
async function applyOp(op) {
  if (!S || !op || S.mineIds.has(op.i)) return;         // 自分が送ったものは反映済み
  const W = S.meta.w, H = S.meta.h;
  if (op.t === 'L' || op.t === 'LM') {
    if (!Array.isArray(op.ls) || op.ls.length > 12) return;
    if (op.t === 'LM' && op.u !== S.meta.owner) return;           // 他人のレイヤー構成を変えられるのはリーダーだけ
    const tu = op.t === 'LM' ? String(op.lu) : op.u, ord = [];
    for (const e of op.ls) {
      const L = layerFor(tu, String(e.l)); L.mp.n = String(e.n || '').slice(0, 30);
      if (L.mp.mine) L.name = L.mp.n || S.name;
      L.op = Math.min(1, Math.max(0, +e.o || 0)); L.blend = typeof e.b === 'string' && e.b.length < 40 ? e.b : 'source-over'; L.clip = !!e.c;
      ord.push(L);
    }
    S.order.set(tu, ord);
    relayout(); S.api.requestCompose(); return;
  }
  const tu = (op.lu && op.u === S.meta.owner) ? String(op.lu) : op.u;   // リーダーは他の人のレイヤーに描ける
  const L = layerFor(tu, op.l);
  if (op.t === 's') {
    S.done.add(op.i); dropRun(op.u, op.i);
    const run = new Run(S.tmp, op), pts = dec(op.p);
    pts.forEach((q, i) => i ? run.seg(q[0], q[1], q[2]) : run.begin(q[0], q[1], q[2]));
    const b = run.box(W, H);
    if (b && b.w > 0 && b.h > 0) {
      L.ctx.save(); L.ctx.globalAlpha = op.o; L.ctx.globalCompositeOperation = op.e ? 'destination-out' : 'source-over';
      L.ctx.drawImage(S.tmp, b.x, b.y, b.w, b.h, b.x, b.y, b.w, b.h); L.ctx.restore();
    }
    run.clear(W, H);
  } else if (op.t === 'p') {
    const bmp = await createImageBitmap(await (await fetch(op.d)).blob());
    L.ctx.clearRect(op.x, op.y, op.w, op.h); L.ctx.drawImage(bmp, op.x, op.y);
  }
  S.api.requestCompose();
}

/* ---------------- 送信 ---------------- */
function flushLive() {
  const c = S && S.cur; if (!c) return;
  const pts = c.s.pts; if (pts.length <= c.sent) return;
  const v = { i: c.id, p: enc(pts.slice(c.sent)) }; c.sent = pts.length;
  if (!c.metaSent) { v.m = paramsOf(c.s); v.y = c.lid; if (c.lu !== S.uid) v.yu = c.lu; c.metaSent = true; }
  const uid = S.uid; send(() => S.room.pushLive(uid, v));
}
function strokeBegin(s) {
  if (!S) return;
  const id = S.uid.slice(0, 4) + Date.now().toString(36) + (S.seq++).toString(36);
  S.mineIds.add(id);
  tagMine(); const al = S.api.getAL(); const lid = al && al.mp ? al.mp.lid : '0', lu = al && al.mp ? al.mp.uid : S.uid;
  const patch = S.api.hasSel();                           // 選択範囲で切り抜かれる線は、できあがりの絵で送る
  S.cur = { s, id, lid, lu, patch, sent: 0, metaSent: false, timer: patch ? null : setInterval(flushLive, 110) };
}
function strokeEnd(s) {
  if (!S || !S.cur || S.cur.s !== s) return;
  const c = S.cur; clearInterval(c.timer); S.cur = null;
  if (c.patch) {
    const b = s.bb, W = S.meta.w, H = S.meta.h, x = clamp(Math.floor(b.x0), 0, W), y = clamp(Math.floor(b.y0), 0, H);
    regionChanged(s.layer, x, y, clamp(Math.ceil(b.x1), 0, W) - x, clamp(Math.ceil(b.y1), 0, H) - y); return;
  }
  const op = { t: 's', u: S.uid, i: c.id, l: c.lid, ...(c.lu !== S.uid ? { lu: c.lu } : {}), ...paramsOf(s), p: enc(s.pts) }, uid = S.uid;
  send(async () => { await S.room.pushOp(op); await S.room.clearLive(uid); });
}
function strokeCancel() {
  if (!S || !S.cur) return;
  clearInterval(S.cur.timer); S.cur = null;
  const uid = S.uid; send(() => S.room.clearLive(uid));
}
function regionChanged(layer, x, y, w, h) {                // Undo/Redo で変わった範囲を画像で送る
  if (!S || w <= 0 || h <= 0) return;
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  c.getContext('2d').putImageData(layer.ctx.getImageData(x, y, w, h), 0, 0);
  const d = c.toDataURL('image/png');
  if (d.length > 3000000) { S.api.msg('変更範囲が大きすぎて、相手に反映できませんでした'); return; }
  const id = S.uid.slice(0, 4) + Date.now().toString(36) + (S.seq++).toString(36);
  S.mineIds.add(id);
  tagMine();
  const op = { t: 'p', u: S.uid, i: id, l: layer.mp ? layer.mp.lid : '0', ...(layer.mp && layer.mp.uid !== S.uid ? { lu: layer.mp.uid } : {}), x, y, w, h, d };
  send(() => S.room.pushOp(op));
}
function cursor(x, y) {
  if (!S) return;
  if (x == null) { if (S.curOn) { S.curOn = false; S.room.setCursor(S.uid, null).catch(() => { }); } return; }
  const now = performance.now(); if (now - S.curT < 200) return; S.curT = now; S.curOn = true;
  S.room.setCursor(S.uid, { x: Math.round(x), y: Math.round(y) }).catch(() => { });
}
function drawCursors(ctx, toScr) {
  if (!S) return;
  ctx.save(); ctx.font = '12px system-ui,sans-serif'; ctx.textBaseline = 'middle';
  for (const [u, c] of Object.entries(S.cursors)) {
    if (u === S.uid || !S.online[u] || !c) continue;
    const p = S.players[u]; if (!p) continue;
    const s = toScr(c.x, c.y), col = hx(p.k), w = ctx.measureText(p.n).width + 10;
    ctx.beginPath(); ctx.arc(s.x, s.y, 5, 0, Math.PI * 2); ctx.fillStyle = col; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.stroke();
    ctx.fillStyle = col; ctx.beginPath(); ctx.roundRect(s.x + 9, s.y - 9, w, 18, 9); ctx.fill();
    ctx.fillStyle = '#111'; ctx.fillText(p.n, s.x + 14, s.y);
  }
  ctx.restore();
}

/* ---------------- チャット ---------------- */
let chatUI = null;
function buildChat() {
  if (!document.getElementById('mpChatCss')) {
    const st = document.createElement('style'); st.id = 'mpChatCss';
    st.textContent = `#chatBtn{position:relative;margin-right:6px}#chatBtn .bd{position:absolute;top:-4px;right:-4px;min-width:16px;height:16px;border-radius:8px;background:#e5534b;color:#fff;font-size:10px;line-height:16px;text-align:center;padding:0 4px}
#chatBox{position:fixed;right:12px;bottom:12px;width:min(320px,92vw);height:min(360px,60vh);z-index:60;background:var(--panel,#222);border:1px solid var(--edge,#444);border-radius:10px;display:none;flex-direction:column;box-shadow:0 8px 30px #0008}
#chatBox.open{display:flex}#chatBox .hd{display:flex;align-items:center;padding:8px 10px;border-bottom:1px solid var(--edge,#444);font-weight:600}
#chatBox .hd span{flex:1}#chatBox .ls{flex:1;overflow:auto;padding:8px 10px;display:flex;flex-direction:column;gap:6px;font-size:13px}
#chatBox .ls div{word-break:break-word}#chatBox .ls b{margin-right:6px}#chatBox .ls .me{align-self:flex-end;text-align:right}
#chatBox .in{display:flex;gap:6px;padding:8px;border-top:1px solid var(--edge,#444)}#chatBox .in input{flex:1;min-width:0}`;
    document.head.appendChild(st);
  }
  const btn = document.createElement('button'); btn.className = 'sm'; btn.id = 'chatBtn'; btn.title = 'チャット';
  btn.innerHTML = '<svg class="ms" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z"/></svg>';
  const rb = $('roomBtn'); rb.after(btn);
  const box = document.createElement('div'); box.id = 'chatBox';
  box.innerHTML = '<div class="hd"><span>チャット</span><button class="sm" id="chatX"><svg class="ms" viewBox="0 0 24 24" aria-hidden="true"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg></button></div><div class="ls"></div><div class="in"><input type="text" maxlength="200" placeholder="メッセージ" id="chatIn"><button class="sm" id="chatGo"><svg class="ms" viewBox="0 0 24 24" aria-hidden="true"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z"/></svg></button></div>';
  document.body.appendChild(box);
  chatUI = { btn, box, ls: box.querySelector('.ls'), inp: box.querySelector('#chatIn'), unread: 0, last: 0 };
  const toggle = open => { box.classList.toggle('open', open); if (open) { chatUI.unread = 0; badge(); chatUI.ls.scrollTop = 1e9; chatUI.inp.focus(); } };
  btn.onclick = () => toggle(!box.classList.contains('open'));
  box.querySelector('#chatX').onclick = () => toggle(false);
  const go = () => {
    const t = chatUI.inp.value.trim(); if (!t) return;
    const now = Date.now(); if (now - chatUI.last < 700) return; chatUI.last = now;
    chatUI.inp.value = '';
    const p = S.players[S.uid], v = { u: S.uid, n: S.name, k: p ? p.k : 0x888888, m: t.slice(0, 200), t: now };
    send(() => S.room.pushChat(v));
  };
  box.querySelector('#chatGo').onclick = go;
  chatUI.inp.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); go(); } e.stopPropagation(); });
}
function badge() {
  if (!chatUI) return; let b = chatUI.btn.querySelector('.bd');
  if (!chatUI.unread) { if (b) b.remove(); return; }
  if (!b) { b = document.createElement('span'); b.className = 'bd'; chatUI.btn.appendChild(b); }
  b.textContent = chatUI.unread > 99 ? '99+' : chatUI.unread;
}
function addChat(v) {
  if (!chatUI || !v || typeof v.m !== 'string') return;
  const d = document.createElement('div'), mine = v.u === S.uid; if (mine) d.className = 'me';
  const n = document.createElement('b'); n.textContent = String(v.n || '…').slice(0, 12); n.style.color = hx(typeof v.k === 'number' ? v.k : 0x888888);
  d.append(n, document.createTextNode(v.m.slice(0, 200)));
  const ls = chatUI.ls, near = ls.scrollHeight - ls.scrollTop - ls.clientHeight < 60;
  ls.appendChild(d); while (ls.children.length > 100) ls.firstChild.remove();
  if (near || mine) ls.scrollTop = 1e9;
  if (!chatUI.box.classList.contains('open') && !mine) { chatUI.unread++; badge(); }
}

/* ---------------- 画面(人数・パネル) ---------------- */
function onlineCount() { return Math.max(1, Object.keys(S.online).length); }
function updateUI() {
  if (!S) return;
  const b = $('roomBtn'); if (b) { b.hidden = false; b.innerHTML = `<svg class="ms" viewBox="0 0 24 24" aria-hidden="true"><path d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z"/></svg>${onlineCount()}/${maxOf()}`; }
  const d = $('roomPanel'); if (d && d.open) fillPanel();
}
const inviteLink = () => location.origin + location.pathname + '?room=' + S.code;
function fillPanel() {
  const d = $('roomPanel'), owner = S.meta.owner === S.uid;
  const list = Object.entries(S.players).sort((a, b) => a[1].j - b[1].j).map(([u, p]) =>
    `<li style="display:flex;align-items:center;gap:8px;padding:4px 0"><span style="width:12px;height:12px;border-radius:50%;background:${hx(p.k)};flex:none"></span>` +
    `<span style="flex:1;overflow:hidden;text-overflow:ellipsis">${esc(p.n)}${u === S.uid ? '(あなた)' : ''}${u === S.meta.owner ? ' ★リーダー' : ''}</span>` +
    `<span style="color:${S.online[u] ? '#6bd490' : '#888'}"><span class="dot"></span>${S.online[u] ? 'オンライン' : '退出中'}</span></li>`).join('');
  d.innerHTML = `<h3>ルーム ${S.code}</h3>
    <div class="row"><input type="text" id="rpLink" readonly style="flex:1;width:auto" value="${esc(inviteLink())}"><button class="btn" id="rpCopy">コピー</button></div>
    <div class="note">このリンクを送ると、みんなが入れます(最大${maxOf()}人)。</div>
    <ul style="list-style:none;margin:10px 0;padding:0">${list}</ul>
    <div class="note">それぞれ自分のレイヤー(1人${MAX_OWN_LAYERS}枚まで)に描きます。選択・変形・塗りつぶしなども、自分のレイヤーに使えます。${owner ? 'あなたはリーダーなので、全員のレイヤーを編集・削除できます。' : '他の人のレイヤーは触れません(リーダーだけが触れます)。'}元に戻す・やり直しは、自分の操作だけに効きます。</div>
    <div class="row" style="justify-content:space-between;margin-top:12px">
      <span>${owner ? '<button class="btn" id="rpDel" style="color:#ff9a8f">ルームを削除</button>' : ''}</span>
      <span><button class="btn" id="rpLeave">退出する</button> <button class="btn" id="rpClose" style="border-color:var(--accent)">閉じる</button></span></div>`;
  $('rpCopy').onclick = async () => {
    try { await navigator.clipboard.writeText(inviteLink()); S.api.msg('リンクをコピーしました'); }
    catch (e) { $('rpLink').select(); document.execCommand('copy'); S.api.msg('リンクをコピーしました'); }
  };
  $('rpClose').onclick = () => d.close();
  $('rpLeave').onclick = async () => { d.close(); if (confirm('ルームから退出しますか?(描いた絵はルームに残ります)')) await leave(); };
  if ($('rpDel')) $('rpDel').onclick = async () => {
    if (!confirm('ルームを削除しますか?全員の絵が消えて、元に戻せません。')) return;
    d.close(); try { await S.room.deleteRoom(); } catch (e) { S.api.msg('削除できませんでした'); return; } await leave();
  };
}
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function openPanel() { if (!S) return; fillPanel(); $('roomPanel').showModal(); }

export async function leave() {
  const s = S; if (!s) return;
  if (s.cur) clearInterval(s.cur.timer);
  S = null;
  s.api.setHooks(null);
  try { s.room.close(); await Promise.race([s.room.clearPresence(s.uid), new Promise(r => setTimeout(r, 1500))]); } catch (e) { }
  const b = $('roomBtn'); if (b) b.hidden = true;
  if (chatUI) { chatUI.btn.remove(); chatUI.box.remove(); chatUI = null; }
  s.api.leaveRoomDoc();
}