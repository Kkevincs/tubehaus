// Music: the apps' Music tab on the web. Albums and artists from YouTube Music, songs from YouTube,
// lyrics from LRCLIB, all through this server (/api/p/yt/music/*). Sound only: an <audio> element with
// Shaka leaving the video streams out, so a song plays like in a music app and keeps going on a locked phone.
import { $, $$, esc, icon, api, lib, dropCache, local, toast, thumb, fmtTime, el, IPHONE, siteName, modeReady, settings } from "./util.js";
import { player, navigate, popup, mi, videoInfoFast, card, norm, fillProgress, setList, dialog } from "./core.js";
import { sound } from "./sound.js";
import { loadShaka } from "./player.js";
import { $t, LANG, REGION } from "./i18n.js";

// ---------------------------------------------------------------- server
const M = "/api/p/yt/music/";
const get = (what, p = {}, ttl = 600000) => api(`${M}${what}?${new URLSearchParams({ ...p, hl: LANG, region: REGION })}`, { ttl });
const img = (u) => `${M}img?u=${encodeURIComponent(u)}`;
// a song's picture: the album cover when YouTube Music gave one, else the video's thumbnail (cropped square by CSS)
const cover = (s) => (s.art ? img(s.art) : thumb(s.id, "mqdefault"));
const bigCover = (s) => (s.art ? img(s.art) : thumb(s.id, "maxresdefault"));
const imgTag = (s, big = false) => `<img loading="lazy" alt="" src="${esc(big ? bigCover(s) : cover(s))}"${!s.art && big
  ? ` onerror="this.onerror=null;this.src='${thumb(s.id, "hqdefault")}'" onload="if(this.naturalWidth<=120)this.src='${thumb(s.id, "hqdefault")}'"` : ""}>`;
const slim = (s) => ({ id: s.id, title: s.title || "", artist: s.artist || "", artistId: s.artistId || "", len: s.len || 0, art: s.art || "", album: s.album || "", albumId: s.albumId || "" });

// ---------------------------------------------------------------- what this browser remembers (only here)
// kept in this browser, and on the server too when it keeps a library (not a public instance), so the
// apps and other browsers share it: each change goes up, the server's lists come down when Music opens
const MLISTS = ["recent", "likes", "opened", "searches"];
const mstate = (body) => modeReady.then((pub) => pub ? null : api("/api/p/yt/mstate", body ? { method: "POST", body, quiet: true } : { quiet: true })).catch(() => null);
const store = {
  get: (k) => { const v = local.get("music." + k, []); return Array.isArray(v) ? v : []; },
  set: (k, v) => local.set("music." + k, v),
  push(k, item, max) {
    const rest = store.get(k).filter((x) => x.id !== item.id);
    // the music playlists live in "opened" too (kind "mlist"); albums and artists opened never push them out
    const keep = k === "opened" && item.kind !== "mlist" ? rest.filter((x) => x.kind === "mlist") : [];
    const l = [item, ...rest.filter((x) => !keep.includes(x)).slice(0, max - 1), ...keep];
    store.set(k, l); mstate({ k, item }); return l;
  },
  drop(k, id) { store.set(k, store.get(k).filter((x) => x.id !== id)); mstate({ k, drop: id }); },
};
let mSynced = false;
// the server's lists replace these; the first time, what only this browser had goes up first
async function pullMusic() {
  if (!mSynced) {
    mSynced = true;
    const lists = Object.fromEntries(MLISTS.map((k) => [k, store.get(k)]));
    if (MLISTS.some((k) => lists[k].length)) await mstate({ lists });
  }
  const m = await mstate();
  if (!m) return false;
  let changed = false;
  for (const k of MLISTS) if (Array.isArray(m[k]) && JSON.stringify(m[k]) !== JSON.stringify(store.get(k))) { store.set(k, m[k]); changed = true; }
  const have = new Set(store.get("opened").filter((x) => x.kind === "mlist").map((x) => x.id));
  for (const x of local.get("music.mlists", [])) if (!have.has(x.id)) { store.push("opened", x, 40); changed = true; }
  return changed;
}
const liked = (id) => store.get("likes").some((x) => x.id === id);
function toggleLike(s) {
  if (!s) return;
  if (liked(s.id)) { store.drop("likes", s.id); toast($t("좋아요를 취소했어요")); }
  else { store.push("likes", slim(s), 500); toast($t("좋아요 표시한 곡에 추가했어요")); }
  paint();
}

// ---------------------------------------------------------------- the player
const audio = new Audio();
audio.preload = "auto";
const MP = { queue: [], i: -1, orig: null, shuffle: false, repeat: local.get("music.repeat", "off"), sp: null, from: "",
  radioFor: "", lyrics: null, lyricsFor: "", tab: local.get("music.tab", "queue"), open: false };
const cur = () => MP.queue[MP.i];
let seq = 0;
// the sound: this song's loudness, the effects, and a level for fading (between songs, the sleep timer)
const snd = sound(audio, "music");
const FX = { speed: +local.get("music.speed", 1) || 1, pitch: local.get("music.pitch", true) !== false, fade: +local.get("music.fade", 0) || 0,
  sleepAt: 0, sleepEnd: false, inFrom: 0, inNext: false };
function rate() {
  audio.defaultPlaybackRate = audio.playbackRate = FX.speed;
  audio.preservesPitch = audio.webkitPreservesPitch = FX.pitch;
}
rate();
const SLEEP_FADE = 10000;
// ten times a second while playing: how loud, from the fades
function fadeTick() {
  const now = Date.now(), d = audio.duration || cur()?.len || 0, t = audio.currentTime;
  let v = 1;
  const fs_ = FX.fade || (FX.sleepEnd ? 6 : 0);
  if (FX.fade && FX.inFrom) v = Math.min(v, (now - FX.inFrom) / (FX.fade * 1000));
  // the end of a song, unless it plays again right away
  if (fs_ && d > fs_ * 3 && MP.repeat !== "one" && (FX.sleepEnd || MP.i + 1 < MP.queue.length || MP.repeat === "all")) v = Math.min(v, (d - t) / FX.speed / fs_);
  if (FX.sleepAt) {
    const left = FX.sleepAt - now;
    if (left <= 0) { sleepNow(); return; }
    if (left < SLEEP_FADE) v = Math.min(v, left / SLEEP_FADE);
  }
  snd.fade(v);
}
let ticker = 0;
audio.addEventListener("playing", () => {
  if (FX.inNext) { FX.inNext = false; FX.inFrom = Date.now(); }
  clearInterval(ticker); ticker = setInterval(fadeTick, 100); fadeTick(); });
audio.addEventListener("pause", () => { clearInterval(ticker); ticker = 0; });
function sleepNow() {
  FX.sleepAt = 0; FX.sleepEnd = false;
  audio.pause();
  snd.fade(1);
  toast($t("수면 타이머로 멈췄어요"));
}
const musicFx = {
  speed: () => FX.speed,
  setSpeed(x) { FX.speed = x; local.set("music.speed", x); rate(); },
  pitch: () => FX.pitch,
  setPitch(on) { FX.pitch = on; local.set("music.pitch", on); rate(); },
  fade: () => FX.fade,
  setFade(x) { FX.fade = x; local.set("music.fade", x); if (!x) { FX.inFrom = 0; snd.fade(1); } },
  setSleep(min) {
    FX.sleepEnd = min === -1;
    FX.sleepAt = min > 0 ? Date.now() + min * 60000 : 0;
    if (!min) snd.fade(1);
  },
  sleepLeft: () => (FX.sleepEnd ? -1 : FX.sleepAt ? FX.sleepAt - Date.now() : null),
};
async function openSound() { (await import("./soundui.js")).soundDialog(musicFx); }
// an iPad says it is a Mac; its touch screen gives it away
const APPLE_TOUCH = IPHONE || /iPad/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

async function engine() {
  if (MP.sp) return MP.sp;
  await loadShaka();
  shaka.polyfill.installAll();
  const sp = new shaka.Player();
  await sp.attach(audio);
  sp.configure({
    manifest: { disableVideo: true, retryParameters: { maxAttempts: 4, baseDelay: 500, backoffFactor: 2, timeout: 20000 } },
    streaming: { bufferingGoal: 90, rebufferingGoal: 1, bufferBehind: 30,
      retryParameters: { maxAttempts: 8, baseDelay: 300, backoffFactor: 1.5, timeout: 30000, stallTimeout: 10000, connectionTimeout: 10000 } },
    abr: { enabled: false, defaultBandwidthEstimate: 1e9 },
  });
  // a stream that breaks while playing: the plain file from where it stopped
  sp.addEventListener("error", (e) => { const s = cur(); if (e.detail?.severity === 2 && s && MP.loaded === s.id && MP.direct !== s.id) direct(s, audio.currentTime); });
  return (MP.sp = sp);
}
// the plain way: the m4a sound track as a file (iPhone without MSE, or when the manifest fails)
async function direct(s, at = 0) {
  if (!s || MP.direct === s.id) { if (s) failed(s); return; }
  MP.direct = s.id;
  await dropEngine();
  if (cur() !== s) return;
  audio.src = `/latest_version?id=${encodeURIComponent(s.id)}&itag=140&local=true`;
  if (at) audio.addEventListener("loadedmetadata", () => { audio.currentTime = at; }, { once: true });
  audio.play().catch(() => { });
}
function failed(s) {
  toast($t("이 곡은 재생할 수 없어요"));
  if (MP.i + 1 < MP.queue.length) setTimeout(() => { if (cur() === s) start(MP.i + 1); }, 1200);
}

