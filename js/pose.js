/* =====================================================================
 * pose.js — MediaPipe PoseLandmarker の読み込みとフレーム処理
 *
 * 動画は端末の外に出ない。フレームはシークで1枚ずつ取り出し、
 * 人物中心を追う正方形クロップで姿勢推定する
 * （pose-app/scripts/pose_estimation.py のクロップ追従を移植）。
 *
 * 姿勢推定モデルとWASMは vendor/ に同梱し、CDNには依存しない。
 * パスは import.meta.url 基準で解決するため、サブパス配信
 * （GitHub Pages 等）でもそのまま動く。
 * MediaPipe は Apache License 2.0（帰属は README に記載）。
 * ===================================================================== */
import { LM_IDX, LM_NAMES, createCropTracker, correctLegSwap } from './metrics.js';
import { APP } from './config.js';

/* detectForVideo のタイムスタンプは単調増加が必要。品質確認→本解析、
 * 再解析でも巻き戻らないよう、呼び出しごとに進める。 */
let tsCursor = 0;

const TASKS_VISION_URL = new URL('../vendor/vision_bundle.mjs', import.meta.url).href;
const WASM_URL = new URL('../vendor/wasm', import.meta.url).href;
const MODEL_URL = new URL('../vendor/pose_landmarker_full.task', import.meta.url).href;

const landmarkerPromises = new Map(); // numPoses -> Promise

/* WebGLがソフトウェア描画（SwiftShader / llvmpipe等）かどうか */
export function isSoftwareRenderer(renderer) {
  let name = renderer;
  if (name === undefined) {
    try {
      const gl = document.createElement('canvas').getContext('webgl2')
        || document.createElement('canvas').getContext('webgl');
      const dbg = gl && gl.getExtension('WEBGL_debug_renderer_info');
      name = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : '';
    } catch (e) { name = ''; }
  }
  return /swiftshader|llvmpipe|software|subzero/i.test(String(name || ''));
}

export function loadLandmarker(onStatus, numPoses = 1) {
  if (!landmarkerPromises.has(numPoses)) {
    landmarkerPromises.set(numPoses, (async () => {
      try {
        if (onStatus) onStatus('姿勢推定モデルを読み込んでいます…');
        const vision = await import(TASKS_VISION_URL);
        const fileset = await vision.FilesetResolver.forVisionTasks(WASM_URL);
        const base = {
          baseOptions: { modelAssetPath: MODEL_URL },
          runningMode: 'VIDEO',
          numPoses,
          minPoseDetectionConfidence: 0.4,
          minPosePresenceConfidence: 0.4,
          minTrackingConfidence: 0.4,
        };
        // ソフトウェア描画（SwiftShader等）ではGPU指定がCPUの40倍遅い
        // ことがあるため、その場合は最初からCPUで実行する（実測 2026-12-12:
        // VMで GPU 1625ms/フレーム vs CPU 37ms/フレーム）。
        const delegates = isSoftwareRenderer() ? ['CPU', 'GPU'] : ['GPU', 'CPU'];
        let lastErr = null;
        for (const delegate of delegates) {
          try {
            return await vision.PoseLandmarker.createFromOptions(fileset, {
              ...base, baseOptions: { ...base.baseOptions, delegate },
            });
          } catch (e) { lastErr = e; }
        }
        throw lastErr;
      } catch (e) {
        landmarkerPromises.delete(numPoses); // 次回また試せるようにする
        throw new Error('姿勢推定モデルの読み込みに失敗しました。ページを再読み込みして、もう一度お試しください。');
      }
    })());
  }
  return landmarkerPromises.get(numPoses);
}

/* 進捗表示を実際に描画させるための譲り。
 * detectForVideo はメインスレッドを塞ぐため、進捗を更新しただけでは
 * 次のフレーム処理に入ってしまい画面に反映されないことがある。
 * requestAnimationFrame で1描画分待つ（非表示タブ等で rAF が
 * 来ない環境向けに setTimeout と競わせる）。 */
