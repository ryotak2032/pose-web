/* =====================================================================
 * video_export.js — 等速動画・イベント動画の生成とダウンロード
 *
 * 方式: 1280x720 のオフスクリーンキャンバスに描いたフレームを
 * 動画化する。生成はすべてブラウザ内で完結し、動画が端末の外に
 * 出ることはない。
 *   優先: WebCodecs（フレームごとにシークして描き、明示タイムスタンプで
 *         H.264 エンコード + MP4 化。端末の速度によらず長さが正確）
 *   代替: canvas.captureStream + MediaRecorder（実時間再生しながら録画）
 * MP4 化には mp4-muxer（MIT、vendor/mp4-muxer.mjs）を使う。
 *
 * タイムライン計画（再生/静止の並び）は純粋関数として分離し、
 * ユニットテストで検証する。
 * ===================================================================== */
import { APP } from './config.js';
import { fullLandmarks, interp, movingAvg, LM_NAMES, firstDetectedIndex } from './metrics.js';
import { drawSkeletonFrame, drawEventPanel, eventTableRows, fitRect, FONT_STACK } from './render.js';
import { yieldPaint, waitPresentedFrame } from './pose.js';

export const UNSUPPORTED_MSG = 'このブラウザでは動画の生成に対応していません。Chrome/Safariの最新版でお試しください。';

/* ---------- 録画形式の選択（mp4優先、環境によりwebm） ---------- */
export const MIME_CANDIDATES = [
  { mime: 'video/mp4;codecs=avc1.42E01E', ext: 'mp4' },
  { mime: 'video/mp4', ext: 'mp4' },
  { mime: 'video/webm;codecs=vp9', ext: 'webm' },
  { mime: 'video/webm', ext: 'webm' },
];

export function pickMimeType(isSupported) {
  const check = isSupported || ((m) => {
    try { return typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m); }
    catch (e) { return false; }
  });
  for (const c of MIME_CANDIDATES) if (check(c.mime)) return c;
  return null;
}