// Shaka lets go of the <audio> element (it would keep its own MediaSource on it)
async function dropEngine() {
  const sp = MP.sp;
  MP.sp = null;
  MP.loaded = "";
  if (sp) try { await sp.destroy(); } catch { }
}
// ---------------------------------------------------------------- a music video -> the song's own recording
// Lyrics are timed for the song; a music video adds an intro, a scene, an ending, so they would run early.
// Like YouTube Music, a music video plays as the song (its album track), found once and kept here.
const VIDEOISH = /\b(M\/?V|music video|official (video|audio)|lyrics?( video)?|visuali[sz]er|audio)\b|뮤직비디오|뮤비|[‘’'"“”\[\]|]/i;
const songOfs = () => { const o = local.get("music.songof", {}); return o && typeof o === "object" ? o : {}; };
const asked = new Map();
function songOf(s) {
  if (!s || s.albumId || s.mv || / - Topic$/.test(s.artist) || !VIDEOISH.test(s.title)) return Promise.resolve(null);
  const known = songOfs()[s.id];
  if (known !== undefined) return Promise.resolve(known || null);
  if (!asked.has(s.id)) {
    asked.set(s.id, get("song", { v: s.id, title: s.title, artist: s.artist, len: s.len || 0 }, 21600000)
      .then((d) => {
        const r = d?.song?.id ? slim(d.song) : null;
        const o = songOfs();
        o[s.id] = r || 0;
        const ks = Object.keys(o);
        if (ks.length > 600) for (const k of ks.slice(0, ks.length - 600)) delete o[k];
        local.set("music.songof", o);
        return r;
      }, () => null));        // not now (YouTube didn't answer): the video, and ask again next time
  }
  return asked.get(s.id);
}
const within = (p, ms) => Promise.race([p, new Promise((ok) => setTimeout(() => ok(null), ms))]);
// the same sound already (a few seconds of rounding): keep what was chosen
const swapTo = (s, r) => r && r.id !== s.id && !(s.len && r.len && Math.abs(s.len - r.len) <= 2);

async function start(i, { at = 0 } = {}) {
  let s = MP.queue[i];
  if (!s) return;
  MP.i = i;
  MP.direct = "";
  MP.loaded = "";
  const my = ++seq;
  snd.level(NaN);
  FX.inFrom = 0;
  FX.inNext = !!FX.fade && !at;
  snd.fade(FX.inNext ? 0 : 1);
  if (player.video && !player.video.paused) player.video.pause();
  show();
  paint();
  session();
  const r = await within(songOf(s), 4000);
  if (my !== seq) return;
  if (swapTo(s, r)) {
    s = MP.queue[i] = { ...r, mv: s.id, auto: s.auto };
    if (MP.orig) MP.orig = MP.orig.map((x) => (x.id === s.mv ? s : x));
    at = 0;
    paint();
    paintQueue();
  }
  // the next one, while this one plays
  setTimeout(() => songOf(MP.queue[MP.i + 1]), 3000);
  store.push("recent", slim(s), 80);
  if (MP.tab === "lyrics" && MP.open) loadLyrics();
  // how loud YouTube says it is (the server has it from the same answer as the streams)
  if (settings.soundNorm !== false) {
    const id = s.id;
    videoInfoFast(id).then((d) => { if (cur()?.id === id && d && !d.error) snd.level(d.loudnessDb); }, () => { });
  }
  // iPhone and iPad: the plain file. Their MediaSource stops taking pieces when the screen is off or the app is
  // in the background, and then the song never ends: no next song, and the time runs on past its length in silence
  const plain = APPLE_TOUCH || !(window.MediaSource || window.ManagedMediaSource);
  if (plain) { MP.direct = ""; return direct(s, at); }
  // Video view: the sound from the song's music video (its own timing, so the picture matches)
  const vid = MP.view === "video" ? await within(videoOf(s), 3000) : "";
  if (my !== seq) return;
  const src = vid || s.id;
  try {
    const sp = await engine();
    if (my !== seq) return;
    await sp.load(`/api/manifest/dash/id/${encodeURIComponent(src)}?local=true`, at || 0);
    if (my !== seq) return;
    MP.loaded = src;
    audio.play().catch(() => { });
    applyView();
  } catch (e) {
    if (my !== seq || e?.code === 7000) return;
    direct(s, at);
  }
  // near the end of the list: carry on with songs like the last one (as music apps do)
  if (MP.repeat === "off" && MP.i >= MP.queue.length - 2) extend();
}
async function extend() {
  const s = MP.queue[MP.queue.length - 1];
  if (!s || MP.radioFor === s.id) return;
  MP.radioFor = s.id;
  try {
    const d = await get("mix", { list: "RDAMVM" + s.id, v: s.id });
    const have = new Set(MP.queue.map((x) => x.id));
    const add = (d.songs || []).filter((x) => !have.has(x.id)).map((x) => ({ ...slim(x), auto: true }));
    if (add.length) { MP.queue.push(...add); if (MP.orig) MP.orig.push(...add); paintQueue(); }
  } catch { MP.radioFor = ""; }
}
function next(auto = false) {
  if (auto && FX.sleepEnd) { sleepNow(); return; }
  if (auto && MP.repeat === "one") { audio.currentTime = 0; audio.play().catch(() => { }); return; }
  if (MP.i + 1 < MP.queue.length) return start(MP.i + 1);
  if (MP.repeat === "all" && MP.queue.length) return start(0);
  if (auto) paint();
}
function prev() {
  if (audio.currentTime > 3 || MP.i <= 0) { audio.currentTime = 0; return; }
  start(MP.i - 1);
}
const toggle = () => { if (!cur()) return; if (audio.paused) { if (player.video && !player.video.paused) player.video.pause(); audio.play().catch(() => { }); } else audio.pause(); };
function shuffleArr(a) { for (let k = a.length - 1; k > 0; k--) { const j = Math.floor(Math.random() * (k + 1)); [a[k], a[j]] = [a[j], a[k]]; } return a; }
function setShuffle(on) {
  const c = cur();
  if (on && !MP.shuffle) {
    MP.orig = MP.queue.slice();
    const rest = shuffleArr(MP.queue.filter((_, k) => k !== MP.i));
    MP.queue = c ? [c, ...rest] : rest;
    MP.i = c ? 0 : -1;
  } else if (!on && MP.shuffle && MP.orig) {
    MP.queue = MP.orig;
    MP.i = Math.max(0, MP.queue.indexOf(c));
    MP.orig = null;
  }
  MP.shuffle = on;
  paint();
  paintQueue();
}
function setRepeat() {
  MP.repeat = { off: "all", all: "one", one: "off" }[MP.repeat] || "off";
  local.set("music.repeat", MP.repeat);
  toast({ off: $t("반복 안 함"), all: $t("전체 반복"), one: $t("한 곡 반복") }[MP.repeat]);
  paint();
}
/** play these songs from song i (shuffled, or followed by a radio when the list runs out) */
export function playList(songs, i = 0, { shuffle = false, from = "" } = {}) {
  songs = (songs || []).filter((s) => s && s.id);
  if (!songs.length) return;
  MP.queue = songs.map(slim);
  MP.orig = null;
  MP.shuffle = false;
  MP.radioFor = "";
  MP.from = from;
  MP.i = shuffle ? Math.floor(Math.random() * songs.length) : Math.max(0, Math.min(i, songs.length - 1));
  if (shuffle) setShuffle(true);
  start(MP.i);
}
/** a song and then the songs like it */
export async function playRadio(s, from = "") {
  playList([s], 0, { from: from || $t("{0} 라디오", s.title) });
  MP.radioFor = "";
  extend();
}
async function playMix(list, opts = {}) {
  try {
    const d = await get("mix", { list });
    if (!d.songs?.length) throw 0;
    playList(d.songs, 0, opts);
  } catch { toast($t("불러오지 못했어요")); }
}
function playNext(s) {
  if (!cur()) return playList([s]);
  MP.queue.splice(MP.i + 1, 0, slim(s));
  if (MP.orig) MP.orig.push(slim(s));
  paintQueue();
  toast($t("다음에 재생해요"));
}
function addQueue(s) {
  if (!cur()) return playList([s]);
  MP.queue.push(slim(s));
  if (MP.orig) MP.orig.push(slim(s));
  paintQueue();
  toast($t("대기열에 추가했어요"));
}
function stop() {
  seq++;
  audio.pause();
  dropEngine().then(() => { if (!cur()) { audio.removeAttribute("src"); audio.load(); } });
  MP.queue = []; MP.i = -1; MP.orig = null; MP.shuffle = false;
  closeFull();
  $("#mbar")?.setAttribute("hidden", "");
  document.body.classList.remove("has-mbar");
  if (navigator.mediaSession) navigator.mediaSession.metadata = null;
}

// a video starting stops the music, and the other way round (start() pauses the video)
if (player.video) player.video.addEventListener("play", () => { if (!audio.paused) audio.pause(); });

// lock screen / headphone buttons
function session() {
  const ms = navigator.mediaSession, s = cur();
  if (!ms || !s || typeof MediaMetadata === "undefined") return;
  const src = new URL(s.art ? img(s.art) : thumb(s.id, "hqdefault"), location.href).href;
  ms.metadata = new MediaMetadata({ title: s.title, artist: s.artist, album: s.album || "", artwork: [{ src, sizes: "544x544", type: "image/jpeg" }] });
}
if (navigator.mediaSession) {
  const ms = navigator.mediaSession;
  const on = (a, f) => { try { ms.setActionHandler(a, f); } catch { } };
  on("play", () => toggle());
  on("pause", () => audio.pause());
  on("previoustrack", () => prev());
  on("nexttrack", () => next());
  on("seekto", (d) => { if (d.seekTime != null) audio.currentTime = d.seekTime; });
  on("seekbackward", (d) => { audio.currentTime = Math.max(0, audio.currentTime - (d.seekOffset || 10)); });
  on("seekforward", (d) => { audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + (d.seekOffset || 10)); });
}