export function yieldPaint() {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(finish);
    setTimeout(finish, 100);
  });
}

function seekTo(video, t) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; video.removeEventListener('seeked', finish); resolve(); } };
    video.addEventListener('seeked', finish);
    video.currentTime = t;
    setTimeout(finish, 1500); // seeked が来ない環境向けの保険
  });
}

/* シークして、実際に提示されたフレームの時刻（rVFC mediaTime）を返す。
 * iOS Safariでは seeked が来ても提示フレームが遅れることがあり、
 * 名目時刻を実時刻として記録すると骨格と画像・速度がずれる。
 * rVFCが使えない環境では currentTime を返す。必ず上限時間で戻る。 */
export function seekPresentedFrame(video, t, timeoutMs = 700) {
  return new Promise((resolve) => {
    let done = false;
    let presented = null;
    const finish = () => {
      if (done) return;
      done = true;
      resolve(typeof presented === 'number' ? presented : video.currentTime);
    };
    if (typeof video.requestVideoFrameCallback === 'function') {
      const cb = (now, meta) => {
        if (done) return;
        const mt = meta && typeof meta.mediaTime === 'number' ? meta.mediaTime : null;
        // シーク前のフレームが先に来たら、目標に近い提示をもう1回待つ
        if (mt !== null && Math.abs(mt - t) > 0.2 && presented === null) {
          presented = mt;
          video.requestVideoFrameCallback(cb);
          return;
        }
        presented = mt;
        finish();
      };
      video.requestVideoFrameCallback(cb);
    }
    seekTo(video, t).then(() => {
      // rVFCが来ない環境向け: seeked後少し待って諦める
      setTimeout(finish, typeof video.requestVideoFrameCallback === 'function' ? 80 : 0);
    });
    setTimeout(finish, timeoutMs);
  });
}

export function loadVideoFile(video, file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    video.onloadedmetadata = () => resolve(url);
    video.onerror = () => reject(new Error(
      '動画を読み込めませんでした。対応形式（mp4 / mov / webm）か確認してください。'
      + 'HEVCのmovなど、ブラウザで再生できない形式の場合は、mp4（H.264）に変換してから試してください。'
    ));
    video.src = url;
  });
}

/* 動画全体をサンプリングしてランドマーク列を返す。
 * 戻り値: { frames, width, height, duration, detected }
 * frames[i] = { t, tActual, lm: {name:{x,y,vis}} | null, crop:{x0,y0,box} }
 * t は等間隔サンプルの名目時刻（指標計算用）、tActual は実際に
 * 推定したフレームの動画時刻。順方向再生サンプリングでは提示フレームが
 * 名目時刻より遅れることがあり、静止画を名目時刻で取り直すと
 * 人物と骨格がずれる（2026-12-12 ユーザー指摘）ため、画像を出す側は
 * 必ず tActual を使う。
 *
 * 人物の捕捉: まず画面全体を覆う探索クロップで見つけ、検出できたら
 * 腰中心を追うクロップに切り替える。連続して見失ったら再探索する
 * （制御は metrics.js の createCropTracker）。
 */