export function isExportSupported() {
  if (typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined') return true;
  if (typeof MediaRecorder === 'undefined') return false;
  if (typeof HTMLCanvasElement === 'undefined' || !HTMLCanvasElement.prototype.captureStream) return false;
  return pickMimeType() !== null;
}

/* ---------- ファイル名 ---------- */
export function makeFilename(kind, ext, date, modeLabel = 'スプリント') {
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}_${p(date.getHours())}${p(date.getMinutes())}`;
  const kindLabel = kind === 'event' ? 'イベント' : kind === 'skeleton' ? '骨格' : '等速';
  return `${modeLabel}_${kindLabel}_${stamp}.${ext}`;
}

/* ---------- タイムライン計画（純粋関数） ---------- */
/* 分析範囲（フレーム区間）を秒の範囲に変換する。終端は最終フレームの表示分を含む。 */
export function segmentRangesOf(rows, segments, stepSec, duration) {
  return (segments || []).map(([a, b]) => {
    const from = rows[Math.max(0, a)] ? rows[Math.max(0, a)].time_s : 0;
    const lastT = rows[Math.min(rows.length - 1, b - 1)] ? rows[Math.min(rows.length - 1, b - 1)].time_s : from;
    const to = Math.min(duration || lastT + stepSec, lastT + stepSec);
    return [from, to];
  }).filter(([f, t]) => t > f);
}

/* 等速動画: 分析範囲だけを順に再生する（区間間はハードカット） */
export function buildRealtimeTimeline(segRanges) {
  const steps = [];
  let out = 0;
  for (const [from, to] of segRanges || []) {
    steps.push({ type: 'play', from, to, rate: 1, dur: to - from, outStart: out, next: null });
    out += to - from;
  }
  return { steps, total: out, included: [] };
}

/* イベント動画: 2倍スロー（rate=0.5）で再生し、代表イベントの場面で
 * freezeSec 秒止める（静止時間はそのまま）。
 * 範囲外（許容0.1秒を超える）のイベントは含めない。 */
export function buildEventTimeline(segRanges, events, freezeSec, rate = 0.5) {
  const steps = [];
  const included = [];
  let out = 0;
  const evs = (events || []).slice().sort((a, b) => a.timeS - b.timeS);
  for (const [from, to] of segRanges || []) {
    let cursor = from;
    const segEvs = evs.filter((e) => e.timeS >= from - 0.1 && e.timeS <= to + 0.1);
    for (const e of segEvs) {
      const at = Math.min(Math.max(e.timeS, from), to);
      if (at > cursor + 1e-6) {
        steps.push({ type: 'play', from: cursor, to: at, rate,
          dur: (at - cursor) / rate, outStart: out, next: e });
        out += (at - cursor) / rate;
        cursor = at;
      }
      steps.push({ type: 'freeze', at, event: e, outStart: out, dur: freezeSec });
      out += freezeSec;
      included.push(e);
    }
    if (to > cursor + 1e-6) {
      steps.push({ type: 'play', from: cursor, to, rate,
        dur: (to - cursor) / rate, outStart: out, next: null });
      out += (to - cursor) / rate;
    }
  }
  return { steps, total: out, included };
}

/* 出力時刻 outT に対応するステップと元動画時刻を返す（純粋関数）。
 * WebCodecs 経路でフレームごとに描画位置を決めるのに使う。 */
export function timelineAt(timeline, outT) {
  const steps = timeline.steps;
  if (!steps.length) return null;
  const t = Math.max(0, Math.min(outT, timeline.total));
  for (const step of steps) {
    const dur = step.dur ?? (step.type === 'play' ? step.to - step.from : 0);
    if (t < step.outStart + dur || step === steps[steps.length - 1]) {
      const vt = step.type === 'play'
        ? Math.min(step.to, step.from + (t - step.outStart) * (step.rate || 1))
        : step.at;
      return { step, vt };
    }
  }
  const last = steps[steps.length - 1];
  return { step: last, vt: last.type === 'play' ? last.to : last.at };
}

/* ---------- 場面コメントの分類（いい点 / 悪い点 / 改善点） ---------- */
/* 場面コメントは「事実。合図」の形。事実部をキーワードで分け、
 * 悪い点の合図部を改善点として集める。文言は analysis.js の生成文に合わせる。 */
const BAD_RE = /不足|寝ている|すぎ|弱い|体の前|体の後ろ|前傾が強い|伸びている|遅れている|腕が早い|前に倒れている|手前|離れている|曲がったまま|負けている|先に伸び|先に動い|途切れ|踏み込みが遅い/;
const GOOD_RE = /目安内|できている|立っている|適正|真下付近|連動あり|効いている|蹴り切れている|ほぼ同時|ブレーキ|真横に置けている|加速して踏み込めている|伸びて当たっている|重い|綺麗/;

export function classifyEventLines(lines) {
  const good = [], bad = [], cues = [];
  for (const raw of lines || []) {
    const parts = String(raw).split('。').filter((s) => s.trim());
    const fact = parts[0] || '';
    if (!fact || fact.includes('判定材料')) continue;
    const cue = parts.slice(1).join('。');
    if (BAD_RE.test(fact)) {
      bad.push(fact);
      if (cue && !cues.includes(cue)) cues.push(cue);
    } else if (GOOD_RE.test(fact)) {
      good.push(fact);
    } else {
      good.push(fact);
    }
  }
  return { good: good.slice(0, 3), bad: bad.slice(0, 3), cues: cues.slice(0, 2) };
}

export function buildPanelGroups(ev, modeLabel = 'スプリント') {
  const { good, bad, cues } = classifyEventLines(ev.lines);
  const maintainCue = modeLabel === 'キック'
    ? '最後の一歩とブレーキを毎回同じに'
    : 'この形を速い走りでも再現する';
  const groups = [
    { label: 'いい点', color: '#146C2E', lines: good },
    { label: '悪い点', color: '#B3261E', lines: bad },
    { label: '改善点', color: '#0B57D0', lines: cues.length ? cues : (bad.length ? [] : [maintainCue]) },
  ];
  return groups.filter((g) => g.lines.length);
}

/* ---------- 描画用データの準備（骨格の補間・追従クロップ） ---------- */
export function prepareExportData({ frames, rows, segments, width, height, stepSec, duration }) {
  const segRanges = segmentRangesOf(rows, segments, stepSec, duration);
  const rawPts = frames.map((fr) => fullLandmarks(fr, width, height));
  const firstDet = firstDetectedIndex(frames);
  // 欠測区間を補間する（初検出より前は骨格を出さない）
  const filled = rawPts.map((p) => (p ? { ...p } : null));
  for (const name of LM_NAMES) {
    const xs = rawPts.map((p) => (p && p[name] ? p[name][0] : NaN));
    const ys = rawPts.map((p) => (p && p[name] ? p[name][1] : NaN));
    const xi = interp(xs), yi = interp(ys);
    for (let i = firstDet; i < filled.length; i++) {
      if (!isFinite(xi[i]) || !isFinite(yi[i])) continue;
      if (!filled[i]) filled[i] = {};
      filled[i][name] = [xi[i], yi[i]];
    }
  }
  // 追従クロップ: 腰中心と人物高さを平滑化して使う
  const cxA = [], cyA = [], phA = [];
  filled.forEach((p) => {
    if (p && p.l_hip && p.r_hip) {
      cxA.push((p.l_hip[0] + p.r_hip[0]) / 2 * width);
      cyA.push((p.l_hip[1] + p.r_hip[1]) / 2 * height);
    } else { cxA.push(NaN); cyA.push(NaN); }
    if (p) {
      const ys = ['nose', 'l_ank', 'r_ank', 'l_foot', 'r_foot'].filter((k) => p[k]).map((k) => p[k][1]);
      phA.push(ys.length ? (Math.max(...ys) - Math.min(...ys)) * height : NaN);
    } else phA.push(NaN);
  });
  const cxS = movingAvg(interp(cxA), 15);
  const cyS = movingAvg(interp(cyA), 15);
  const phS = movingAvg(interp(phA), 15);

  // 動画時刻→フレーム位置。骨格は実際に推定したフレームの時刻
  // （tActual）で引く。名目時刻で引くと、順方向再生サンプリングの
  // 遅れ分だけ骨格が人物からずれる（2026-12-12 ユーザー指摘）。
  const actualTimes = frames.map((fr, i) => {
    const v = (fr && typeof fr.tActual === 'number' && isFinite(fr.tActual))
      ? fr.tActual : i * stepSec;
    return v;
  });
  for (let i = 1; i < actualTimes.length; i++) {
    if (actualTimes[i] < actualTimes[i - 1]) actualTimes[i] = actualTimes[i - 1];
  }
  const framePos = (t) => {
    if (!actualTimes.length) return 0;
    if (t <= actualTimes[0]) return 0;
    const last = actualTimes.length - 1;
    if (t >= actualTimes[last]) return last;
    let lo = 0, hi = last;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (actualTimes[mid] <= t) lo = mid; else hi = mid;
    }
    const span = actualTimes[hi] - actualTimes[lo];
    return span > 0 ? lo + (t - actualTimes[lo]) / span : lo;
  };
  function samplePts(t) {
    const f = framePos(t);
    const i = Math.floor(f), frac = f - i;
    const a = filled[i];
    if (!a) return null;
    const b = filled[Math.min(filled.length - 1, i + 1)];
    if (!b || frac === 0) return a;
    const out = {};
    for (const k of LM_NAMES) {
      if (a[k] && b[k]) out[k] = [a[k][0] + (b[k][0] - a[k][0]) * frac, a[k][1] + (b[k][1] - a[k][1]) * frac];
      else if (a[k]) out[k] = a[k];
    }
    return out;
  }
  function cropRectAt(t, aspect) {
    const f = framePos(t);
    const i = Math.floor(f), frac = f - i;
    const j = Math.min(cxS.length - 1, i + 1);
    const lerp = (arr) => arr[i] + (arr[j] - arr[i]) * frac;
    const cx = lerp(cxS), cy = lerp(cyS);
    let ph = lerp(phS);
    if (!isFinite(ph) || ph <= 0) ph = height * 0.5;
    let ch = ph / APP.videoExport.personFrac;
    let cw = ch * aspect;
    if (ch > height) { ch = height; cw = ch * aspect; }
    if (cw > width) { cw = width; ch = cw / aspect; }
    return {
      x: Math.max(0, Math.min(width - cw, cx - cw / 2)),
      y: Math.max(0, Math.min(height - ch, cy - ch / 2)),
      w: cw, h: ch,
    };
  }
  return { segRanges, samplePts, cropRectAt };
}

/* ---------- フレーム描画 ---------- */
function rr(ctx, x, y, w, h, r) {
  if (ctx.roundRect) { ctx.roundRect(x, y, w, h, r); return; }
  ctx.rect(x, y, w, h);
}

function drawPillLabel(ctx, x, y, text, dark) {
  ctx.font = `600 20px ${FONT_STACK}`;
  const w = ctx.measureText(text).width + 28;
  ctx.fillStyle = dark ? 'rgba(29,29,31,0.72)' : 'rgba(255,255,255,0.88)';
  ctx.beginPath(); rr(ctx, x, y, w, 36, 18); ctx.fill();
  ctx.fillStyle = dark ? '#FFFFFF' : '#1F1F1F';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x + 14, y + 19);
  ctx.textBaseline = 'alphabetic';
}

function makeDrawAt(kind, ctx, video, data, result, timeline) {
  const VE = APP.videoExport;
  const W = VE.width, H = VE.height;
  const vw = video.videoWidth, vh = video.videoHeight;
  if (kind === 'skeleton') {
    // 骨格だけ動画: 暗い背景に骨格のみ（分析範囲・等速）。
    // 胴体は暗背景で見えるよう白、左緑・右オレンジ・関節赤は維持。
    return (step, vt, outT) => {
      ctx.fillStyle = '#111111';
      ctx.fillRect(0, 0, W, H);
      const fr = fitRect(vw, vh, W, H);
      const pts = data.samplePts(vt);
      if (pts) {
        const mapped = {};
        for (const k of LM_NAMES) if (pts[k]) mapped[k] = [fr.x + pts[k][0] * fr.w, fr.y + pts[k][1] * fr.h];
        drawSkeletonFrame(ctx, mapped, {
          scale: H / 720, thin: false,
          colors: { torso: '#FFFFFF', outline: '#000000' },
        });
      }
      drawPillLabel(ctx, 20, 20, `${result.modeLabel || 'スプリント'} 骨格　${outT.toFixed(1)}秒`, true);
    };
  }
  if (kind === 'realtime') {
    return (step, vt, outT) => {
      ctx.fillStyle = '#F0F4F9';
      ctx.fillRect(0, 0, W, H);
      const fr = fitRect(vw, vh, W, H);
      ctx.drawImage(video, fr.x, fr.y, fr.w, fr.h);
      const pts = data.samplePts(vt);
      if (pts) {
        const mapped = {};
        for (const k of LM_NAMES) if (pts[k]) mapped[k] = [fr.x + pts[k][0] * fr.w, fr.y + pts[k][1] * fr.h];
        drawSkeletonFrame(ctx, mapped, { scale: H / 720 });
      }
      drawPillLabel(ctx, 20, 20, `${result.modeLabel || 'スプリント'}　${outT.toFixed(1)}秒`, false);
    };
  }
  const leftW = W - VE.panelW;
  const tableCache = new Map();
  const tableOf = (ev) => {
    if (!tableCache.has(ev)) tableCache.set(ev, eventTableRows(ev, result.metricFn));
    return tableCache.get(ev);
  };
  return (step, vt, outT) => {
    const crop = data.cropRectAt(vt, leftW / H);
    ctx.fillStyle = '#111111';
    ctx.fillRect(0, 0, leftW, H);
    ctx.drawImage(video, crop.x, crop.y, crop.w, crop.h, 0, 0, leftW, H);
    const pts = data.samplePts(vt);
    if (pts) {
      const mapped = {};
      for (const k of LM_NAMES) {
        if (pts[k]) mapped[k] = [(pts[k][0] * vw - crop.x) / crop.w * leftW, (pts[k][1] * vh - crop.y) / crop.h * H];
      }
      const ev = step.type === 'freeze' ? step.event : null;
      drawSkeletonFrame(ctx, mapped, {
        scale: H / 720,
        highlight: ev ? ev.highlight : [],
        focus: ev ? ev.focus : null,
      });
    }
    ctx.fillStyle = '#C4C7C5';
    ctx.fillRect(leftW, 0, 1, H);
    if (step.type === 'freeze') {
      const ev = step.event;
      drawEventPanel(ctx, {
        x: leftW, y: 0, w: VE.panelW, h: H, mode: 'freeze',
        title: ev.label, sub: `${ev.timeS.toFixed(1)}秒の場面`,
        table: tableOf(ev), groups: buildPanelGroups(ev, result.modeLabel || 'スプリント'),
      });
    } else {
      drawEventPanel(ctx, {
        x: leftW, y: 0, w: VE.panelW, h: H, mode: 'play',
        title: result.modeLabel || 'スプリント', sub: '再生中',
        nextText: step.next ? `次：${step.next.label}` : 'この区間は終わりです',
        progress: timeline.total ? outT / timeline.total : 0,
      });
    }
    drawPillLabel(ctx, 20, H - 56, `${vt.toFixed(1)}秒`, true);
  };
}

/* ---------- 録画ドライバ ---------- */
function seekTo(video, t) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; video.removeEventListener('seeked', finish); resolve(); } };
    video.addEventListener('seeked', finish);
    video.currentTime = Math.max(0, Math.min(video.duration - 0.001, t));
    setTimeout(finish, 1500);
  }).then(() => waitPresentedFrame(video, 150));
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/* 再生ステップ: rVFC で動画フレームごとに描く。描画のたびに pump() で
 * フレームを録画へ送る（実時間のタイムスタンプを保つため）。
 * rVFC が止まった場合はタイマー側でも描き続けて録画を途切れさせない。 */
async function playStep(video, step, onFrame, isCancelled) {
  await seekTo(video, step.from);
  video.playbackRate = step.rate || 1;
  await video.play();
  await new Promise((resolve, reject) => {
    let done = false;
    let lastCb = performance.now();
    const finish = (err) => {
      if (done) return;
      done = true;
      try { video.pause(); } catch (e) { /* ignore */ }
      if (err) reject(err); else resolve();
    };
    const check = (vt) => {
      if (done) return;
      if (isCancelled && isCancelled()) { finish(new Error('CANCELLED')); return; }
      onFrame(Math.min(vt, step.to));
      if (vt >= step.to - 0.001 || video.ended) finish();
    };
    if (typeof video.requestVideoFrameCallback === 'function') {
      const cb = (now, meta) => {
        if (done) return;
        lastCb = performance.now();
        check(meta.mediaTime);
        if (!done) video.requestVideoFrameCallback(cb);
      };
      video.requestVideoFrameCallback(cb);
    }
    let lastProgress = performance.now();
    let lastVt = -1;
    const timer = setInterval(() => {
      if (done) { clearInterval(timer); return; }
      const now = performance.now();
      const vt = video.currentTime;
      if (vt !== lastVt) { lastVt = vt; lastProgress = now; }
      if (now - lastCb > 120) {
        // rVFC が来ていない間も現在時刻で描いて録画を続ける
        lastCb = now;
        check(vt);
      }
      if (!done && now - lastProgress > 2500) { clearInterval(timer); finish(); }
      if (done) clearInterval(timer);
    }, 50);
  });
}

/* 静止ステップ: 実時間で dur 秒、同じ場面を描き続ける。
 * requestAnimationFrame は環境により実時間とずれるため setTimeout で刻む。 */
async function freezeStep(video, step, onFrame, isCancelled) {
  await seekTo(video, step.at);
  try { video.pause(); } catch (e) { /* ignore */ }
  const t0 = performance.now();
  for (;;) {
    const el = (performance.now() - t0) / 1000;
    if (isCancelled && isCancelled()) throw new Error('CANCELLED');
    onFrame(Math.min(el, step.dur));
    if (el >= step.dur) break;
    await sleepMs(33);
  }
}

/* WebCodecs 経路（優先）: 出力フレームごとに元動画をシークして描き、
 * 明示タイムスタンプで H.264 エンコードして MP4 に詰める。
 * 実時間再生に依存しないため、端末の速度によらず長さが正確になる。
 * 対応していない環境では MediaRecorder 経路にフォールバックする。 */
const MUXER_URL = new URL('../vendor/mp4-muxer.mjs', import.meta.url).href;

async function encodeWithWebCodecs(canvas, video, timeline, drawAt, { onProgress, isCancelled }) {
  const VE = APP.videoExport;
  const { Muxer, ArrayBufferTarget } = await import(MUXER_URL);
  const base = {
    width: VE.width, height: VE.height,
    bitrate: VE.bitrate, framerate: VE.fps,
    avc: { format: 'avc' },
  };
  let config = null;
  for (const codec of ['avc1.640028', 'avc1.4d401f', 'avc1.42001f']) {
    for (const hw of ['prefer-hardware', 'no-preference']) {
      try {
        const c = { ...base, codec, hardwareAcceleration: hw };
        const s = await VideoEncoder.isConfigSupported(c);
        if (s && s.supported) { config = c; break; }
      } catch (e) { /* 次の候補へ */ }
    }
    if (config) break;
  }
  if (!config) throw new Error('webcodecs unsupported');

  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: 'avc', width: VE.width, height: VE.height },
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset',
  });
  let encErr = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (e) => { encErr = e; },
  });
  encoder.configure(config);

  const fps = VE.fps;
  const totalFrames = Math.max(1, Math.round(timeline.total * fps));
  const frameDurUs = Math.round(1e6 / fps);
  let lastSeekVt = null;
  let lastYield = 0;
  try {
    if (onProgress) { onProgress(0); await yieldPaint(); }
    for (let n = 0; n < totalFrames; n++) {
      if (isCancelled && isCancelled()) throw new Error('CANCELLED');
      if (encErr) throw encErr;
      const outT = n / fps;
      const { step, vt } = timelineAt(timeline, outT);
      if (lastSeekVt === null || Math.abs(vt - lastSeekVt) > 0.5 / fps) {
        await seekTo(video, vt);
        lastSeekVt = vt;
      }
      drawAt(step, vt, outT);
      const vf = new VideoFrame(canvas, { timestamp: Math.round(outT * 1e6), duration: frameDurUs });
      encoder.encode(vf, { keyFrame: n % 60 === 0 });
      vf.close();
      while (encoder.encodeQueueSize > 8) {
        if (isCancelled && isCancelled()) throw new Error('CANCELLED');
        await sleepMs(10);
      }
      if (onProgress) {
        onProgress((n + 1) / totalFrames);
        // 約100msごとに描画へ譲り、進捗が画面に反映されるようにする
        const now = performance.now();
        if (now - lastYield >= 100 || n === totalFrames - 1) {
          lastYield = now;
          await yieldPaint();
        }
      }
    }
    await encoder.flush();
    if (encErr) throw encErr;
  } finally {
    try { encoder.close(); } catch (e) { /* ignore */ }
    try { video.pause(); } catch (e) { /* ignore */ }
  }
  muxer.finalize();
  return new Blob([muxer.target.buffer], { type: 'video/mp4' });
}

async function recordTimeline(canvas, video, timeline, drawAt, cand, { onProgress, isCancelled }) {
  const VE = APP.videoExport;
  /* フレームのタイムスタンプを実時間に保つため、captureStream(0) +
   * requestFrame() で描画のたびに手動でフレームを送る。
   * （captureStream(fps) の自動サンプリングは環境により時間が圧縮される） */
  let stream = null;
  let track = null;
  try {
    stream = canvas.captureStream(0);
    track = stream.getVideoTracks()[0];
    if (!track || typeof track.requestFrame !== 'function') throw new Error('no requestFrame');
  } catch (e) {
    stream = canvas.captureStream(VE.fps);
    track = null;
  }
  let lastReq = 0;
  const pump = (force = false) => {
    if (!track) return;
    const now = performance.now();
    if (force || now - lastReq >= 30) {
      try { track.requestFrame(); } catch (e) { /* ignore */ }
      lastReq = now;
    }
  };
  const rec = new MediaRecorder(stream, { mimeType: cand.mime, videoBitsPerSecond: VE.bitrate });
  const chunks = [];
  let recErr = null;
  rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  rec.onerror = (e) => { recErr = (e && e.error) || new Error('recorder error'); };
  const stopped = new Promise((res) => { rec.onstop = () => res(); });

  const first = timeline.steps[0];
  await seekTo(video, first.type === 'play' ? first.from : first.at);
  drawAt(first, first.type === 'play' ? first.from : first.at, 0);
  rec.start(200);
  pump(true);
  try {
    for (const step of timeline.steps) {
      if (isCancelled && isCancelled()) throw new Error('CANCELLED');
      if (recErr) throw recErr;
      if (step.type === 'play') {
        await playStep(video, step, (vt) => {
          const outT = step.outStart + (vt - step.from) / (step.rate || 1);
          drawAt(step, vt, outT);
          pump();
          if (onProgress) onProgress(outT / timeline.total);
        }, isCancelled);
      } else {
        await freezeStep(video, step, (el) => {
          drawAt(step, step.at, step.outStart + el);
          pump();
          if (onProgress) onProgress((step.outStart + el) / timeline.total);
        }, isCancelled);
      }
    }
    pump(true);
    await sleepMs(80); // 最終フレームが取り込まれるのを待つ
  } finally {
    try { video.pause(); } catch (e) { /* ignore */ }
    if (rec.state !== 'inactive') rec.stop();
    await stopped;
    stream.getTracks().forEach((t) => t.stop());
  }
  if (recErr) throw recErr;
  return new Blob(chunks, { type: cand.mime });
}

/* ---------- 入口 ---------- */
export async function exportVideo({ kind, video, data, result, onProgress, isCancelled }) {
  if (!isExportSupported()) throw new Error(UNSUPPORTED_MSG);
  const VE = APP.videoExport;
  const timeline = kind === 'event'
    ? buildEventTimeline(data.segRanges, result.events, VE.freezeSec, VE.eventSlowRate)
    : buildRealtimeTimeline(data.segRanges);
  if (!timeline.steps.length) throw new Error('分析範囲が見つかりませんでした。もう一度解析してください。');
  const canvas = document.createElement('canvas');
  canvas.width = VE.width;
  canvas.height = VE.height;
  const ctx = canvas.getContext('2d');
  const drawAt = makeDrawAt(kind, ctx, video, data, result, timeline);
  const done = (blob, ext) => ({
    blob, mime: ext === 'mp4' ? 'video/mp4' : 'video/webm', ext,
    filename: makeFilename(kind, ext, new Date(), result.modeLabel || 'スプリント'),
    durationSec: timeline.total,
    eventCount: timeline.included ? timeline.included.length : 0,
  });
  // 優先: WebCodecs（長さが正確・H.264 MP4）。失敗したら MediaRecorder へ。
  if (typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined') {
    try {
      const blob = await encodeWithWebCodecs(canvas, video, timeline, drawAt, { onProgress, isCancelled });
      if (blob && blob.size > 0) return done(blob, 'mp4');
    } catch (e) {
      if (e && e.message === 'CANCELLED') throw e;
      // フォールバックへ続行
    }
  }
  const candidates = MIME_CANDIDATES.filter((c) => {
    try { return MediaRecorder.isTypeSupported(c.mime); } catch (e) { return false; }
  });
  let lastErr = null;
  for (const cand of candidates) {
    try {
      const blob = await recordTimeline(canvas, video, timeline, drawAt, cand, { onProgress, isCancelled });
      if (blob && blob.size > 0) return { ...done(blob, cand.ext), mime: cand.mime };
      lastErr = new Error('empty recording');
    } catch (e) {
      if (e && e.message === 'CANCELLED') throw e;
      lastErr = e;
    }
  }
  throw new Error('動画の生成に失敗しました。ページを再読み込みして、もう一度お試しください。');
}