// ---------------------------------------------------------------- the bar at the bottom and the full screen
const eq = `<span class="m-eq" aria-hidden="true"><i></i><i></i><i></i></span>`;
function show() {
  if (!$("#mbar")) build();
  $("#mbar").removeAttribute("hidden");
  document.body.classList.add("has-mbar");
}
function build() {
  const bar = el(`<div id="mbar" hidden role="region" aria-label="${$t("음악 플레이어")}">
    <div class="mb-prog"><i></i></div>
    <button class="mb-info" data-mb="full" aria-label="${$t("재생 화면 열기")}"><span class="mb-art"></span><span class="mb-tx"><b></b><span></span></span></button>
    <div class="mb-ctl">
      <button class="ib mb-prev" data-mb="prev" aria-label="${$t("이전 곡")}">${icon("prev")}</button>
      <button class="ib mb-play" data-mb="play" aria-label="${$t("재생")}">${icon("play")}</button>
      <button class="ib mb-next" data-mb="next" aria-label="${$t("다음 곡")}">${icon("next")}</button>
    </div>
    <div class="mb-end">
      <span class="mb-time"></span>
      <button class="ib mb-like" data-mb="like" aria-label="${$t("좋아요")}">${icon("heart")}</button>
      <button class="ib" data-mb="lyrics" aria-label="${$t("가사")}">${icon("lyrics")}</button>
      <button class="ib" data-mb="queue" aria-label="${$t("다음 곡 목록")}">${icon("qmusic")}</button>
      <button class="ib" data-mb="close" aria-label="${$t("음악 닫기")}">${icon("close")}</button>
    </div></div>`);
  document.body.append(bar);
  bar.addEventListener("click", (e) => {
    const b = e.target.closest("[data-mb]");
    if (!b) return;
    const a = b.dataset.mb;
    if (a === "full") openFull();
    else if (a === "play") toggle();
    else if (a === "prev") prev();
    else if (a === "next") next();
    else if (a === "like") toggleLike(cur());
    else if (a === "lyrics" || a === "queue") openFull(a);
    else if (a === "close") stop();
  });
  // tap / drag on the thin line seeks
  const pr = $(".mb-prog", bar);
  pr.addEventListener("click", (e) => { const r = pr.getBoundingClientRect(); if (audio.duration) audio.currentTime = ((e.clientX - r.left) / r.width) * audio.duration; });

  const full = el(`<div id="mfull" hidden role="dialog" aria-label="${$t("재생 중")}">
    <div class="mf-bg"></div>
    <div class="mf-top">
      <button class="ib mf-down" data-mf="close" aria-label="${$t("닫기")}">${icon("down")}</button>
      <div class="mf-from"><small>${$t("재생 중")}</small><b></b></div>
      <span class="mf-tr"><button class="ib" data-mf="sound" aria-label="${$t("소리")}">${icon("eq")}</button><button class="ib" data-mf="more" aria-label="${$t("작업 메뉴")}">${icon("more")}</button></span>
    </div>
    <div class="mf-body">
      <div class="mf-main">
        <div class="mf-mode" role="tablist" hidden><button role="tab" data-mode="song">${$t("노래 보기")}</button><button role="tab" data-mode="video">${$t("동영상 보기")}</button></div>
        <div class="mf-cover"></div>
        <div class="mf-meta">
          <div class="mf-tx"><b class="mf-t"></b><a class="mf-a" data-nav></a></div>
          <button class="ib mf-like" data-mf="like" aria-label="${$t("좋아요")}">${icon("heart")}</button>
        </div>
        <div class="mf-seek"><input type="range" min="0" max="1000" value="0" step="1" aria-label="${$t("재생 위치")}"><div class="mf-times"><span>0:00</span><span>0:00</span></div></div>
        <div class="mf-ctl">
          <button class="ib mf-sh" data-mf="shuffle" aria-label="${$t("셔플")}">${icon("shuffle")}</button>
          <button class="ib mf-pv" data-mf="prev" aria-label="${$t("이전 곡")}">${icon("prev")}</button>
          <button class="mf-play" data-mf="play" aria-label="${$t("재생")}">${icon("play")}</button>
          <button class="ib mf-nx" data-mf="next" aria-label="${$t("다음 곡")}">${icon("next")}</button>
          <button class="ib mf-rp" data-mf="repeat" aria-label="${$t("반복")}">${icon("loop")}</button>
        </div>
      </div>
      <div class="mf-side">
        <div class="mf-tabs" role="tablist">
          <button role="tab" data-tab="queue">${$t("다음 곡")}</button>
          <button role="tab" data-tab="lyrics">${$t("가사")}</button>
        </div>
        <div class="mf-panel mf-queue"></div>
        <div class="mf-panel mf-lyrics" hidden></div>
      </div>
    </div></div>`);
  document.body.append(full);
  full.addEventListener("click", (e) => {
    const md = e.target.closest("[data-mode]");
    if (md) return setView(md.dataset.mode);
    const t = e.target.closest("[data-tab]");
    if (t) return setTab(t.dataset.tab, true);
    const q = e.target.closest(".mf-queue .m-row");
    if (q && !e.target.closest("[data-mmore]")) { const k = +q.dataset.k; if (k === MP.i) toggle(); else start(k); return; }
    const ly = e.target.closest(".ly-line[data-ms]");
    if (ly && MP.lyrics?.synced && MP.lySync) { setLyOff(Math.round(audio.currentTime * 1000) - +ly.dataset.ms, true); return; }
    if (ly && MP.lyrics?.synced) { audio.currentTime = Math.max(0, (+ly.dataset.ms + lyOff()) / 1000 + 0.01); if (audio.paused) toggle(); return; }
    const lo = e.target.closest("[data-lyoff]");
    if (lo) { const v = lo.dataset.lyoff; if (v === "sync") { MP.lySync = !MP.lySync; paintLySync(); } else setLyOff(v === "0" ? 0 : lyOff() + +v); return; }
    const al = e.target.closest(".mf-a[href]");
    if (al) { e.preventDefault(); e.stopPropagation(); const h = al.getAttribute("href"); closeFull(() => navigate(h)); return; }
    const b = e.target.closest("[data-mf]");
    if (!b) return;
    const a = b.dataset.mf;
    if (a === "close") closeFull();
    else if (a === "play") toggle();
    else if (a === "prev") prev();
    else if (a === "next") next();
    else if (a === "shuffle") setShuffle(!MP.shuffle);
    else if (a === "repeat") setRepeat();
    else if (a === "like") toggleLike(cur());
    else if (a === "more" && cur()) songMenu(b, cur(), { playing: true });
    else if (a === "sound") openSound();
  });
  const range = $(".mf-seek input", full);
  range.addEventListener("input", () => { MP.seeking = true; $(".mf-times span", full).textContent = fmtTime((range.value / 1000) * (audio.duration || 0)); paintRange(); });
  range.addEventListener("change", () => { if (audio.duration) audio.currentTime = (range.value / 1000) * audio.duration; MP.seeking = false; });
  // reading the lyrics by hand: stop following the song for a moment
  const lyr = $(".mf-lyrics", full);
  for (const ev of ["wheel", "touchmove"]) lyr.addEventListener(ev, () => { MP.handScroll = Date.now(); }, { passive: true });
  // swipe the cover down to close (phones)
  let y0 = null;
  $(".mf-top", full).addEventListener("touchstart", (e) => { y0 = e.touches[0].clientY; }, { passive: true });
  full.addEventListener("touchend", (e) => { if (y0 != null && e.changedTouches[0].clientY - y0 > 90) closeFull(); y0 = null; }, { passive: true });
}
function openFull(tab) {
  if (!cur()) return;
  show();
  const f = $("#mfull");
  MP.open = true;
  f.removeAttribute("hidden");
  requestAnimationFrame(() => f.classList.add("in"));
  document.documentElement.classList.add("mfull-open");
  // phones: the lyrics or the list take the cover's place only when asked for
  f.classList.toggle("panel", !!tab);
  setTab(tab || MP.tab);
  paint();
  applyView();
  if (!history.state?.mfull) history.pushState({ ...(history.state || {}), mfull: 1 }, "", location.href);
}
function hideFull() {
  const f = $("#mfull");
  if (!f || !MP.open) return false;
  MP.open = false;
  hideVideo();
  f.classList.remove("in");
  document.documentElement.classList.remove("mfull-open");
  setTimeout(() => { if (!MP.open) f.setAttribute("hidden", ""); }, 260);
  return true;
}
/** close the full screen, then (after its history entry is gone) do `then`, e.g. open a page */
function closeFull(then) {
  const was = hideFull();
  if (was && history.state?.mfull) { MP.after = typeof then === "function" ? then : null; MP.backing = true; history.back(); }
  else if (typeof then === "function") then();
}
// the back button (and a phone's back gesture) closes the full screen first; the capture phase runs before the router's
addEventListener("popstate", (e) => {
  if (MP.backing) {
    MP.backing = false;
    e.stopImmediatePropagation();
    const f = MP.after;
    MP.after = null;
    if (f) f();
  } else if (MP.open) { e.stopImmediatePropagation(); hideFull(); }
}, true);
addEventListener("keydown", (e) => {
  if (!MP.open) return;
  if (e.key === "Escape") { e.preventDefault(); closeFull(); }
  else if (e.key === " " && !e.target.closest("input, textarea, button, a")) { e.preventDefault(); e.stopPropagation(); toggle(); }
  else if (e.key === "ArrowRight" && !e.target.closest("input")) { e.stopPropagation(); audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 5); }
  else if (e.key === "ArrowLeft" && !e.target.closest("input")) { e.stopPropagation(); audio.currentTime = Math.max(0, audio.currentTime - 5); }
}, true);
function setTab(t, tapped = false) {
  const was = MP.tab;
  MP.tab = t === "lyrics" ? "lyrics" : "queue";
  local.set("music.tab", MP.tab);
  const f = $("#mfull");
  if (!f) return;
  // phones: tapping a tab opens its panel over the cover; tapping the open one again closes it
  if (tapped) f.classList.toggle("panel", !(was === MP.tab && f.classList.contains("panel")));
  $$(".mf-tabs [data-tab]", f).forEach((b) => { b.classList.toggle("on", b.dataset.tab === MP.tab); b.setAttribute("aria-selected", b.dataset.tab === MP.tab); });
  $(".mf-queue", f).hidden = MP.tab !== "queue";
  $(".mf-lyrics", f).hidden = MP.tab !== "lyrics";
  f.classList.toggle("lyr", MP.tab === "lyrics");
  if (MP.tab === "lyrics") loadLyrics(); else paintQueue(true);
}

function paint() {
  const s = cur();
  const bar = $("#mbar"), f = $("#mfull");
  if (!s || !bar) return;
  const playing = !audio.paused;
  const pic = imgTag(s);
  if (bar.dataset.id !== s.id) {
    bar.dataset.id = s.id;
    $(".mb-art", bar).innerHTML = pic;
    $(".mb-tx b", bar).textContent = s.title;
    $(".mb-tx span", bar).textContent = s.artist;
  }
  $(".mb-play", bar).innerHTML = icon(playing ? "pause" : "play");
  $(".mb-play", bar).setAttribute("aria-label", playing ? $t("일시정지") : $t("재생"));
  $(".mb-like", bar).innerHTML = icon("heart", liked(s.id) ? "fill" : "");
  $(".mb-like", bar).classList.toggle("on", liked(s.id));
  bar.classList.toggle("playing", playing);
  if (f) {
    if (f.dataset.id !== s.id) {
      f.dataset.id = s.id;
      if (vel.parentNode) hideVideo();
      $(".mf-cover", f).classList.remove("video");
      $(".mf-cover", f).innerHTML = imgTag(s, true);
      $(".mf-bg", f).style.backgroundImage = `url("${s.art ? img(s.art) : thumb(s.id, "hqdefault")}")`;
      $(".mf-t", f).textContent = s.title;
      const a = $(".mf-a", f);
      a.textContent = s.artist;
      if (s.artistId && /^UC/.test(s.artistId)) a.setAttribute("href", `/feed/music/artist/${s.artistId}`); else a.removeAttribute("href");
    }
    $(".mf-from b", f).textContent = MP.from || s.album || s.artist || "";
    $(".mf-play", f).innerHTML = icon(playing ? "pause" : "play");
    $(".mf-like", f).innerHTML = icon("heart", liked(s.id) ? "fill" : "");
    $(".mf-like", f).classList.toggle("on", liked(s.id));
    $(".mf-sh", f).classList.toggle("on", MP.shuffle);
    $(".mf-rp", f).classList.toggle("on", MP.repeat !== "off");
    $(".mf-rp", f).innerHTML = icon(MP.repeat === "one" ? "loop1" : "loop");
    f.classList.toggle("playing", playing);
    if (MP.open) paintQueue();
  }
  // the lists on the page: which song is playing
  $$(".m-row[data-id]").forEach((r) => {
    const on = r.dataset.id === s.id && (!r.closest(".mf-queue") || +r.dataset.k === MP.i);
    r.classList.toggle("on", on);
    r.classList.toggle("playing", on && playing);
  });
}
let queueSig = "";
function paintQueue(force = false) {
  const f = $("#mfull");
  if (!f || !MP.open || MP.tab !== "queue") return;
  const box = $(".mf-queue", f);
  const sig = MP.i + "|" + MP.queue.map((x) => x.id).join(",");
  if (!force && sig === queueSig) return;
  queueSig = sig;
  const up = MP.queue.slice(MP.i + 1);
  const firstAuto = up.findIndex((x) => x.auto);
  box.innerHTML = (cur() ? `<div class="mq-h">${$t("재생 중")}</div>${row(cur(), MP.i, { queue: true })}` : "")
    + (up.length ? `<div class="mq-h">${$t("다음 곡")}${MP.shuffle ? ` · ${$t("셔플")}` : ""}</div>` : `<div class="mq-empty">${$t("다음 곡이 없어요")}</div>`)
    + up.map((s, k) => (k === firstAuto ? `<div class="mq-h mq-auto">${icon("radio")}${$t("비슷한 곡 자동 재생")}</div>` : "") + row(s, MP.i + 1 + k, { queue: true })).join("");
}

// progress
let lastPos = 0;
audio.addEventListener("timeupdate", () => {
  const d = audio.duration || cur()?.len || 0, t = audio.currentTime;
  // past the song's own length and still going (a stream that never says it ended): the next song, once
  const len = cur()?.len || 0;
  if (len > 0 && t > len + 8 && MP.overran !== cur()?.id + MP.i) { MP.overran = cur()?.id + MP.i; next(true); return; }
  const bar = $("#mbar");
  if (bar) {
    $(".mb-prog i", bar).style.width = d ? (t / d) * 100 + "%" : "0";
    $(".mb-time", bar).textContent = `${fmtTime(t)} / ${fmtTime(d)}`;
  }
  const f = $("#mfull");
  if (f && MP.open && !MP.seeking) {
    $(".mf-seek input", f).value = d ? Math.round((t / d) * 1000) : 0;
    const sp = $$(".mf-times span", f);
    sp[0].textContent = fmtTime(t);
    sp[1].textContent = fmtTime(d);
    paintRange();
  }
  if (MP.open && MP.tab === "lyrics") followLyrics(t);
  const ms = navigator.mediaSession;
  if (ms?.setPositionState && d && Math.abs(t - lastPos) > 4) {
    lastPos = t;
    try { ms.setPositionState({ duration: d, position: Math.min(t, d), playbackRate: audio.playbackRate || 1 }); } catch { }
  }
});
function paintRange() {
  const r = $("#mfull .mf-seek input");
  if (r) r.style.setProperty("--p", r.value / 10 + "%");
}
for (const ev of ["play", "pause", "playing"]) audio.addEventListener(ev, () => paint());
audio.addEventListener("loadedmetadata", () => { if (audio.playbackRate !== FX.speed) rate(); });
audio.addEventListener("waiting", () => $("#mbar")?.classList.add("wait"));
audio.addEventListener("playing", () => $("#mbar")?.classList.remove("wait"));
audio.addEventListener("ended", () => next(true));
audio.addEventListener("error", () => { const s = cur(); if (s && MP.direct === s.id) failed(s); });