export async function processVideo(video, landmarker, opts) {
  const { stepSec, onProgress, isCancelled } = opts;
  const W = video.videoWidth, H = video.videoHeight;
  const duration = video.duration;
  if (!W || !H || !isFinite(duration) || duration <= 0) {
    throw new Error('動画の情報を取得できませんでした。別の動画で試してください。');
  }
  const total = Math.max(1, Math.floor(duration / stepSec));
  const canvas = document.createElement('canvas');
  canvas.width = 512; canvas.height = 512;
  const ctx = canvas.getContext('2d');
  const tracker = createCropTracker(W, H, { missLimit: 15 });
  const frames = [];
  let detected = 0;
  let lastYield = 0;
  let prevLm = null; // 左右入れ替わり補正用（直前に検出できたフレーム）

  // 複数人が写る場合の人物選択: 最初はボール位置（preferPoint）に
  // 最も近い人物、以降は直前の腰中心への近さ（同一人物の追跡）を優先する。
  // キッカー以外を誤認しないための対策（2026-12-12 ユーザー指摘）。
  let prevCenter = null;
  const choosePose = (poses) => {
    if (!poses.length) return null;
    if (poses.length === 1) return poses[0];
    let best = null, bestScore = Infinity;
    for (const p of poses) {
      let score = 0;
      if (prevCenter) {
        score += 2 * Math.hypot(p.cx - prevCenter.x, (p.cy - prevCenter.y) * (H / W));
      }
      if (opts.preferPoint) {
        score += (prevCenter ? 0.5 : 1)
          * Math.hypot(p.cx - opts.preferPoint.x, (p.cy - opts.preferPoint.y) * (H / W));
      }
      if (score < bestScore) { bestScore = score; best = p; }
    }
    return best;
  };

  // 現在の動画フレームを1サンプル分処理する
  const processSample = (i, actualTime) => {
    const t = Math.min(duration - 0.001, i * stepSec);
    const tActual = (typeof actualTime === 'number' && isFinite(actualTime))
      ? Math.max(0, Math.min(duration - 0.001, actualTime)) : t;
    const crop = tracker.next();
    ctx.drawImage(video, crop.x0, crop.y0, crop.box, crop.box, 0, 0, 512, 512);
    let lm = null;
    try {
      const res = landmarker.detectForVideo(canvas, tsCursor + Math.round(i * stepSec * 1000));
      if (res && res.landmarks && res.landmarks.length) {
        // 候補人物ごとに腰中心（画面全体に対する正規化座標）を求めて選ぶ
        const poses = res.landmarks.map((lms) => {
          const lh = lms[LM_IDX.l_hip], rh = lms[LM_IDX.r_hip];
          const cx = (crop.x0 + ((lh.x + rh.x) / 2) * crop.box) / W;
          const cy = (crop.y0 + ((lh.y + rh.y) / 2) * crop.box) / H;
          return { lms, cx, cy };
        });
        const chosen = choosePose(poses);
        if (chosen) {
          prevCenter = { x: chosen.cx, y: chosen.cy };
          lm = {};
          for (const name of LM_NAMES) {
            const p = chosen.lms[LM_IDX[name]];
            lm[name] = { x: p.x, y: p.y, vis: p.visibility ?? 0 };
          }
          detected++;
        }
      }
    } catch (e) {
      lm = null; // 1フレームの失敗は未検出として続行する
    }
    if (lm) {
      lm = correctLegSwap(prevLm, lm);
      prevLm = lm;
    }
    tracker.update(lm);
    frames.push({ t, tActual, lm, crop });
  };
  const report = async (i) => {
    if (!onProgress) return;
    onProgress(i + 1, total, detected);
    const now = performance.now();
    if (now - lastYield >= 100 || i === total - 1) {
      lastYield = now;
      await yieldPaint();
    }
  };

  if (onProgress) { onProgress(0, total, 0); await yieldPaint(); }

  // 高速化: シークを繰り返す代わりに、順方向再生しながら
  // requestVideoFrameCallback でサンプル時刻のフレームを取り込む。
  // 実測（VM）: シーク144ms/フレームが支配的だったため。
  // rVFCが使えない・止まる環境ではシーク方式にフォールバックする。
  let nextIdx = 0;
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent || '')
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const canSequential = typeof video.requestVideoFrameCallback === 'function'
    && opts.sequential !== false && !isIOS;
  if (canSequential) {
    try {
      await seekTo(video, 0);
      video.muted = true;
      video.playbackRate = 1;
      await new Promise((resolve, reject) => {
        let settled = false;
        let watchdog = null;
        const finish = (err) => {
          if (settled) return;
          settled = true;
          if (watchdog) clearTimeout(watchdog);
          try { video.pause(); } catch (e) { /* ignore */ }
          if (err) reject(err); else resolve();
        };
        const armWatchdog = () => {
          if (watchdog) clearTimeout(watchdog);
          watchdog = setTimeout(() => finish(new Error('SEQUENTIAL_STALLED')), 4000);
        };
        const onFrame = async (now, meta) => {
          if (settled) return;
          armWatchdog();
          if (isCancelled && isCancelled()) { finish(new Error('CANCELLED')); return; }
          const mediaTime = meta && typeof meta.mediaTime === 'number'
            ? meta.mediaTime : video.currentTime;
          // サンプル時刻に最も近い提示フレームで処理する
          // （名目時刻を過ぎてから拾うと常に遅い側に寄るため半ステップ手前から拾う）
          let processed = false;
          while (nextIdx < total && mediaTime >= nextIdx * stepSec - stepSec / 2) {
            if (!processed) {
              try { video.pause(); } catch (e) { /* ignore */ }
              processSample(nextIdx, mediaTime);
              processed = true;
            } else {
              // 再生が飛んで複数サンプルを跨いだ場合は直前の結果で埋める
              // （骨格の実時刻も直前と同じにして、画像と骨格を一致させる）
              const prev = frames[frames.length - 1];
              frames.push({
                t: Math.min(duration - 0.001, nextIdx * stepSec),
                tActual: prev ? prev.tActual : Math.min(duration - 0.001, nextIdx * stepSec),
                lm: prev ? prev.lm : null,
                crop: prev ? prev.crop : tracker.next(),
              });
              if (prev && prev.lm) detected++;
            }
            await report(nextIdx);
            nextIdx++;
          }
          if (nextIdx >= total) { finish(); return; }
          if (processed) {
            try { await video.play(); } catch (e) { finish(e); return; }
          }
          if (!settled) video.requestVideoFrameCallback(onFrame);
        };
        video.addEventListener('ended', () => finish(), { once: true });
        armWatchdog();
        video.requestVideoFrameCallback(onFrame);
        video.play().catch(finish);
      });
    } catch (e) {
      if (e && e.message === 'CANCELLED') throw e;
      // フォールバック: 残りをシーク方式で処理する
      try { video.pause(); } catch (e2) { /* ignore */ }
    }
    video.playbackRate = 1;
  }
  for (let i = nextIdx; i < total; i++) {
    if (isCancelled && isCancelled()) throw new Error('CANCELLED');
    const presented = await seekPresentedFrame(video, Math.min(duration - 0.001, i * stepSec));
    processSample(i, presented);
    await report(i);
  }
  tsCursor += Math.round(total * stepSec * 1000) + 1000;
  return { frames, width: W, height: H, duration, detected };
}

