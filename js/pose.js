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
import { LM_IDX, LM_NAMES, createCropTracker } from './metrics.js';

const TASKS_VISION_URL = new URL('../vendor/vision_bundle.mjs', import.meta.url).href;
const WASM_URL = new URL('../vendor/wasm', import.meta.url).href;
const MODEL_URL = new URL('../vendor/pose_landmarker_full.task', import.meta.url).href;

let landmarkerPromise = null;

export function loadLandmarker(onStatus) {
  if (!landmarkerPromise) {
    landmarkerPromise = (async () => {
      try {
        if (onStatus) onStatus('姿勢推定モデルを読み込んでいます…');
        const vision = await import(TASKS_VISION_URL);
        const fileset = await vision.FilesetResolver.forVisionTasks(WASM_URL);
        const base = {
          baseOptions: { modelAssetPath: MODEL_URL },
          runningMode: 'VIDEO',
          numPoses: 1,
          minPoseDetectionConfidence: 0.4,
          minPosePresenceConfidence: 0.4,
          minTrackingConfidence: 0.4,
        };
        try {
          return await vision.PoseLandmarker.createFromOptions(fileset, {
            ...base, baseOptions: { ...base.baseOptions, delegate: 'GPU' },
          });
        } catch (e) {
          if (onStatus) onStatus('GPUが使えないためCPUで実行します…');
          return await vision.PoseLandmarker.createFromOptions(fileset, {
            ...base, baseOptions: { ...base.baseOptions, delegate: 'CPU' },
          });
        }
      } catch (e) {
        landmarkerPromise = null; // 次回また試せるようにする
        throw new Error('姿勢推定モデルの読み込みに失敗しました。ページを再読み込みして、もう一度お試しください。');
      }
    })();
  }
  return landmarkerPromise;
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
 * frames[i] = { t, lm: {name:{x,y,vis}} | null, crop:{x0,y0,box} }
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

  for (let i = 0; i < total; i++) {
    if (isCancelled && isCancelled()) throw new Error('CANCELLED');
    const t = Math.min(duration - 0.001, i * stepSec);
    await seekTo(video, t);
    const crop = tracker.next();
    ctx.drawImage(video, crop.x0, crop.y0, crop.box, crop.box, 0, 0, 512, 512);
    let lm = null;
    try {
      const res = landmarker.detectForVideo(canvas, Math.round(i * stepSec * 1000));
      if (res && res.landmarks && res.landmarks[0]) {
        lm = {};
        for (const name of LM_NAMES) {
          const p = res.landmarks[0][LM_IDX[name]];
          lm[name] = { x: p.x, y: p.y, vis: p.visibility ?? 0 };
        }
        detected++;
      }
    } catch (e) {
      // 1フレームの失敗は未検出として続行する
      lm = null;
    }
    tracker.update(lm);
    frames.push({ t, lm, crop });
    if (onProgress && (i % 5 === 0 || i === total - 1)) onProgress(i + 1, total, detected);
  }
  return { frames, width: W, height: H, duration, detected };
}

/* 指定時刻のフレーム画像をキャンバスに描いて返す（キーフレーム用） */
export async function captureFrame(video, tSec) {
  await seekTo(video, Math.max(0, Math.min(video.duration - 0.001, tSec)));
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext('2d').drawImage(video, 0, 0);
  return canvas;
}