// ---------------------------------------------------------------- Song / Video (the full player)
// A song with a music video can show the video in place of the cover, as music apps do. In Video the sound comes
// from the video (its intro and ending included, so the picture matches it) and a muted, picture-only player
// follows the sound's clock; Song plays the album track again, from the same moment. The choice is remembered.
MP.view = local.get("music.view", "song") === "video" ? "video" : "song";
const videoOfs = () => { const o = local.get("music.videoof", {}); return o && typeof o === "object" ? o : {}; };
const vAsked = new Map();
// the music video of a song: the one it was swapped from, the song itself when it is a video, else the
// artist's own upload with the song's name and about its length (found once and kept here)
function videoOf(s) {
  if (!s) return Promise.resolve("");
  if (s.mv) return Promise.resolve(s.mv);
  if (!s.albumId && VIDEOISH.test(s.title)) return Promise.resolve(s.id);
  const known = videoOfs()[s.id];
  if (known !== undefined) return Promise.resolve(known || "");
  if (!vAsked.has(s.id)) {
    const who = (s.artist || "").split(ARTIST_SPLIT)[0].trim();
    const name = simple((s.title || "").replace(/\s*[([].*?[)\]]/g, ""));
    vAsked.set(s.id, api(`/api/v1/search?${new URLSearchParams({ q: `${who} ${s.title}`, type: "video", region: REGION })}`, { ttl: 21600000, quiet: true })
      .then((r) => {
        const v = norm(Array.isArray(r) ? r : []).find((x) => x.id !== s.id && !x.short && !x.live && byArtist(x, who)
          && !!name && simple(x.title).includes(name) && (!s.len || !x.len || Math.abs(x.len - s.len) <= 45));
        const o = videoOfs();
        o[s.id] = v?.id || 0;
        const ks = Object.keys(o);
        if (ks.length > 600) for (const k of ks.slice(0, ks.length - 600)) delete o[k];
        local.set("music.videoof", o);
        return v?.id || "";
      }, () => ""));
  }
  return vAsked.get(s.id);
}
// said outright: a HEAD request for the manifest's type can come back without one
const DASH = "application/dash+xml";
const vel = document.createElement("video");
vel.muted = true;
vel.playsInline = true;
vel.className = "mf-video";
let vsp = null, vId = "";
async function videoEngine() {
  if (vsp) return vsp;
  await loadShaka();
  shaka.polyfill.installAll();
  vsp = new shaka.Player();
  await vsp.attach(vel);
  // the picture only, at most 1080p: it fills the cover's place, not a cinema screen
  vsp.configure({ manifest: { disableAudio: true }, restrictions: { maxHeight: 1080 },
    streaming: { bufferingGoal: 30, rebufferingGoal: 1, bufferBehind: 20 } });
  return vsp;
}
// the picture follows the sound: same moment (within a third of a second), same speed, playing or not
function vsync() {
  if (!vId || !vel.parentNode) return;
  if (Math.abs(vel.currentTime - audio.currentTime) > 0.35) vel.currentTime = audio.currentTime;
  if (vel.playbackRate !== (audio.playbackRate || 1)) vel.playbackRate = audio.playbackRate || 1;
  if (audio.paused && !vel.paused) vel.pause();
  else if (!audio.paused && vel.paused) vel.play().catch(() => { });
}
for (const ev of ["play", "pause", "seeked", "ratechange", "playing"]) audio.addEventListener(ev, vsync);
setInterval(() => { if (vId && MP.open && !audio.paused) vsync(); }, 1000);
async function showVideo(id) {
  const box = $("#mfull .mf-cover");
  if (!box) return;
  if (vId !== id) {
    vId = id;
    try { await (await videoEngine()).load(`/api/manifest/dash/id/${encodeURIComponent(id)}?local=true`, audio.currentTime || 0, DASH); }
    catch { if (vId === id) vId = ""; return; }
    if (vId !== id) return;
  }
  if (vel.parentNode !== box) { box.innerHTML = ""; box.append(vel); }
  box.classList.add("video");
  vsync();
}
function hideVideo() {
  vId = "";
  vel.pause();
  vel.parentNode?.removeChild(vel);
  if (vsp) vsp.unload().catch(() => { });
}
// the sound from another source of the same song (album track <-> music video), from the same moment
async function reloadSound(id, at) {
  const my = ++seq;
  MP.loaded = "";
  try {
    const sp = await engine();
    if (my !== seq) return;
    await sp.load(`/api/manifest/dash/id/${encodeURIComponent(id)}?local=true`, at, DASH);
    if (my !== seq) return;
    MP.loaded = id;
    audio.play().catch(() => { });
  } catch (e) { if (my === seq && e?.code !== 7000) toast($t("불러오지 못했어요")); }
}
async function setView(v) {
  MP.view = v === "video" ? "video" : "song";
  local.set("music.view", MP.view);
  await applyView();
}
// the switch shows when the song has a video; the sound and the picture follow the chosen view
async function applyView() {
  const s = cur(), f = $("#mfull");
  if (!s || !f) return;
  const plain = APPLE_TOUCH || !(window.MediaSource || window.ManagedMediaSource);
  const vid = plain ? "" : await videoOf(s);
  if (cur() !== s) return;
  const sw = $(".mf-mode", f);
  sw.hidden = !vid;
  const view = vid && MP.view === "video" ? "video" : "song";
  $$("[data-mode]", sw).forEach((b) => b.classList.toggle("on", b.dataset.mode === view));
  const want = view === "video" ? vid : s.id;
  if (MP.loaded && MP.loaded !== want && !MP.direct) await reloadSound(want, audio.currentTime || 0);
  if (cur() !== s) return;
  if (view === "video" && MP.open) showVideo(vid);
  else {
    if (vel.parentNode) hideVideo();
    const box = $(".mf-cover", f);
    box.classList.remove("video");
    if (!$("img", box)) box.innerHTML = imgTag(s, true);
  }
}

// ---------------------------------------------------------------- lyrics (LRCLIB, asked only when opened)
async function loadLyrics() {
  const s = cur();
  const box = $("#mfull .mf-lyrics");
  if (!s || !box) return;
  if (MP.lyricsFor === s.id) return;
  MP.lyricsFor = s.id;
  MP.lyrics = null;
  MP.lySync = false;
  box.innerHTML = `<div class="ly-wait"><span class="spin"></span>${$t("가사를 찾는 중")}</div>`;
  try {
    const d = await get("lyrics", { v: s.id, title: s.title, artist: s.artist, len: s.len || Math.round(audio.duration) || 0 }, 3600000);
    if (cur() !== s) return;
    MP.lyrics = d;
    if (!d.lines?.length) {
      box.innerHTML = `<div class="ly-none">${icon("lyrics")}<p>${$t("이 곡의 가사를 찾지 못했어요")}</p></div>`;
      return;
    }
    box.innerHTML = `<div class="ly ${d.synced ? "synced" : ""}">${d.synced ? '<div class="ly-pad"></div>' : ""}${d.lines.map(([ms, w]) =>
      w ? `<p class="ly-line"${d.synced ? ` data-ms="${ms}"` : ""}><span>${esc(w)}</span></p>` : `<p class="ly-gap">${d.synced ? "♪" : ""}</p>`).join("")}${d.synced ? '<div class="ly-pad"></div>' : ""}
      <div class="ly-src">${$t("가사 제공: {0}", "LRCLIB")}</div></div>`;
    MP.lyLine = -1;
    paintLySync();
    followLyrics(audio.currentTime, true);
  } catch {
    if (cur() !== s) return;
    MP.lyricsFor = "";
    box.innerHTML = `<div class="ly-none">${icon("info")}<p>${$t("가사를 불러오지 못했어요")}</p><button class="pill" onclick="this.closest('.mf-lyrics').dispatchEvent(new Event('retry'))">${$t("다시 시도")}</button></div>`;
    box.addEventListener("retry", loadLyrics, { once: true });
  }
}
// the listener's nudge for a song's lyrics (ms; more = later), kept in this browser for the next time
const lyOffs = () => { const o = local.get("music.lyoff", {}); return o && typeof o === "object" ? o : {}; };
function lyOff() { const s = cur(); return (s && lyOffs()[s.id]) || 0; }
function setLyOff(v, done) {
  const s = cur();
  if (!s) return;
  const o = lyOffs();
  v = Math.max(-120000, Math.min(120000, Math.round(v / 50) * 50));
  delete o[s.id];
  if (v) o[s.id] = v;
  const ks = Object.keys(o);
  if (ks.length > 400) for (const k of ks.slice(0, ks.length - 400)) delete o[k];
  local.set("music.lyoff", o);
  if (done) MP.lySync = false;
  paintLySync();
  followLyrics(audio.currentTime, true);
}
function paintLySync() {
  const bar = $("#mfull .ly-sync");
  if (!bar) return;
  const v = lyOff();
  $("output", bar).textContent = v ? (v > 0 ? "+" : "−") + (Math.abs(v) / 1000).toFixed(1) + $t("초") : "0";
  bar.classList.toggle("tap", !!MP.lySync);
  $(".mf-lyrics", $("#mfull"))?.classList.toggle("ly-tapping", !!MP.lySync);
  $(".ly-sync-tap", bar).textContent = MP.lySync ? $t("지금 부르는 줄을 눌러 주세요") : $t("지금 부르는 줄 누르기");
}
// the line being sung fills from left to right (a wrapped line row after row), as far as the song is
// between its start and the next line's; one animation frame at a time while it plays
let lyRaf = 0;
function lyFill() {
  if (lyRaf) return;
  const step = () => {
    lyRaf = 0;
    const d = MP.lyrics, k = MP.lyLine;
    const box = $("#mfull .mf-lyrics");
    if (!d?.synced || !box || !MP.open || MP.tab !== "lyrics" || k < 0) return;
    const p = $$(".ly > p", box)[k];
    if (!p) return;
    const ms = audio.currentTime * 1000 + 100 - lyOff();
    const from = d.lines[k][0];
    const to = Math.min(d.lines[k + 1]?.[0] ?? from + 5000, from + 12000);
    p.style.setProperty("--p", Math.max(0, Math.min(1, (ms - from) / Math.max(1, to - from))).toFixed(4));
    if (!audio.paused) lyRaf = requestAnimationFrame(step);
  };
  lyRaf = requestAnimationFrame(step);
}
function followLyrics(t, jump = false) {
  const d = MP.lyrics;
  if (!d?.synced) return;
  const ms = t * 1000 + 100 - lyOff();
  let k = -1;
  for (let j = 0; j < d.lines.length; j++) { if (d.lines[j][0] <= ms) k = j; else break; }
  if (k === MP.lyLine && !jump) { lyFill(); return; }
  MP.lyLine = k;
  const box = $("#mfull .mf-lyrics");
  const ps = $$(".ly > p", box);
  ps.forEach((p, j) => { p.classList.toggle("on", j === k); p.classList.toggle("past", j < k); });
  const p = ps[k];
  lyFill();
  if (p && Date.now() - (MP.handScroll || 0) > 3500) {
    // the line being sung in the middle of the box
    const at = box.scrollTop + p.getBoundingClientRect().top - box.getBoundingClientRect().top;
    box.scrollTo({ top: at - (box.clientHeight - p.offsetHeight) / 2, behavior: jump ? "auto" : "smooth" });
  }
}