/* 品質確認の判定（純粋関数）。警告文の配列を返す（空なら問題なし）。 */
export function assessQuality({ detectRate, heightRatio }) {
  const q = APP.quality;
  const warnings = [];
  if (detectRate < q.minDetectRate) {
    warnings.push(`人物を検出できた割合が${Math.round(detectRate * 100)}%と低めです。明るい場所で、人物が画面からはみ出さないように撮ると精度が上がります。`);
  }
  if (heightRatio !== null && heightRatio < q.minHeightRatio) {
    warnings.push(`人物が画面の高さの約${Math.round(heightRatio * 100)}%と小さめです。人物が画面高の半分以上になる距離で、真横から撮るのが目安です。`);
  }
  return warnings;
}

/* 本解析の前に、最初の数秒だけ骨格検出を試して撮影条件を確認する。
 * 戻り値: { detectRate, heightRatio, warnings } */
export async function qualityCheck(video, landmarker) {
  const W = video.videoWidth, H = video.videoHeight;
  const duration = video.duration;
  if (!W || !H || !isFinite(duration) || duration <= 0) {
    return { detectRate: 1, heightRatio: null, warnings: [] };
  }
  // 本解析と同じ追従クロップで、冒頭付近の連続フレームを見る。
  // 疎なサンプリングや画面全体では、人物が小さく写る映像で
  // 検出率が実態より低く出て誤警告になる（実測で確認）。
  const start = Math.max(0, Math.min(duration * 0.35, duration - 2));
  const span = Math.min(APP.quality.sampleSec, Math.max(0.5, duration - start));
  const n = 30;
  const canvas = document.createElement('canvas');
  canvas.width = 512; canvas.height = 512;
  const ctx = canvas.getContext('2d');
  const tracker = createCropTracker(W, H, { missLimit: 10 });
  let detected = 0;
  const heights = [];
  for (let i = 0; i < n; i++) {
    const t = Math.min(duration - 0.001, start + (i / n) * span);
    await seekTo(video, t);
    await waitPresentedFrame(video, 150);
    const crop = tracker.next();
    ctx.drawImage(video, crop.x0, crop.y0, crop.box, crop.box, 0, 0, 512, 512);
    let lm = null;
    try {
      const res = landmarker.detectForVideo(canvas, tsCursor + Math.round(t * 1000));
      if (res && res.landmarks && res.landmarks[0]) {
        lm = {};
        for (const name of LM_NAMES) {
          const pt = res.landmarks[0][LM_IDX[name]];
          lm[name] = { x: pt.x, y: pt.y, vis: pt.visibility ?? 0 };
        }
        detected++;
        const ys = LM_NAMES.map((name) => lm[name].y);
        heights.push((Math.max(...ys) - Math.min(...ys)) * crop.box / H);
      }
    } catch (e) { lm = null; }
    tracker.update(lm);
  }
  tsCursor += Math.round((start + span) * 1000) + 1000;
  heights.sort((a, b) => a - b);
  // 部分検出で小さく出るため、上位側（75パーセンタイル）で見る
  const heightRatio = heights.length ? heights[Math.floor(heights.length * 0.75)] : null;
  const detectRate = detected / n;
  return { detectRate, heightRatio, warnings: assessQuality({ detectRate, heightRatio }) };
}