// ---------------------------------------------------------------- song rows, cards, menus
const LISTS = new Map();
let listKey = 0;
function reg(songs, mode) { LISTS.set(++listKey, { songs, mode }); if (LISTS.size > 80) LISTS.delete(LISTS.keys().next().value); return listKey; }
function row(s, k, { num = false, album = true, queue = false } = {}) {
  const sub = [s.artist, album && s.album ? s.album : ""].filter(Boolean).join(" · ");
  return `<div class="m-row${num ? " num" : ""}" data-k="${k}" data-id="${esc(s.id)}" tabindex="0">
    ${num ? `<span class="m-num"><i>${k + 1}</i>${eq}</span>` : `<span class="m-art">${imgTag(s)}${eq}<span class="m-hov">${icon("play")}</span></span>`}
    <span class="m-tx"><b>${esc(s.title)}</b>${sub ? `<span>${esc(sub)}</span>` : ""}</span>
    ${s.len ? `<span class="m-len">${fmtTime(s.len)}</span>` : ""}
    <button class="ib m-more" data-mmore aria-label="${$t("작업 메뉴")}">${icon("more")}</button></div>`;
}
/** a list of songs: "list" plays them from the one clicked, "radio" plays the one clicked and songs like it */
function songList(songs, { mode = "list", cls = "", num = false, album = true, limit = 0 } = {}) {
  const k = reg(songs, mode);
  const rows = songs.map((s, i) => row(s, i, { num, album }).replace(/^<div class="m-row/, limit && i >= limit ? '<div hidden class="m-row' : '<div class="m-row')).join("");
  return `<div class="m-list ${cls}" data-ml="${k}">${rows}</div>${limit && songs.length > limit ? `<button class="pill ghost m-morebtn" data-mexpand>${$t("{0}곡 더보기", songs.length - limit)}</button>` : ""}`;
}
const hrefOf = (c) => (c.kind === "artist" ? `/feed/music/artist/${c.id}` : c.kind === "album" ? `/feed/music/album/${c.id}`
  : c.kind === "playlist" ? `/playlist?list=${c.id.replace(/^VL/, "")}`
  : c.kind === "mylist" ? `/feed/music/playlist/${c.id}` : c.kind === "liked" ? "/feed/music/liked"
  : c.kind === "song" || c.kind === "replay" ? "/feed/music" : "");
const CARDS = new Map();
function mcard(c) {
  const href = hrefOf(c);
  if (!href) return "";
  CARDS.set(c.kind + ":" + c.id, c);
  const whole = c.kind === "song" || c.kind === "replay";
  return `<a class="m-card ${esc(c.kind)}" href="${esc(href)}" ${whole ? "data-mcplay" : "data-nav"} data-mc="${esc(c.kind)}:${esc(c.id)}">
    <span class="m-cv">${c.art ? `<img loading="lazy" alt="" src="${esc(img(c.art))}">` : icon(c.kind === "artist" ? "person" : c.kind === "mylist" ? "playlists" : c.kind === "liked" ? "heart" : "album")}
      <button class="m-cplay" data-mcplay aria-label="${$t("재생")}">${icon("play")}</button></span>
    <b>${esc(c.title)}</b>${c.sub ? `<span>${esc(c.sub)}</span>` : ""}</a>`;
}
const cardRow = (cards) => `<div class="m-hrow">${cards.map(mcard).join("")}</div>`;
async function playCard(c) {
  try {
    if (c.kind === "album") { const a = await get("album", { id: c.id }); playList(a.songs, 0, { from: a.title }); }
    else if (c.kind === "artist") {
      const a = await get("artist", { id: c.id });
      if (a.shuffleId) playMix(a.shuffleId, { from: a.name });
      else playList(a.songs, 0, { shuffle: true, from: a.name });
    } else if (c.kind === "playlist") playMix(c.id.replace(/^VL/, ""), { from: c.title });
    else if (c.kind === "liked") playList(store.get("likes"), 0, { from: c.title });
    else if (c.kind === "song") playRadio(c.song);
    else if (c.kind === "replay") playList(c.songs, 0, { shuffle: true, from: c.title });
    else if (c.kind === "mylist") {
      const songs = await myListSongs(c.id);
      if (songs.length) playList(songs, 0, { from: c.title }); else toast($t("불러오지 못했어요"));
    }
  } catch { toast($t("불러오지 못했어요")); }
}
// ---------------------------------------------------------------- your own playlists (the library's)
// played as songs: sound only, like the rest of Music
const asSong = (v) => slim({ id: v.id, title: v.title, artist: v.author || "", artistId: v.authorId || "", len: v.len || 0 });
async function myListSongs(id) {
  const items = id === "WL" ? ((await lib("lib", { ttl: 30000, quiet: true }))?.wl || []) : ((await lib(`pl?id=${encodeURIComponent(id)}`, { quiet: true }))?.items || []);
  return items.filter((v) => v && v.id).map(asSong);
}
// Music playlists: the ones made here, kept by id (in "opened" as kind "mlist", synced, and in this browser);
// the library's other playlists and Watch later are video playlists and stay out of Music
const mlistIds = () => new Set([...store.get("opened"), ...local.get("music.mlists", [])].filter((x) => x.kind === "mlist").map((x) => x.id));
function addMlist(id, title) {
  const x = { id, title, kind: "mlist" };
  local.set("music.mlists", [x, ...local.get("music.mlists", []).filter((y) => y.id !== id)]);
  store.push("opened", x, 40);
}
function dropMlist(id) {
  local.set("music.mlists", local.get("music.mlists", []).filter((y) => y.id !== id));
  store.drop("opened", id);
}
const songVideo = (s) => ({ id: s.id, title: s.title, author: s.artist || "", authorId: /^UC/.test(s.artistId || "") ? s.artistId : "", len: s.len || 0 });
async function musicSave(s) {
  const d = await lib("lib", { quiet: true }).catch(() => null);
  const ids = mlistIds();
  const pls = Object.entries(d?.playlists || {}).filter(([id]) => ids.has(id)).sort((a, b) => (b[1].updated || 0) - (a[1].updated || 0));
  const row = (id, title, on) => `<label class="chk"><input type="checkbox" data-l="${esc(id)}" ${on ? "checked" : ""}> ${esc(title)}</label>`;
  const { box, close } = dialog(`
    <div class="dh"><b>${$t("재생목록에 저장")}</b><button data-close>${icon("close")}</button></div>
    <div class="savelist">${pls.map(([id, p]) => row(id, p.title, (p.ids || []).includes(s.id))).join("")}</div>
    <div class="newpl"><button class="ghost add">${$t("{0} 새 재생목록 만들기", icon("add"))}</button>
      <div class="newform" hidden><input maxlength="150" placeholder="${$t("이름 입력...")}"><button class="pill blue mk">${$t("만들기")}</button></div></div>`, { cls: "narrow" });
  box.querySelectorAll("input[data-l]").forEach((c) => (c.onchange = () => setList(c.dataset.l, songVideo(s), c.checked)));
  const form = $(".newform", box), add = $(".add", box), inp = $(".newform input", box);
  add.onclick = () => { form.hidden = false; add.hidden = true; inp.focus(); };
  if (!pls.length) add.click();
  const mk = async () => {
    const title = inp.value.trim();
    if (!title) return;
    try {
      const r = await lib("pl/new", { method: "POST", body: { title, video: songVideo(s) } });
      addMlist(r.id, title);
      toast($t("{0}에 저장됨", title));
      close();
    } catch (e) { toast(e.message); }
  };
  $(".mk", box).onclick = mk;
  inp.onkeydown = (e) => { if (e.key === "Enter") mk(); };
}
// your music playlists, the most recently changed first; each card shows its first song's picture
async function myLists() {
  const d = (await lib("lib", { ttl: 30000, quiet: true }).catch(() => null)) || { playlists: null };
  // the 16:9 picture without hqdefault's black bands: the square card shows its middle, where a song's cover sits
  const pic = (id) => (id ? `https://i.ytimg.com/vi/${id}/mqdefault.jpg` : "");
  const n = songCount;
  const likes = store.get("likes");
  const likedArt = likes.length ? (await coverOf(likes[0])) || pic(likes[0].id) : "";
  const liked = likes.length ? [{ kind: "liked", id: "LM", title: $t("좋아요 표시한 곡"), sub: n(likes.length), art: likedArt }] : [];
  const ids = mlistIds();
  if (d.playlists) for (const id of ids) if (!d.playlists[id]) dropMlist(id);     // deleted on the Playlists page
  return [...liked, ...Object.entries(d.playlists || {}).filter(([id, p]) => ids.has(id) && p.count)
    .sort((a, b) => (b[1].updated || 0) - (a[1].updated || 0))
    .map(([id, p]) => ({ kind: "mylist", id, title: p.title || $t("재생목록"), sub: n(p.count), art: pic(p.first) }))];
}
// take a song out of a music playlist, and its row off the page (the numbers and the count follow)
async function dropFromList(id, s, anchor) {
  try {
    await setList(id, songVideo(s), false);
    dropCache("/yt/lib");
    dropCache("/yt/pl");
    const row = anchor.closest(".m-row"), list = row?.closest(".m-list");
    if (row) row.parentNode.removeChild(row);
    if (list) $$(".m-row", list).forEach((r, i) => { const n = $(".m-num", r); if (n) n.textContent = i + 1; });
    const info = $(".m-head .m-info");
    if (info && list) info.textContent = songCount($$(".m-row", list).length);
    toast($t("재생목록에서 삭제"));
  } catch (e) { toast(e?.message || $t("불러오지 못했어요")); }
}
function songMenu(anchor, s, { playing = false } = {}) {
  // on a music playlist's page the song can be taken out of it
  const inList = playing ? "" : (location.pathname.match(/^\/feed\/music\/playlist\/(HP[0-9a-f]{16})$/) || [])[1] || "";
  const items = [
    inList ? mi("drop", "trash", $t("재생목록에서 삭제")) : "",
    playing ? "" : mi("next", "next", $t("다음에 재생")),
    playing ? "" : mi("queue", "save", $t("대기열에 추가")),
    mi("radio", "radio", $t("비슷한 곡 라디오")),
    mi("like", "heart", liked(s.id) ? $t("좋아요 취소") : $t("좋아요")),
    mi("save", "save", $t("재생목록에 저장")),
    s.albumId ? mi("album", "album", $t("앨범으로 이동")) : "",
    s.artistId && /^UC/.test(s.artistId) ? mi("artist", "person", $t("아티스트로 이동")) : "",
    mi("video", "movie", $t("동영상으로 보기")),
    mi("share", "share", $t("공유")),
    playing ? mi("sound", "eq", $t("소리 · 이퀄라이저")) : "",
    playing ? mi("stop", "close", $t("음악 닫기")) : "",
  ].join("");
  popup(anchor, items, (a) => {
    if (a === "next") playNext(s);
    else if (a === "queue") addQueue(s);
    else if (a === "radio") playRadio(s);
    else if (a === "like") toggleLike(s);
    // a music playlist of yours, or a new one
    else if (a === "save") musicSave(s);
    else if (a === "drop") dropFromList(inList, s, anchor);
    else if (a === "album") closeFull(() => navigate(`/feed/music/album/${s.albumId}`));
    else if (a === "artist") closeFull(() => navigate(`/feed/music/artist/${s.artistId}`));
    else if (a === "video") { audio.pause(); closeFull(() => navigate(`/watch?v=${s.id}`)); }
    else if (a === "stop") stop();
    else if (a === "sound") openSound();
    else if (a === "share") {
      const u = `https://www.youtube.com/watch?v=${s.id}`;
      if (navigator.share) navigator.share({ title: s.title, url: u }).catch(() => { });
      else navigator.clipboard?.writeText(u).then(() => toast($t("링크를 복사했어요")), () => { });
    }
  });
}

// clicks anywhere in the music pages (capture: before the router turns a card into a page change)
document.addEventListener("click", (e) => {
  const t = e.target;
  const more = t.closest("[data-mmore]");
  if (more) {
    e.preventDefault(); e.stopPropagation();
    const r = more.closest(".m-row");
    const inQueue = r.closest(".mf-queue");
    const s = inQueue ? MP.queue[+r.dataset.k] : LISTS.get(+r.closest("[data-ml]")?.dataset.ml)?.songs[+r.dataset.k];
    if (s) songMenu(more, s, { playing: inQueue && +r.dataset.k === MP.i });
    return;
  }
  const cp = t.closest("[data-mcplay]");
  if (cp) {
    e.preventDefault(); e.stopPropagation();
    const c = CARDS.get(cp.closest("[data-mc]").dataset.mc);
    if (c) playCard(c);
    return;
  }
  const ex = t.closest("[data-mexpand]");
  if (ex) {
    const list = ex.previousElementSibling;
    const open = ex.classList.toggle("open");
    $$(".m-row", list).forEach((r, i) => { if (i >= 5) r.hidden = !open; });
    ex.textContent = open ? $t("간략히 보기") : $t("{0}곡 더보기", $$(".m-row", list).length - 5);
    return;
  }
  const r = t.closest("[data-ml] .m-row");
  if (r && !t.closest("a")) {
    const L = LISTS.get(+r.closest("[data-ml]").dataset.ml);
    if (!L) return;
    const k = +r.dataset.k, s = L.songs[k];
    if (cur()?.id === s.id) { toggle(); return; }
    if (L.mode === "radio") playRadio(s); else playList(L.songs, k, { from: L.from || "" });
  }
}, true);
document.addEventListener("keydown", (e) => {
  if ((e.key === "Enter" || e.key === " ") && e.target.matches?.(".m-row")) { e.preventDefault(); e.target.click(); }
});

// ---------------------------------------------------------------- pages
const searchBox = (q = "") => `<form class="m-search" role="search">${icon("search")}
  <input name="q" type="search" enterkeyhint="search" autocomplete="off" placeholder="${$t("노래, 앨범, 아티스트 검색")}" value="${esc(q)}" aria-label="${$t("음악 검색")}">
  ${q ? `<a class="ib m-sclear" href="/feed/music" data-nav aria-label="${$t("지우기")}">${icon("close")}</a>` : ""}</form>`;
function bindSearch(page) {
  const f = $(".m-search", page);
  f.addEventListener("submit", (e) => {
    e.preventDefault();
    const q = f.q.value.trim();
    if (q) navigate(`/feed/music/search?q=${encodeURIComponent(q)}`);
  });
}
const sec = (title, body, extra = "") => `<section class="m-sec"><div class="m-h"><h2>${title}</h2>${extra}</div>${body}</section>`;
const loading = (n = 6) => `<div class="m-skel">${'<div class="m-skrow"><i></i><span><b></b><b></b></span></div>'.repeat(n)}</div>`;
const playAll = (key, label = $t("모두 재생")) => `<button class="pill m-pall" data-mplayall="${key}">${icon("play")}${label}</button>`;
function bindPlayAll(page, lists) {
  page.addEventListener("click", (e) => {
    const b = e.target.closest("[data-mplayall]");
    if (!b) return;
    const [k, how] = b.dataset.mplayall.split(":");
    const L = lists[k];
    if (L) playList(L.songs, 0, { shuffle: how === "shuffle", from: L.from });
  });
}
// the page re-marks the playing song when it is drawn
const marked = (page) => { paint(); return page; };

// ---------------------------------------------------------------- your artists' new videos
// The artists of your recent and liked songs, most played first: recent plays count more than likes,
// and only the first-named artist of a song counts ("A, B feat. C" is A's song; "Bruno x Spacc" is one name).
const ARTIST_SPLIT = /\s*(?:,|&|\s(?:feat\.?|ft\.?)\s)\s*/i;
function topArtists(max = 8) {
  const score = new Map();
  const add = (s, w) => {
    const a = (s.artist || "").split(ARTIST_SPLIT)[0].trim();
    if (a) score.set(a, (score.get(a) || 0) + w);
  };
  store.get("recent").forEach((s, i) => add(s, i < 30 ? 3 : 1));
  store.get("likes").forEach((s) => add(s, 2));
  return [...score].sort((a, b) => b[1] - a[1]).slice(0, max).map(([a]) => a);
}
// "Co Lee" is the channel "Co Lee", "CO LEE", "Co Lee - Topic", "Co Lee Official" or "CoLeeVEVO", and one of the
// channels of a joint upload ("ibbigang and Co Lee"), but not "Co Leeroy"
const simple = (t) => (t || "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
  .replace(/\s*-\s*topic$/, "").replace(/[^\p{L}\p{N}]+/gu, "");
const bare = (t) => simple(t).replace(/^(official)|(official|vevo|music|hivatalos|tv)$/g, "");
const byArtist = (v, a) => {
  const y = simple(a);
  return !!y && (v.author || "").split(/\s+and\s+|,\s*/).some((c) => simple(c) === y || bare(c) === y);
};
async function tasteShelf(box, alive) {
  const artists = topArtists();
  if (!artists.length) { box.remove(); return false; }
  box.innerHTML = `<div class="m-h m-yth"><h2>${$t("좋아하는 아티스트의 새 뮤직비디오")}</h2></div>${loading(3)}`;
  // each artist's newest uploads of the past year, songs only (no Shorts, no hour-long streams), at most 3 each
  const found = await Promise.all(artists.map((a) =>
    api(`/api/v1/search?${new URLSearchParams({ q: a, type: "video", sort: "upload_date", date: "year", region: REGION })}`, { ttl: 3600000, quiet: true })
      .then((r) => norm(Array.isArray(r) ? r : []).filter((v) => !v.short && !v.live && v.len >= 60 && v.len <= 900 && byArtist(v, a)).slice(0, 3))
      .catch(() => [])));
  if (!alive() || !box.isConnected) return false;
  const seen = new Set();
  const vids = found.flat().filter((v) => !seen.has(v.id) && seen.add(v.id)).sort((a, b) => (b.published || 0) - (a.published || 0));
  if (!vids.length) { box.remove(); return false; }
  // one sliding row: "Play all" plays them as songs, the arrows page through the row
  box.innerHTML = `<div class="m-h m-yth"><h2>${$t("좋아하는 아티스트의 새 뮤직비디오")}</h2>`
    + `<div class="m-hb"><button class="pill m-pall" data-tasteplay>${icon("play")}${$t("모두 재생")}</button>`
    + `<button class="ib m-slide" data-slide="-1" aria-label="${$t("이전")}">${icon("left")}</button>`
    + `<button class="ib m-slide" data-slide="1" aria-label="${$t("다음")}">${icon("right")}</button></div></div>`
    + `<small class="m-based m-tasteby">${esc(artists.slice(0, 4).join(", "))}</small>`
    + `<div class="m-vrow">${vids.map((v) => card(v, "grid")).join("")}</div>`;
  const row = $(".m-vrow", box);
  const arrows = () => {
    const [prev, next] = $$(".m-slide", box);
    prev.disabled = row.scrollLeft < 8;
    next.disabled = row.scrollLeft + row.clientWidth > row.scrollWidth - 8;
  };
  row.addEventListener("scroll", arrows, { passive: true });
  $$(".m-slide", box).forEach((b) => b.addEventListener("click", () =>
    row.scrollBy({ left: +b.dataset.slide * row.clientWidth * 0.9, behavior: "smooth" })));
  $("[data-tasteplay]", box).addEventListener("click", () => playList(vids.map(asSong), 0, { from: $t("좋아하는 아티스트의 새 뮤직비디오") }));
  requestAnimationFrame(arrows);
  fillProgress(box);
  return true;
}

// Quick picks: the "similar songs" of several of your songs, mixed: three liked songs (a different few each
// time), the two last played, and the top song of each of your three last searches. Taken in turns from each,
// at most 3 per artist, without songs you just played, 20 in all.
const pick = (list, n) => [...list].sort(() => Math.random() - 0.5).slice(0, n);
async function quickPicks(recent, likes, searches) {
  const fromSearch = await Promise.all(searches.slice(0, 3).map((q) =>
    get("search", { q: q.id }).then((d) => (d.songs || [])[0]).catch(() => null)));
  const seen = new Set();
  const seeds = [...pick(likes, 3), ...recent.slice(0, 2), ...fromSearch.filter(Boolean)].filter((s) => s && !seen.has(s.id) && seen.add(s.id));
  const mixes = await Promise.all(seeds.map((s) =>
    get("mix", { list: "RDAMVM" + s.id, v: s.id }).then((d) => (d.songs || []).filter((x) => x.id !== s.id)).catch(() => [])));
  const skip = new Set(recent.slice(0, 10).map((s) => s.id)), perArtist = new Map(), out = [];
  for (let i = 0; out.length < 20 && mixes.some((m) => i < m.length); i++) {
    for (const m of mixes) {
      const s = m[i];
      if (!s || skip.has(s.id) || out.length >= 20) continue;
      const a = simple((s.artist || "").split(ARTIST_SPLIT)[0]);
      if ((perArtist.get(a) || 0) >= 3) continue;
      perArtist.set(a, (perArtist.get(a) || 0) + 1);
      skip.add(s.id);
      out.push(s);
    }
  }
  return out;
}

// Listen again: cards of what you come back to, songs, artists, albums and a replay mix, mixed in one row.
// Songs: played lately (a song played again moves to the front) and liked ones; artists: the ones you play and like
// most (with their picture from YouTube Music when the song names them); albums: the ones you opened lately.
// a song's cover for a card: its own, else the album track YouTube Music has for a music video, else the top
// Music search result for its title by the same artist; "" when none (the card then shows the video's picture)
const coverAsked = new Map();
function coverOf(s) {
  if (s.art) return Promise.resolve(s.art);
  if (!coverAsked.has(s.id)) {
    // "Marics Peti - CIA feat. KKevin, DZSINDZSER (Official Music Video)" by "Marics Peti and KKevin": "CIA", "Marics Peti"
    const first = (a) => (a || "").split(/\s*(?:,|&|\s(?:feat\.?|ft\.?|and|x)\s)\s*/i)[0].trim();
    const name = (s.title || "").replace(/\s*[([].*?[)\]]/g, "").replace(/^.*?\s[-–]\s/, "").replace(/\s+(?:feat|ft)\.?\s.*$/i, "").trim();
    const who = first(s.artist);
    coverAsked.set(s.id, within(songOf(s), 4000).then((r) => r?.art || (name && who
      ? within(get("search", { q: `${name} ${who}` }, 21600000), 4000)
        .then((d) => (d?.songs || []).find((x) => x.art && simple(first(x.artist)) === simple(who))?.art || "")
      : "")).catch(() => ""));
  }
  return coverAsked.get(s.id);
}
async function listenAgain(recent, likes, opened) {
  const songArt = (s) => s.art || `https://i.ytimg.com/vi/${s.id}/mqdefault.jpg`;
  const seen = new Set();
  const chosen = [...recent.slice(0, 8), ...pick(likes, 6)].filter((s) => s && !seen.has(s.id) && seen.add(s.id)).slice(0, 8);
  // a music video's card shows its song's cover (the album track YouTube Music has for it), not a video frame
  const covers = await Promise.all(chosen.map(coverOf));
  const songs = chosen.map((s, i) => ({ kind: "song", id: s.id, title: s.title, sub: s.artist, art: covers[i] || songArt(s), song: s }));
  // artists with an id (songs played in Music carry one), the most played and liked first
  const score = new Map();
  [...recent.map((s, i) => [s, i < 30 ? 3 : 1]), ...likes.map((s) => [s, 2])].forEach(([s, w]) => {
    if (!/^UC[\w-]{22}$/.test(s.artistId || "")) return;
    const k = s.artistId;
    score.set(k, { id: k, name: (s.artist || "").split(ARTIST_SPLIT)[0], n: (score.get(k)?.n || 0) + w });
  });
  const top = [...score.values()].sort((a, b) => b.n - a.n).slice(0, 3);
  const artists = (await Promise.all(top.map((a) => get("artist", { id: a.id }, 21600000)
    .then((d) => ({ kind: "artist", id: a.id, title: d.name || a.name, sub: $t("아티스트"), art: d.art || "" }))
    .catch(() => null)))).filter(Boolean);
  const albums = opened.filter((x) => x.kind === "album").slice(0, 3);
  // the replay mix: the songs you played lately and liked, shuffled
  const pool = [...recent.slice(0, 50), ...likes].filter((s, i, l) => l.findIndex((x) => x.id === s.id) === i);
  const replay = pool.length >= 5 ? [{ kind: "replay", id: "replay", title: $t("다시 듣기 믹스"), sub: $t("{0}곡", pool.length),
    art: songArt(pool[0]), songs: pool }] : [];
  // in turns: two songs, an artist, an album, ... with the replay mix fifth
  const out = [], q = [songs, artists, albums];
  for (let i = 0; out.length < 14 && (songs.length || artists.length || albums.length); i++) {
    if (out.length === 4) out.push(...replay);
    const from = i % 4 === 2 ? artists : i % 4 === 3 ? albums : songs;
    const c = (from.length ? from : q.find((l) => l.length))?.shift();
    if (c) out.push(c);
  }
  if (out.length < 5) out.push(...replay);
  return out;
}

// ---------------------------------------------------------------- import a YouTube Music playlist by its link
// No Google account here, so the playlist has to be Public or Unlisted (YouTube Music: ⋮ → Edit playlist →
// Privacy). Its songs come through this server like any playlist page and become a music playlist of yours: one
// import of a TubeHaus backup holding just that playlist, with the id made here so it can be kept as a music one.
const listIdOf = (t) => {
  const v = String(t || "").trim();
  const m = v.match(/[?&]list=([\w-]+)/) || v.match(/^(?:VL)?((?:PL|OLAK5uy_|LL|FL)[\w-]{10,})$/);
  return m ? m[1].replace(/^VL/, "") : "";
};
async function playlistSongs(id) {
  const p = await api(`/api/v1/playlists/${encodeURIComponent(id)}`, { ttl: 60000 });
  let videos = p.videos || [];
  for (let pg = 2; videos.length < (p.videoCount || 0) && pg <= 20; pg++) {
    const more = await api(`/api/v1/playlists/${encodeURIComponent(id)}?page=${pg}`, { ttl: 60000 }).catch(() => null);
    const have = new Set(videos.map((v) => v.videoId));
    const add = (more?.videos || []).filter((v) => !have.has(v.videoId));
    if (!add.length) break;
    videos = videos.concat(add);
  }
  return { title: p.title || "", videos: norm(videos).filter((v) => v.id && !v.live) };
}
function importDialog(done) {
  const { box, close } = dialog(`
    <div class="dh"><b>${$t("재생목록 가져오기")}</b><button data-close>${icon("close")}</button></div>
    <p class="m-based">${$t("YouTube Music에서 재생목록을 ‘공개’ 또는 ‘일부 공개’로 바꾼 뒤 공유 링크를 붙여 넣으세요")}</p>
    <div class="newform"><input maxlength="300" placeholder="https://music.youtube.com/playlist?list=…"><button class="pill blue mk">${$t("가져오기")}</button></div>
    <p class="m-based m-imsg"></p>`, { cls: "narrow" });
  const inp = $("input", box), btn = $(".mk", box), msg = $(".m-imsg", box);
  inp.focus();
  const go = async () => {
    const id = listIdOf(inp.value);
    if (!id) { msg.textContent = $t("재생목록 링크가 아니에요"); return; }
    btn.disabled = true;
    msg.textContent = $t("불러오는 중...");
    try {
      const pl = await playlistSongs(id);
      if (!pl.videos.length) throw new Error($t("이 재생목록을 읽을 수 없어요. 공개 또는 일부 공개인지 확인해 주세요"));
      const title = pl.title || $t("가져온 재생목록");
      const pid = "HP" + [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
      const items = pl.videos.map((v) => ({ id: v.id, title: v.title, author: v.author, authorId: v.authorId, len: v.len }));
      const backup = { format: "tubehaus-backup", version: 1, playlists: { [pid]: { title, items } } };
      const r = await lib("import", { method: "POST", body: { name: "playlist.json", text: JSON.stringify(backup) } });
      // already there (same name and songs): keep the one there is
      const d = await lib("lib", { quiet: true }).catch(() => null);
      const same = Object.entries(d?.playlists || {}).find(([k, p]) => k === pid || (p.title === title && p.count === items.length));
      if (same) addMlist(same[0], title);
      dropCache("/yt/lib");                    // the Music page reads the library again
      toast($t("‘{0}’ 가져옴 · {1}곡", title, items.length));
      close();
      done?.();
    } catch (e) {
      msg.textContent = e?.message || $t("불러오지 못했어요");
      btn.disabled = false;
    }
  };
  btn.onclick = go;
  inp.onkeydown = (e) => { if (e.key === "Enter") go(); };
}

export async function musicHome(page, m, alive) {
  document.title = $t("음악") + " - " + siteName();
  // the other devices' songs: drawn again once they arrive
  pullMusic().then((changed) => { if (changed && (!alive || alive()) && page.isConnected) musicHome(page, m, alive); });
  const recent = store.get("recent"), likes = store.get("likes"), opened = store.get("opened"), searches = store.get("searches");
  const hour = new Date().getHours();
  const hello = hour < 5 ? $t("늦은 밤의 음악") : hour < 12 ? $t("좋은 아침이에요") : hour < 18 ? $t("오후의 음악") : $t("오늘 저녁의 음악");
  const lists = {};
  page.innerHTML = `<div class="mpage">
    <div class="m-hello"><div><small>${$t("음악")}</small><h1>${hello}</h1></div>${searchBox()}</div>
    ${searches.length ? `<div class="m-chips">${searches.slice(0, 10).map((q) => `<a class="chip" href="/feed/music/search?q=${encodeURIComponent(q.id)}" data-nav>${icon("history", "sm")}${esc(q.id)}</a>`).join("")}</div>` : ""}
    <div class="m-quickbox"></div>
    <div class="m-rest"></div>
    <div class="m-yt m-taste"></div>
    <div class="m-yt"><div class="m-ytbox"></div></div></div>`;
  bindSearch(page);
  bindPlayAll(page, lists);
  const rest = $(".m-rest", page);
  let html = "";
  if (recent.length || likes.length) html += `<div class="m-again"></div>`;

  html += `<div class="m-mylists"></div>`;
  const seenCards = opened.filter((x) => x.kind !== "mlist");
  if (seenCards.length) html += sec($t("최근에 본 앨범·아티스트"), cardRow(seenCards));
  if (!recent.length && !likes.length) {
    html += `<div class="m-welcome">${icon("music", "fill")}<h2>${$t("듣고 싶은 노래를 찾아보세요")}</h2>
      <p>${$t("앨범과 아티스트는 YouTube Music에서, 노래는 소리만 재생해요. 가사도 함께 보여 드려요.")}</p></div>`;
  }
  rest.innerHTML = html;
  marked(page);
  // Listen again: songs, artists, albums and a replay mix in one row
  listenAgain(recent, likes, opened).then((cards) => {
    const box = $(".m-again", page);
    if (!box || !alive() || !cards.length) return box?.remove();
    if (recent.length) lists.recent = { songs: recent, from: $t("다시 듣기") };
    box.outerHTML = sec($t("다시 듣기"), cardRow(cards), recent.length ? playAll("recent") : "");
  }).catch(() => $(".m-again", page)?.remove());
  // your own playlists and Watch later, as cards that play them as songs
  myLists().then((cards) => {
    const box = $(".m-mylists", page);
    if (!box || !alive()) return;
    box.outerHTML = sec($t("내 재생목록"), cards.length ? cardRow(cards) : `<p class="m-based">${$t("YouTube Music 재생목록 링크를 붙여 넣어 가져올 수 있어요")}</p>`,
      `<button class="pill m-pall" data-mimport>${icon("add")}${$t("가져오기")}</button>`);
    $("[data-mimport]", page)?.addEventListener("click", () => importDialog(() => alive() && musicHome(page, m, alive)));
  });
  // new music videos from the artists you listen to most, fetched alongside the rest
  const tasteP = tasteShelf($(".m-taste", page), alive).catch(() => false);
  // quick picks: songs like the ones you like, play and search for, not only the last one
  if (recent.length || likes.length || searches.length) {
    const qb = $(".m-quickbox", page);
    qb.innerHTML = sec($t("빠른 선곡"), loading(4), "");
    try {
      const songs = await quickPicks(recent, likes, searches);
      if (!alive()) return;
      if (songs.length) {
        lists.quick = { songs, from: $t("빠른 선곡") };
        qb.innerHTML = sec(`${$t("빠른 선곡")}<small class="m-based">${esc($t("좋아요, 검색, 들은 곡 기반"))}</small>`, songList(songs, { cls: "m-quick", mode: "radio" }), playAll("quick"));
        marked(page);
      } else qb.innerHTML = "";
    } catch { qb.innerHTML = ""; }
  }
  // never YouTube's generic music shelves (everyone's new videos, charts): only your artists' new videos, and
  // until there are any, a line saying where they come from
  if (!alive()) return;
  const yt = $(".m-ytbox", page)?.closest(".m-yt");
  if (await tasteP) { yt?.remove(); return; }
  if (yt && alive()) yt.innerHTML = `<p class="m-based">${$t("노래를 재생하거나 좋아요를 누르면 그 아티스트들의 새 뮤직비디오가 여기에 나와요")}</p>`;
}

export async function musicSearch(page, m, alive) {
  const q = (new URLSearchParams(location.search).get("q") || "").trim();
  if (!q) return navigate("/feed/music", { replace: true });
  document.title = q + " - " + $t("음악");
  store.push("searches", { id: q }, 15);
  page.innerHTML = `<div class="mpage"><div class="m-hello m-hello-s">${searchBox(q)}</div><div class="m-res">${loading(8)}</div></div>`;
  bindSearch(page);
  let d;
  try { d = await get("search", { q }); } catch (e) {
    if (!alive()) return;
    $(".m-res", page).innerHTML = `<div class="empty">${icon("info")}<p>${esc(e.message || $t("불러오지 못했어요"))}</p><button class="pill" onclick="location.reload()">${$t("다시 시도")}</button></div>`;
    return;
  }
  if (!alive()) return;
  const lists = { songs: { songs: d.songs, from: q } };
  bindPlayAll(page, lists);
  if (!d.songs.length && !d.albums.length && !d.artists.length) {
    $(".m-res", page).innerHTML = `<div class="empty">${icon("search")}<p>${$t("검색 결과가 없어요")}</p></div>`;
    return;
  }
  $(".m-res", page).innerHTML = `
    <div class="m-topgrid">
      ${d.songs.length ? sec($t("노래"), songList(d.songs, { mode: "radio", limit: 5 }), playAll("songs")) : ""}
    </div>
    ${d.albums.length ? sec($t("앨범"), cardRow(d.albums)) : ""}
    ${d.artists.length ? sec($t("아티스트"), cardRow(d.artists)) : ""}`;
  marked(page);
}

function head(kind, d, art, round = false) {
  return `<section class="m-head ${kind}" style="--cover:url('${esc(art)}')">
    <div class="m-hcv${round ? " round" : ""}">${art ? `<img alt="" src="${esc(art)}">` : icon(round ? "person" : "album")}</div>
    <div class="m-htx">${d.kind ? `<span class="m-kind">${esc(d.kind)}</span>` : ""}<h1>${esc(d.title)}</h1>
      ${d.by || ""}${d.info ? `<span class="m-info">${esc(d.info)}</span>` : ""}
      <div class="m-btns">${d.btns}</div></div></section>`;
}

export async function musicAlbum(page, m, alive) {
  page.innerHTML = `<div class="mpage"><div class="m-head skel"><div class="m-hcv"></div><div class="m-htx"><b></b><b></b></div></div>${loading(8)}</div>`;
  let a;
  try { a = await get("album", { id: m[1] }); } catch (e) {
    if (alive()) page.innerHTML = `<div class="empty">${icon("info")}<p>${esc(e.message || $t("불러오지 못했어요"))}</p></div>`;
    return;
  }
  if (!alive()) return;
  if (!a || (!a.title && !(a.songs || []).length)) { page.innerHTML = `<div class="empty">${icon("info")}<p>${$t("불러오지 못했어요")}</p></div>`; return; }
  document.title = a.title + " - " + $t("음악");
  store.push("opened", { id: m[1], title: a.title, sub: [a.sub.split(" • ")[0], a.artist].filter(Boolean).join(" • "), art: a.art, kind: "album" }, 20);
  const lists = { album: { songs: a.songs, from: a.title } };
  page.innerHTML = `<div class="mpage">${head("album", {
    kind: a.sub, title: a.title, info: a.info,
    by: a.artist ? (a.artistId ? `<a class="m-by" href="/feed/music/artist/${esc(a.artistId)}" data-nav>${esc(a.artist)}</a>` : `<span class="m-by">${esc(a.artist)}</span>`) : "",
    btns: `<button class="pill white" data-mplayall="album">${icon("play")}${$t("재생")}</button>
      <button class="pill" data-mplayall="album:shuffle">${icon("shuffle")}${$t("셔플")}</button>
      ${a.songs[0] ? `<button class="pill" data-mradio>${icon("radio")}${$t("라디오")}</button>` : ""}`,
  }, a.art ? img(a.art) : "")}
    ${songList(a.songs, { num: true, album: false, cls: "m-tracks" })}</div>`;
  bindPlayAll(page, lists);
  page.querySelector("[data-mradio]")?.addEventListener("click", () => playRadio(a.songs[0], $t("{0} 라디오", a.title)));
  marked(page);
}

const songCount = (k) => (k === 1 ? $t("1곡") : $t("{0}곡", k));
// a playlist page for Liked songs and your music playlists, like an album's
function listPage(page, { title, songs, id }) {
  document.title = title + " - " + $t("음악");
  const first = songs[0];
  const art = first ? (first.art ? img(first.art) : thumb(first.id, "maxresdefault")) : "";
  const lists = { pl: { songs, from: title } };
  page.innerHTML = `<div class="mpage">${head("album", {
    kind: $t("재생목록"), title, info: songCount(songs.length),
    btns: songs.length ? `<button class="pill white" data-mplayall="pl">${icon("play")}${$t("재생")}</button>
      <button class="pill" data-mplayall="pl:shuffle">${icon("shuffle")}${$t("셔플")}</button>
      <button class="pill" data-maddto>${icon("save")}${$t("다른 재생목록에 추가")}</button>` : "",
  }, art)}
    ${songs.length ? songList(songs, { cls: "m-tracks" }) : `<div class="empty">${icon("playlists")}<p>${$t("검색 결과가 없어요")}</p></div>`}</div>`;
  bindPlayAll(page, lists);
  $("[data-maddto]", page)?.addEventListener("click", () => addAllDialog(songs, id, title));
  marked(page);
  upgradeCovers(page, songs);
}
// all of a playlist's songs into another music playlist (or a new one); songs already there are skipped
async function addAllDialog(songs, fromId, fromTitle) {
  const d = await lib("lib", { quiet: true }).catch(() => null);
  const ids = mlistIds();
  const pls = Object.entries(d?.playlists || {}).filter(([pid]) => ids.has(pid) && pid !== fromId)
    .sort((a, b) => (b[1].updated || 0) - (a[1].updated || 0));
  const { box, close } = dialog(`
    <div class="dh"><b>${$t("다른 재생목록에 추가")}</b><button data-close>${icon("close")}</button></div>
    <p class="m-based">${esc($t("‘{0}’의 {1}곡, 이미 있는 곡은 건너뛰어요", fromTitle, songs.length))}</p>
    <div class="savelist">${pls.map(([pid, p]) => `<button class="mi m-addto" data-to="${esc(pid)}">${icon("playlists")}<span>${esc(p.title)} · ${songCount(p.count)}</span></button>`).join("")}</div>
    <div class="newpl"><button class="ghost add">${$t("{0} 새 재생목록 만들기", icon("add"))}</button>
      <div class="newform" hidden><input maxlength="150" placeholder="${$t("이름 입력...")}"><button class="pill blue mk">${$t("만들기")}</button></div></div>
    <p class="m-based m-imsg"></p>`, { cls: "narrow" });
  const msg = $(".m-imsg", box);
  let busy = false;
  const run = async (toId, toTitle, have) => {
    if (busy) return;
    busy = true;
    const seen = new Set(have);
    const add = songs.filter((s) => s && s.id && !seen.has(s.id) && seen.add(s.id));
    let done = 0;
    try {
      // one at a time, so they keep this playlist's order at the end of the other
      for (const s of add) {
        await setList(toId, songVideo(s), true, true);
        msg.textContent = $t("추가하는 중... {0}/{1}", ++done, add.length);
      }
      dropCache("/yt/lib");
      dropCache("/yt/pl");
      toast($t("‘{0}’에 {1}곡 추가 · {2}곡은 이미 있어요", toTitle, add.length, songs.length - add.length));
      close();
    } catch (e) {
      msg.textContent = (e?.message || $t("불러오지 못했어요")) + ` (${done}/${add.length})`;
      busy = false;
    }
  };
  $$(".m-addto", box).forEach((b) => (b.onclick = () => {
    const p = d.playlists[b.dataset.to];
    run(b.dataset.to, p.title, p.ids || []);
  }));
  const form = $(".newform", box), addBtn = $(".add", box), inp = $(".newform input", box);
  addBtn.onclick = () => { form.hidden = false; addBtn.hidden = true; inp.focus(); };
  if (!pls.length) addBtn.click();
  const mk = async () => {
    const title = inp.value.trim();
    if (!title || busy) return;
    try {
      const first = songs.find((s) => s && s.id);
      const r = await lib("pl/new", { method: "POST", body: { title, video: songVideo(first) } });
      addMlist(r.id, title);
      await run(r.id, title, [first.id]);
    } catch (e) { msg.textContent = e?.message || $t("불러오지 못했어요"); }
  };
  $(".mk", box).onclick = mk;
  inp.onkeydown = (e) => { if (e.key === "Enter") mk(); };
}
// a music video in a playlist shows its song's cover instead of a frame of the video, looked up a few at a time
async function upgradeCovers(page, songs) {
  const todo = songs.map((s, k) => [s, k]).filter(([s]) => !s.art && VIDEOISH.test(s.title || ""));
  const one = async () => {
    for (let x; (x = todo.shift());) {
      const [s, k] = x;
      const art = await coverOf(s);
      if (!page.isConnected) return;
      const im = art && $(`.m-tracks .m-row[data-k="${k}"][data-id="${s.id}"] .m-art img`, page);
      if (im) { im.onload = im.onerror = null; im.src = img(art); }
    }
  };
  await Promise.all([one(), one(), one(), one()]);
}
export async function musicLiked(page, m, alive) {
  listPage(page, { title: $t("좋아요 표시한 곡"), songs: store.get("likes") });
  pullMusic().then((changed) => { if (changed && alive() && page.isConnected) listPage(page, { title: $t("좋아요 표시한 곡"), songs: store.get("likes") }); });
}
export async function musicPlaylist(page, m, alive) {
  page.innerHTML = `<div class="mpage">${loading(8)}</div>`;
  let d;
  try { d = await lib(`pl?id=${encodeURIComponent(m[1])}`, { quiet: true }); } catch { d = null; }
  if (!alive()) return;
  if (!d || d.error) { page.innerHTML = `<div class="empty">${icon("info")}<p>${$t("불러오지 못했어요")}</p></div>`; return; }
  listPage(page, { title: d.title || $t("재생목록"), songs: (d.items || []).filter((v) => v && v.id).map(asSong), id: m[1] });
}

export async function musicArtist(page, m, alive) {
  page.innerHTML = `<div class="mpage"><div class="m-head artist skel"><div class="m-hcv round"></div><div class="m-htx"><b></b><b></b></div></div>${loading(5)}</div>`;
  let a;
  try { a = await get("artist", { id: m[1] }); } catch (e) {
    if (alive()) page.innerHTML = `<div class="empty">${icon("info")}<p>${esc(e.message || $t("불러오지 못했어요"))}</p></div>`;
    return;
  }
  if (!alive()) return;
  if (!a || (!a.name && !(a.songs || []).length)) { page.innerHTML = `<div class="empty">${icon("info")}<p>${$t("불러오지 못했어요")}</p></div>`; return; }
  document.title = a.name + " - " + $t("음악");
  store.push("opened", { id: m[1], title: a.name, sub: $t("아티스트"), art: a.art, kind: "artist" }, 20);
  const lists = { top: { songs: a.songs, from: a.name } };
  const art = a.art ? img(a.art) : "";
  page.innerHTML = `<div class="mpage">${head("artist", {
    kind: $t("아티스트"), title: a.name, info: a.audience,
    btns: `${a.shuffleId || a.songs.length ? `<button class="pill white" data-ma="shuffle">${icon("shuffle")}${$t("셔플")}</button>` : ""}
      ${a.radioId ? `<button class="pill" data-ma="radio">${icon("radio")}${$t("라디오")}</button>` : ""}
      <a class="pill" href="/channel/${esc(m[1])}" data-nav>${icon("movie")}${$t("채널")}</a>`,
  }, art, true)}
    ${a.songs.length ? sec($t("인기 곡"), songList(a.songs, { limit: 5 }), playAll("top")) : ""}
    ${a.shelves.map((s) => sec(esc(s.title), cardRow(s.items))).join("")}
    ${a.about ? sec($t("소개"), `<div class="m-about"><p>${esc(a.about)}</p><button class="pill ghost" onclick="this.parentNode.classList.toggle('open')">${$t("더보기")}</button></div>`) : ""}</div>`;
  bindPlayAll(page, lists);
  page.addEventListener("click", (e) => {
    const b = e.target.closest("[data-ma]");
    if (!b) return;
    if (b.dataset.ma === "shuffle") { if (a.shuffleId) playMix(a.shuffleId, { from: a.name }); else playList(a.songs, 0, { shuffle: true, from: a.name }); }
    else if (b.dataset.ma === "radio") playMix(a.radioId, { from: $t("{0} 라디오", a.name) });
  });
  marked(page);
}