/* シーク先のフレームが実際に提示されるまで待つ。
 * Safari等では seeked の直後に描くと前のフレームが残ることがあり、
 * 人物と骨格がずれる原因になる。rVFC が来なければ短い待ちで諦める。 */
export function waitPresentedFrame(video, timeoutMs = 400) {
  return new Promise((resolve) => {
    if (typeof video.requestVideoFrameCallback !== 'function') {
      setTimeout(resolve, 50);
      return;
    }
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    video.requestVideoFrameCallback(finish);
    setTimeout(finish, timeoutMs);
  });
}

/* 描いたフレームが真っ黒かどうか（縮小して平均輝度とばらつきを見る）。
 * iPhone Safari + HEVC(mov) では、シーク直後に drawImage すると
 * フレーム未提示で真っ黒になることがある（2026-12-12 ユーザー報告）。 */
export function isBlackPixels(data) {
  let sum = 0, sumSq = 0;
  const n = data.length / 4;
  if (!n) return true;
  for (let i = 0; i < data.length; i += 4) {
    const lum = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    sum += lum; sumSq += lum * lum;
  }
  const mean = sum / n;
  const sd = Math.sqrt(Math.max(0, sumSq / n - mean * mean));
  return mean < 8 && sd < 6;
}

export function isBlackFrame(canvas) {
  try {
    const w = 32, h = 18;
    const probe = document.createElement('canvas');
    probe.width = w; probe.height = h;
    const pctx = probe.getContext('2d', { willReadFrequently: true });
    pctx.drawImage(canvas, 0, 0, w, h);
    return isBlackPixels(pctx.getImageData(0, 0, w, h).data);
  } catch (e) {
    return false;
  }
}

function drawVideoFrame(video) {
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext('2d').drawImage(video, 0, 0);
  return canvas;
}

function nextPaint() {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
    setTimeout(resolve, 300);
  });
}

/* iOS Safari向けの回避策: 目標少し前から無音再生して目標で止める。
 * 再生を経由するとデコーダがフレームを提示し、黒画面が解消しやすい。 */
async function playThroughTo(video, target) {
  const startAt = Math.max(0, target - 0.35);
  video.muted = true;
  video.playsInline = true;
  await seekTo(video, startAt);
  try {
    await video.play();
  } catch (e) {
    return;
  }
  const t0 = performance.now();
  while (video.currentTime < target && performance.now() - t0 < 900) {
    await new Promise((r) => setTimeout(r, 40));
  }
  video.pause();
  await waitPresentedFrame(video, 800);
  await nextPaint();
}

/* 指定時刻のフレーム画像をキャンバスに描いて返す（キーフレーム用）。
 * 骨格と合わせるため、呼び出し側は frames[i].tActual を渡すこと。
 * 真っ黒だった場合は時刻を少しずらして再試行し、それでも黒ければ
 * 無音再生を経由する。最終的に黒い場合は canvas.isBlackFrame=true で返す
 * （呼び出し側で案内を出す）。 */
export async function captureFrame(video, tSec) {
  const target = Math.max(0, Math.min(video.duration - 0.001, tSec));
  video.muted = true;
  video.playsInline = true;
  const offsets = [0, 0.05, -0.05, 0.15];
  let canvas = null;
  let best = null; // 黒くないが時刻がずれた候補（最後の手段）
  for (const off of offsets) {
    const t = Math.max(0, Math.min(video.duration - 0.001, target + off));
    // 実提示時刻（rVFC mediaTime）で着地を確認する。名目時刻で描くと
    // iOSでは提示遅れ分だけ人物と骨格がずれる。
    let presented = await seekPresentedFrame(video, t, 900);
    await nextPaint();
    if (Math.abs(presented - t) > 0.06) {
      presented = await seekPresentedFrame(video, t, 900);
      await nextPaint();
    }
    canvas = drawVideoFrame(video);
    canvas.tActual = presented;
    if (!isBlackFrame(canvas)) {
      canvas.isBlackFrame = false;
      if (Math.abs(presented - target) <= 0.06) return canvas;
      if (!best) best = canvas;
    }
  }
  if (best) return best;
  // 再生経由の回避策
  await playThroughTo(video, target);
  canvas = drawVideoFrame(video);
  canvas.tActual = video.currentTime;
  canvas.isBlackFrame = isBlackFrame(canvas);
  return canvas;
}

/* ボール逆算検出のためのグレースケール走査。
 * 動画を縮小（幅320）して等間隔に取り、ball.js の
 * detectBallByMotion に渡せる形で返す。
 * 順方向再生で取り込めれば速く、無理な環境ではシークで取る。
 * 戻り値: [{ t, gray: Uint8Array, w, h }] */
export async function scanGrayFrames(video, opts = {}) {
  const dbg = (st) => { try { window.__scanState = st; } catch (e) { /* ignore */ } };
  dbg('start');
  const vw = video.videoWidth, vh = video.videoHeight;
  const duration = video.duration;
  if (!vw || !vh || !isFinite(duration) || duration <= 0) return [];
  const w = 320;
  const h = Math.max(2, Math.round(w * vh / vw / 2) * 2);
  // 走査間隔は動画の長さによらず1/15秒固定。長い動画で間隔を粗くすると
  // ボールがフレーム間で飛びすぎて追跡がつながらない（実映像で失敗）。
  const stepSec = 1 / 15;
  const total = Math.max(2, Math.floor(duration / stepSec));
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const frames = [];
  const grab = (t) => {
    ctx.drawImage(video, 0, 0, w, h);
    if (isBlackFrame(canvas)) return false;
    const data = ctx.getImageData(0, 0, w, h).data;
    const gray = new Uint8Array(w * h);
    for (let p = 0; p < w * h; p++) {
      gray[p] = (data[p * 4] * 77 + data[p * 4 + 1] * 150 + data[p * 4 + 2] * 29) >> 8;
    }
    frames.push({ t, gray, w, h });
    return true;
  };

  // 連続再生しながら提示フレームをその場で取り込む。途中で止めたり
  // シークしたりすると、提示フレームと時刻ラベルがずれて差分追跡が
  // 壊れる（実測でボール位置が大きくずれた）。
  if (typeof video.requestVideoFrameCallback === 'function'
    && opts.sequential !== false) {
    try {
      dbg('seek0');
      await seekTo(video, 0);
      dbg('play');
      video.muted = true;
      video.playsInline = true;
      // 長い動画は速く再生して走査時間を抑える（提示フレームの
      // mediaTimeでラベル付けするので時刻は正確なまま）
      video.playbackRate = Math.min(3, Math.max(1.5, duration / 6));
      await new Promise((resolve, reject) => {
        let settled = false;
        let watchdog = null;
        let nextT = 0;
        const finish = (err) => {
          if (settled) return;
          settled = true;
          if (watchdog) clearTimeout(watchdog);
          try { video.pause(); } catch (e) { /* ignore */ }
          if (err) reject(err); else resolve();
        };
        const arm = () => {
          if (watchdog) clearTimeout(watchdog);
          watchdog = setTimeout(() => finish(new Error('STALLED')), 5000);
        };
        const onFrame = (now, meta) => {
          if (settled) return;
          arm();
          if (opts.isCancelled && opts.isCancelled()) { finish(new Error('CANCELLED')); return; }
          const mediaTime = meta && typeof meta.mediaTime === 'number'
            ? meta.mediaTime : video.currentTime;
          if (mediaTime >= nextT - stepSec / 2) {
            dbg('frame ' + mediaTime.toFixed(2) + ' n=' + frames.length);
            grab(mediaTime);
            nextT = mediaTime + stepSec;
            if (opts.onProgress) opts.onProgress(frames.length, total);
          }
          if (mediaTime >= duration - stepSec) { finish(); return; }
          video.requestVideoFrameCallback(onFrame);
        };
        video.addEventListener('ended', () => finish(), { once: true });
        setTimeout(() => finish(new Error('SCAN_TIMEOUT')), 30000);
        arm();
        video.requestVideoFrameCallback(onFrame);
        video.play().catch(finish);
      });
      video.playbackRate = 1;
      dbg('seq done n=' + frames.length + '/' + total);
      if (frames.length >= Math.max(10, total * 0.5)) return frames;
    } catch (e) {
      dbg('seq error ' + (e && e.message));
      if (e && e.message === 'CANCELLED') throw e;
      try { video.pause(); } catch (e2) { /* ignore */ }
      video.playbackRate = 1;
      frames.length = 0;
    }
  }
  dbg('seek-fallback n=' + frames.length);
  // フォールバック: シーク方式
  for (let i = 0; i < total; i++) {
    if (opts.isCancelled && opts.isCancelled()) throw new Error('CANCELLED');
    const presented = await seekPresentedFrame(
      video, Math.min(duration - 0.001, i * stepSec), 400);
    // 提示直後に取り込む（待つと次のフレームに進んで時刻とずれる）。
    // 同じ提示時刻の重複は差分追跡を壊すので捨てる。
    if (!frames.length || presented > frames[frames.length - 1].t + 0.01) {
      grab(presented);
    }
    dbg('seek ' + i + '/' + total);
    if (opts.onProgress) opts.onProgress(i + 1, total);
    if (i % 10 === 0) await yieldPaint();
  }
  return frames;
}

/* Web版にはサーバーがないため常に null（ローカル版で実装） */
export const IS_LOCAL = false;
export async function detectBallByServer() { return null; }
