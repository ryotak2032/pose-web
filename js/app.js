/* =====================================================================
 * app.js — UI配線と解析パイプライン
 *
 * 流れ: 動画読み込み → 自動判定（ボール・蹴る足・角度・fps・方向）
 *       → 解析前の確認画面で人間が修正 → 骨格推定（pose.js）
 *       → 計測行（metrics.js） → 動作区間・方向確定
 *       → 分析（analysis.js） → 描画（render.js）
 *
 * 動画ドロップは種目共通: スプリント／キックを切り替えても
 * ドロップゾーンは切り替わらず、選択した動画も残る。
 * 設定項目は解析前の確認画面に集約し、自動判定の結果を
 * その場で直せるようにする。種目のデフォルトはキック。
 * ===================================================================== */
import { APP, KICK, parseModeParam, analysisProgressPct } from './config.js';
import { loadLandmarker, loadVideoFile, processVideo, captureFrame, yieldPaint, qualityCheck, assessQuality, isBlackFrame, waitPresentedFrame, scanGrayFrames, detectBallByServer, IS_LOCAL } from './pose.js';
import { buildRows, directionFromHipFull, directionFromSegments, fullLandmarks } from './metrics.js';
import { movingSegments, analyzeSprint, classifyCameraAngle, estimateKickingFoot, analyzeKick, appendHistory, previousSameSide } from './analysis.js';
import { detectBall, detectBallByMotion, isPlausibleBall, BALL_CONF_OK } from './ball.js';
import { renderSummary, renderNotes, renderEvents, rowsToCsv } from './render.js';
import { detectFpsFromFile, snapFps, effectiveSampleFps, sampleFpsFor } from './fps.js';
import { drawReportPages, canvasesToPdfBlob, pdfFilename } from './pdf.js';
import { buildNotionText } from './notion_copy.js';
import { prepareExportData, exportVideo, isExportSupported, buildRealtimeTimeline, buildEventTimeline, UNSUPPORTED_MSG } from './video_export.js';

const $ = (id) => document.getElementById(id);
const video = $('src');
const HISTORY_KEY = 'pose-web-kick-history-v1';
const HEIGHT_KEY = 'pose-web-height-cm';

/* 種目別リンク: ?mode=sprint|kick で初期種目を指定できる（旧 ?mode=shoot もキック）。
 * 種目を切り替えるとURLも追随する（history.replaceState、再読み込みなし）。 */
let mode = parseModeParam(window.location.search);
let angle = 'side';
let cancelled = false;
let lastRows = null;
let objectUrl = null;
let selectedFile = null;    // 選択中の動画（種目を切り替えても残る）
let videoLoaded = false;
let ballPos = null;         // {x,y,r,source} 正規化座標。タップが常に優先
let ballMotionTime = null;  // 逆算検出によるボール動き出し時刻（インパクトの手がかり）
let ballDirectMs = null;    // ボール直接追跡による速度（m/s、ボール径スケール）
let ballDepthSuspected = false; // 奥行き・魚眼が疑われる（速度は参考値・幅広め）
let lastExport = null;      // { data, result } 動画ダウンロード用
let exportCancelled = false;
let exporting = false;
let running = false;
let fpsManual = false;      // 撮影fpsを手で選んだら自動判定で上書きしない
let angleManual = false;    // 撮影角度を手で選んだら自動判定で上書きしない
let playbackFps = null;     // 動画ファイルの再生fps（コンテナから判定）
let checkPreparedKey = null; // 自動判定済みの「ファイル+種目」（確認画面の再表示用）
let checkQualityKey = null;  // 撮影条件の警告を確認画面で表示済みのキー
let autoDetecting = false;   // 自動判定中（タップ・スキップは途中で使える）
let checkCancelled = false;  // 確認画面を確定/スキップして自動判定を打ち切った
const generatedVideos = {}; // kind -> { blob, url, filename }

function setStatus(msg, isErr = false) {
  const el = $('status');
  el.textContent = msg;
  el.className = isErr ? 'err' : '';
}
/* ---------- 解析の進捗表示 ----------
 * 段階（準備→骨格推定→集計）と全体%を常に見せる。骨格推定の%は
 * 動画全体のフレーム数に対する処理済み割合を 5–95% の帯に割り当てる
 * （config.js の PROGRESS_STAGES）。準備段階は所要時間が読めないため
 * %を出さず不定形アニメーションにする。 */
let lastProgressPaint = 0;
function showProgressStage(stageLabel, pct, detail) {
  $('progress-wrap').style.display = 'block';
  $('progress-stage').textContent = stageLabel;
  const track = $('progress-track');
  if (pct === null) {
    track.classList.add('indeterminate');
    track.removeAttribute('aria-valuenow');
    $('progress-pct').textContent = '';
  } else {
    track.classList.remove('indeterminate');
    $('progress-bar').style.width = pct + '%';
    track.setAttribute('aria-valuenow', String(pct));
    $('progress-pct').textContent = pct + '%';
  }
  $('progress-text').textContent = detail || '';
}
function setProgress(done, total, detected) {
  const now = performance.now();
  // DOM更新は約100ms間隔に間引く（最終フレームは必ず出す）
  if (done < total && now - lastProgressPaint < 100) return;
  lastProgressPaint = now;
  const pct = analysisProgressPct('pose', total ? done / total : 0);
  showProgressStage('解析中…', pct,
    `骨格推定 ${done} / ${total} フレーム（人物を検出 ${detected}）`);
}
function hideProgress() { $('progress-wrap').style.display = 'none'; }
/* 解析中は種目・fps等の選択と再実行を止める（中止ボタンだけ有効） */
function setControlsEnabled(on) {
  document.querySelectorAll('input[name="mode"], input[name="fps"], input[name="angle"], input[name="side"], input[name="direction"]')
    .forEach((r) => { r.disabled = !on; });
  $('height-input').disabled = !on;
  $('ball-confirm').disabled = !on;
  $('ball-skip').disabled = !on;
}

function refreshRunUi() {
  // 確認画面が出ている間は、そちらの「この内容で解析する」が入口。
  // 確認画面を閉じた後はこのボタンで開き直せる。
  const checkVisible = !$('ball-panel').classList.contains('hidden');
  $('run-btn').classList.toggle('hidden', !selectedFile || checkVisible);
  $('run-btn').disabled = running;
  $('run-btn').textContent = running ? '解析中…' : '解析前の確認へ';
  $('run-note').textContent = selectedFile
    ? `選択中の動画：${selectedFile.name}（種目を切り替えても残ります）`
    : '';
}

$('app-version').textContent = `v${APP.version}`;

function setMode(m, updateUrl = true) {
  mode = m;
  document.querySelectorAll('input[name="mode"]').forEach((r) => { r.checked = r.value === m; });
  // ドロップゾーンは共通のまま。キック補助表示と確認画面の項目を切り替える。
  $('kick-settings').classList.toggle('hidden', m !== 'kick');
  syncCheckItems();
  document.title = m === 'kick'
    ? 'Sprint & Kick Form Analyzer｜キックのフォーム分析'
    : 'Sprint & Kick Form Analyzer｜スプリントのフォーム分析';
  if (updateUrl) {
    const url = new URL(window.location.href);
    url.searchParams.set('mode', m);
    window.history.replaceState(null, '', url);
  }
  refreshRunUi();
  // 種目を切り替えて動画が選択済みなら、その種目で自動判定し直して確認画面を出す
  if (selectedFile && videoLoaded && !running) prepareCheck();
}

/* 確認画面の項目を種目に合わせる（キック: ボール・蹴る足・角度・身長、
 * スプリント: 進行方向。撮影fpsは共通） */
function syncCheckItems() {
  const kick = mode === 'kick';
  for (const id of ['check-ball-item', 'check-side-item', 'check-angle-item', 'check-height-item']) {
    $(id).classList.toggle('hidden', !kick);
  }
  $('check-direction-item').classList.toggle('hidden', kick);
  $('ball-skip').classList.toggle('hidden', !kick);
  $('ball-overlay').style.cursor = kick ? 'crosshair' : 'default';
  $('ball-marker').classList.toggle('hidden', !kick || !ballPos);
}
document.querySelectorAll('input[name="mode"]').forEach((r) => {
  r.addEventListener('change', () => { if (r.checked) setMode(r.value); });
});
document.querySelectorAll('input[name="fps"]').forEach((r) => {
  r.addEventListener('change', () => { if (r.checked) fpsManual = true; });
});
document.querySelectorAll('input[name="angle"]').forEach((r) => {
  r.addEventListener('change', () => {
    if (r.checked) { angle = r.value; angleManual = true; }
  });
});
function selectedSideOverride() {
  const checked = document.querySelector('input[name="side"]:checked');
  return checked && checked.value ? checked.value : null;
}
function selectedDirectionOverride() {
  const checked = document.querySelector('input[name="direction"]:checked');
  return checked && checked.value ? parseInt(checked.value, 10) : null;
}
try {
  const savedHeight = localStorage.getItem(HEIGHT_KEY);
  if (savedHeight) $('height-input').value = savedHeight;
} catch (e) { /* 保存できない環境では無視 */ }
$('height-input').addEventListener('change', () => {
  try { localStorage.setItem(HEIGHT_KEY, $('height-input').value); } catch (e) { /* ignore */ }
});

const drop = $('drop');
const fileInput = $('file');
drop.addEventListener('click', () => fileInput.click());
drop.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
});
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  const f = e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) onFile(f);
});
fileInput.addEventListener('change', () => {
  if (fileInput.files[0]) onFile(fileInput.files[0]);
  fileInput.value = '';
});
$('cancel').addEventListener('click', () => { cancelled = true; });
$('again-btn').addEventListener('click', () => {
  $('result-card').classList.add('hidden');
  $('video-card').classList.add('hidden');
  $('events-card').classList.add('hidden');
  lastExport = null;
  clearGeneratedVideos();
  setDlStatus('');
  hideAllGenProgress();
  setStatus('');
  window.scrollTo({ top: 0, behavior: 'smooth' });
});
$('run-btn').addEventListener('click', () => {
  if (!selectedFile || running) return;
  prepareCheck();
});

async function onFile(file) {
  selectedFile = file;
  ballPos = null;
  ballMotionTime = null;
  ballDirectMs = null;
  ballDepthSuspected = false;
  videoLoaded = false;
  fpsManual = false; // 新しい動画では自動判定し直す
  angleManual = false;
  playbackFps = null;
  checkPreparedKey = null;
  checkQualityKey = null;
  // 確認画面の選択を初期状態に戻す（自動判定で上書きされる）
  document.querySelectorAll('input[name="side"]').forEach((r) => { r.checked = r.value === ''; });
  document.querySelectorAll('input[name="direction"]').forEach((r) => { r.checked = r.value === ''; });
  document.querySelectorAll('input[name="angle"]').forEach((r) => { r.checked = r.value === 'side'; });
  angle = 'side';
  for (const id of ['fps-note', 'angle-note', 'side-note', 'direction-note']) $(id).textContent = '';
  $('check-quality').classList.add('hidden');
  $('ball-panel').classList.add('hidden');
  const sel = $('selected-file');
  $('selected-file-name').textContent = `選択中：${file.name}`;
  sel.classList.remove('hidden');
  refreshRunUi();
  try {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = await loadVideoFile(video, file);
    videoLoaded = true;
  } catch (e) {
    setStatus((e && e.message) || '動画を読み込めませんでした。', true);
    return;
  }
  await autoDetectFps(file);
  // 読み込んだら自動判定して、解析前の確認画面を出す（両種目共通）
  prepareCheck();
}

/* 撮影fpsの自動判定: まずコンテナ（MP4/MOV）から正確に読み、
 * 読めなければ短い再生で推定する。手で選んだ後は上書きしない。
 * 分かるのは再生fpsで、スローモーションの撮影fpsとは違う場合がある。 */
async function autoDetectFps(file) {
  let detected = await detectFpsFromFile(file);
  let fps = detected ? detected.fps : null;
  if (!fps) fps = await estimateFpsByPlayback();
  if (fps) playbackFps = fps;
  if (!fps || fpsManual) return;
  const snapped = snapFps(fps);
  if (!snapped) return;
  document.querySelectorAll('input[name="fps"]').forEach((r) => {
    r.checked = parseInt(r.value, 10) === snapped;
  });
  const shown = Math.round(fps * 10) / 10;
  $('fps-note').textContent =
    `動画の再生fpsは約${shown}fpsです。撮影fpsとして${snapped}を選択しました。スローモーションで撮影した場合は、撮影時のfps（120/240など）を手で選んでください。`;
}

/* WebM等向け: 短く再生してフレーム間隔からfpsを推定する */
function estimateFpsByPlayback() {
  return new Promise((resolve) => {
    if (typeof video.requestVideoFrameCallback !== 'function') { resolve(null); return; }
    let first = null, last = null, frames = 0, done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { video.pause(); } catch (e) { /* ignore */ }
      if (first && last && frames > 5 && last.mediaTime > first.mediaTime) {
        resolve((last.presentedFrames - first.presentedFrames) / (last.mediaTime - first.mediaTime));
      } else resolve(null);
    };
    const cb = (now, meta) => {
      if (done) return;
      if (!first) first = meta;
      last = meta;
      frames++;
      if (meta.mediaTime - first.mediaTime >= 1.0) { finish(); return; }
      video.requestVideoFrameCallback(cb);
    };
    video.muted = true;
    video.currentTime = 0;
    video.requestVideoFrameCallback(cb);
    video.play().catch(() => finish());
    setTimeout(finish, 2500);
  });
}

/* ---------- ボール位置の確認（キックのみ） ----------
 * 表示は canvas ではなく <video> 要素そのものを使う。
 * iPhone Safari + HEVC(mov) では video→canvas の drawImage が
 * 真っ黒になることがあるが（2026-12-12 実機で再発）、video要素の
 * 表示自体は問題ないため。タップは重ねたオーバーレイで受け、
 * 正規化座標に変換する。自動検出だけ canvas 経由で短時間試し、
 * 取れなければタップ指定に切り替える（待たせない）。 */
const ballVideo = $('ball-video');

function syncBallVideo() {
  if (objectUrl && ballVideo.dataset.src !== objectUrl) {
    ballVideo.dataset.src = objectUrl;
    ballVideo.src = objectUrl;
  }
  if (video.videoWidth && video.videoHeight) {
    $('ball-stage').style.aspectRatio = `${video.videoWidth} / ${video.videoHeight}`;
  }
}

function pauseBallVideo() {
  try { ballVideo.pause(); } catch (e) { /* ignore */ }
}

/* ボール確認用videoを目標時刻へ。seekedが来なくても必ず戻る
 * （「用意しています…」で固まらないための上限つき）。 */
function seekBallVideo(t) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      ballVideo.removeEventListener('seeked', finish);
      resolve();
    };
    ballVideo.addEventListener('seeked', finish);
    try {
      ballVideo.pause();
      ballVideo.currentTime = t;
    } catch (e) { finish(); return; }
    setTimeout(finish, 900);
  });
}

function updateBallMarker() {
  const marker = $('ball-marker');
  if (!ballPos) { marker.classList.add('hidden'); return; }
  marker.classList.remove('hidden');
  marker.style.left = (ballPos.x * 100) + '%';
  marker.style.top = (ballPos.y * 100) + '%';
  // 直径はステージ幅に対する割合（r は幅比）。小さすぎる場合は下限を置く
  marker.style.width = `max(30px, ${Math.max(0.02, ballPos.r || 0.03) * 200}%)`;
}

/* 自動検出用の1枚取得（短時間だけ試す）。
 * 黒ければ null を返してタップ指定へ回す。再試行で待たせない。 */
async function grabBallDetectImage() {
  const vw = ballVideo.videoWidth, vh = ballVideo.videoHeight;
  if (!vw || !vh) return null;
  const scale = Math.min(1, 960 / vw);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(vw * scale);
  canvas.height = Math.round(vh * scale);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(ballVideo, 0, 0, canvas.width, canvas.height);
  if (isBlackFrame(canvas)) return null;
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

let checkPreparingFor = null;
function checkKey() {
  return selectedFile ? `${fileKeyOf(selectedFile)}:${mode}` : null;
}

/* 硬い上限つきで待つ。超えたら TIMEOUT を投げてタップ指定へ回す
 * （「探しています…」のまま固まる状態を作らない）。 */
function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(
      () => reject(new Error('TIMEOUT')), ms)),
  ]);
}


/* 角度判定の診断表示（スクリーンショットで原因が分かるように小さい文字で） */
function angleDiagText(auto) {
  if (!auto || !auto.diag) return '';
  const d = auto.diag;
  return `（判定根拠: 肩の開き ${d.shP15}〜${d.shMed}`
    + (d.hipP15 !== null ? ` / 腰の開き ${d.hipP15}〜${d.hipMed}` : '')
    + ` / 動作中${d.activeN}フレーム）`;
}

/* 解析前の確認画面。動画を読み込んだら自動判定（ボール位置・蹴る足・
 * 撮影角度・撮影fps・進行方向）を一通り行い、結果を1画面に並べて
 * 人間が間違いを直してから「この内容で解析する」で本解析に入る
 * （2026-12-12 ユーザー決定）。 */
async function prepareCheck() {
  if (!videoLoaded || running || !selectedFile) return;
  const key = checkKey();
  syncCheckItems();
  $('ball-panel').classList.remove('hidden');
  refreshRunUi();
  if (checkPreparedKey === key) {
    // 自動判定済みなら結果をそのまま再表示する
    updateBallMarker();
    $('ball-panel').scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }
  if (checkPreparingFor === key) return; // 二重実行防止
  checkPreparingFor = key;
  autoDetecting = true;
  checkCancelled = false;
  // 自動判定中でもタップ指定・スキップは使える（固まって見せない）
  $('ball-confirm').disabled = false;
  $('ball-confirm').textContent = 'この内容で解析する';
  $('ball-skip').disabled = false;
  $('check-status').textContent = '自動判定しています…';
  if (mode === 'kick') $('ball-status').textContent = '自動判定しています…';
  $('side-note').textContent = '自動判定しています…';
  $('angle-note').textContent = '自動判定しています…';
  $('direction-note').textContent = '自動判定しています…';
  syncBallVideo();
  updateBallMarker();
  const frac = parseInt($('ball-frame').value, 10) / 100;
  await showBallFrame(frac, mode === 'kick');
  $('ball-panel').scrollIntoView({ behavior: 'smooth', block: 'center' });
  const fileAtStart = selectedFile;
  const modeAtStart = mode;
  const stillCurrent = () => !checkCancelled
    && fileAtStart === selectedFile && modeAtStart === mode;
  try {
    if (mode === 'kick' && IS_LOCAL) {
      // ローカル版はサーバー側で人物マスクつき検出を行う
      await autoDetectBall(stillCurrent, null);
      if (!stillCurrent()) return;
      await autoDetectPose(stillCurrent);
    } else if (mode === 'kick') {
      // Web版は人物領域マスクのため粗い骨格推定を先に行い、
      // その外接矩形で人物を消してからボールを逆算する
      const poseData = await autoDetectPose(stillCurrent, { deferSide: true });
      if (!stillCurrent()) return;
      await autoDetectBall(stillCurrent,
        poseData ? poseData.personBoxes : null);
      if (!stillCurrent()) return;
      if (poseData) finalizeSide(poseData);
    } else {
      await autoDetectPose(stillCurrent);
    }
    if (!stillCurrent()) return;
    checkPreparedKey = key;
    $('check-status').textContent =
      '自動判定が終わりました。間違いがあれば直して、「この内容で解析する」を押してください。';
  } catch (e) {
    if (!stillCurrent()) return;
    $('check-status').textContent =
      '自動判定の一部ができませんでした。項目を確認して、「この内容で解析する」を押してください。';
  } finally {
    if (checkPreparingFor === key) checkPreparingFor = null;
    autoDetecting = false;
    $('ball-confirm').disabled = false;
    $('ball-confirm').textContent = 'この内容で解析する';
    $('ball-skip').disabled = false;
  }
}

/* ボール位置の自動判定（キックのみ）。
 * 逆算検出: 静止していたボールが動き出す変化から位置と時刻を特定する。
 * 背景のボール置き場のような静止物を拾わないため、静止画検出より優先する
 * （タップ指定だけは常に優先）。ボールは5号球（直径22cm）固定。 */
async function autoDetectBall(stillCurrent, personBoxes) {
  if (ballPos && ballPos.source === 'tap') return;
  const token = ballFrameToken;
  const startedAt = Date.now();
  const progressTimer = setInterval(() => {
    if (!stillCurrent() || token !== ballFrameToken) return;
    if (ballPos && ballPos.source === 'tap') return;
    const sec = Math.round((Date.now() - startedAt) / 1000);
    $('ball-status').textContent =
      `ボールの動きから位置を探しています…（${sec}秒）見つからない場合は画面のボールをタップしてください。`;
  }, 1000);
  try {
    $('ball-status').textContent = 'ボールの動きから位置を探しています…';
    // ローカル版はサーバー側の正確なフレームで検出する（Web版は null）。
    // 硬い上限: ローカル20秒 / Web15秒。超えたらタップ指定へ回す。
    let motion = await withTimeout(
      detectBallByServer(KICK.speed.ballDiameterCm, (done, total) => {
        if (total > 0 && stillCurrent() && token === ballFrameToken
          && !(ballPos && ballPos.source === 'tap')) {
          $('ball-status').textContent =
            `ボールの動きから位置を探しています…（${Math.min(99, Math.round(done / total * 100))}%）`;
        }
      }), 20000).catch(() => null);
    if (!stillCurrent() || token !== ballFrameToken) return;
    if (ballPos && ballPos.source === 'tap') return;
    if (!motion && !IS_LOCAL) {
      const gray = await withTimeout(scanGrayFrames(ballVideo, {
        onProgress: (done, total) => {
          if (total > 0 && stillCurrent() && token === ballFrameToken
            && !(ballPos && ballPos.source === 'tap')) {
            $('ball-status').textContent =
              `ボールの動きから位置を探しています…（${Math.min(99, Math.round(done / total * 100))}%）`;
          }
        },
      }), 28000);
      if (!stillCurrent() || token !== ballFrameToken) return;
      if (ballPos && ballPos.source === 'tap') return;
      const statics = ballPos ? [{ x: ballPos.x, y: ballPos.y }] : [];
      motion = detectBallByMotion(gray, {
        staticCandidates: statics, ballDiameterCm: KICK.speed.ballDiameterCm,
        personBoxes: personBoxes || undefined,
      });
    }
    if (motion && !isPlausibleBall(motion)) motion = null;
    if (motion) {
      ballPos = { x: motion.x, y: motion.y, r: motion.r, source: motion.source || 'motion' };
      ballMotionTime = motion.tMotion;
      ballDirectMs = motion.ballSpeedMs;
      ballDepthSuspected = !!motion.depthSuspected;
      $('ball-status').textContent =
        '自動で見つけました（丸の位置）。違う場合は画面のボールをタップしてください。'
        + `（検出の信頼度 ${motion.confidence} / 追跡${motion.trackFrames}フレーム）`;
      updateBallMarker();
      // 動き出す直前のフレームを表示して確認しやすくする
      const dur = ballVideo.duration || video.duration;
      if (dur > 0) {
        const fracM = Math.max(0, Math.min(1, (motion.tMotion - 0.15) / dur));
        $('ball-frame').value = String(Math.round(fracM * 100));
        await showBallFrame(fracM, false);
      }
    } else if (!ballPos) {
      $('ball-status').textContent =
        '自動で特定できませんでした。画面のボールをタップしてください。見つけにくい場合は表示フレームのスライダーを動かしてください。';
    } else if (ballPos.source !== 'tap') {
      $('ball-status').textContent =
        '候補の位置です（丸の位置）。違う場合は画面のボールをタップしてください。';
    }
  } catch (e) {
    // 逆算検出に失敗・時間切れでもタップ指定で続行できる
    if (stillCurrent() && !(ballPos && ballPos.source === 'tap')) {
      $('ball-status').textContent = ballPos
        ? '候補の位置です（丸の位置）。違う場合は画面のボールをタップしてください。'
        : '自動で特定できませんでした。画面のボールをタップしてください。見つけにくい場合は表示フレームのスライダーを動かしてください。';
    }
  } finally {
    clearInterval(progressTimer);
  }
}

/* 人物の自動判定: 粗いサンプリング（10fps）で骨格を推定し、
 * 蹴る足・撮影角度（キック）／進行方向（スプリント）と
 * 撮影条件の警告を確認画面に出す。本解析は確認後に改めて行う。 */
async function autoDetectPose(stillCurrent, opts = {}) {
  const CHECK_FPS = 10;
  try {
    const landmarker = await loadLandmarker((msg) => {
      $('check-status').textContent = '自動判定しています…（' + msg + '）';
    }, mode === 'kick' ? 3 : 1);
    if (!stillCurrent()) return;
    const { frames, width, height, detected } = await processVideo(video, landmarker, {
      stepSec: 1 / CHECK_FPS,
      sequential: mode !== 'kick',
      preferPoint: mode === 'kick' && ballPos ? { x: ballPos.x, y: ballPos.y } : null,
      onProgress: (done, total) => {
        $('check-status').textContent =
          `自動判定しています…（人物の動きを確認中 ${done} / ${total}）`;
      },
      isCancelled: () => !stillCurrent(),
    });
    if (!stillCurrent()) return null;
    // 人物領域マスク用の外接矩形（Web版のボール逆算で使う）
    const personBoxes = [];
    for (const fr of frames) {
      if (!fr.lm) continue;
      const xs = [], ys = [];
      for (const pt of Object.values(fr.lm)) {
        xs.push((fr.crop.x0 + pt.x * fr.crop.box) / width);
        ys.push((fr.crop.y0 + pt.y * fr.crop.box) / height);
      }
      personBoxes.push({
        t: typeof fr.tActual === 'number' ? fr.tActual : fr.t,
        x0: Math.min(...xs), y0: Math.min(...ys),
        x1: Math.max(...xs), y1: Math.max(...ys),
      });
    }
    // 撮影条件の警告（本解析前の品質確認を確認画面に前倒しする）
    const heights = [];
    for (const fr of frames) {
      if (!fr.lm) continue;
      const ys = Object.values(fr.lm).map((pt) => pt.y);
      heights.push((Math.max(...ys) - Math.min(...ys)) * fr.crop.box / height);
    }
    heights.sort((a, b) => a - b);
    const heightRatio = heights.length ? heights[Math.floor(heights.length * 0.75)] : null;
    const warnings = assessQuality({
      detectRate: frames.length ? detected / frames.length : 1, heightRatio,
    });
    checkQualityKey = checkKey();
    const qEl = $('check-quality');
    if (warnings.length) {
      qEl.innerHTML = warnings.map((w) => `<p>${w}</p>`).join('')
        + '<p>このまま解析することもできますが、撮り直すと数値の精度が上がります。</p>';
      qEl.classList.remove('hidden');
    } else {
      qEl.classList.add('hidden');
    }
    if (!detected) throw new Error('no person');
    const dir0 = directionFromHipFull(frames);
    const rows = buildRows(frames, dir0);
    // ボール自動検出の照合: 静止ボールは地面にあるはずなので、
    // 検出位置が両足首より大きく上（人物の胴体など）なら誤検出として
    // 捨て、タップ指定に回す（誤ったマーカーを「見つけました」と出さない）
    if (mode === 'kick' && ballPos && ballPos.source !== 'tap') {
      const ankleYs = [];
      for (const r of rows) {
        for (const side of ['left', 'right']) {
          const y = r[side + '_ankle_full_y'];
          if (typeof y === 'number' && isFinite(y)) ankleYs.push(y);
        }
      }
      const legVals = rows.map((r) => r.leg_full_px).filter((v) => isFinite(v) && v > 0);
      if (ankleYs.length >= 8 && legVals.length) {
        ankleYs.sort((a, b) => a - b);
        legVals.sort((a, b) => a - b);
        const groundY = ankleYs[Math.floor(ankleYs.length * 0.75)];
        const legPx = legVals[Math.floor(legVals.length / 2)];
        if (ballPos.y * height < groundY - legPx * 0.35) {
          ballPos = null;
          ballMotionTime = null;
          ballDirectMs = null;
          ballDepthSuspected = false;
          updateBallMarker();
          $('ball-status').textContent =
            '自動で特定できませんでした。画面のボールをタップしてください。見つけにくい場合は表示フレームのスライダーを動かしてください。';
        }
      }
    }
    const segments = movingSegments(rows, CHECK_FPS);
    const direction = directionFromSegments(rows, segments);
    if (mode === 'sprint') {
      document.querySelectorAll('input[name="direction"]').forEach((r) => {
        r.checked = r.value === String(direction);
      });
      $('direction-note').textContent =
        `自動判定：${direction > 0 ? '右向き' : '左向き'}。違う場合は選び直してください`;
      return { rows, width, height, personBoxes };
    }
    // 撮影角度
    if (!angleManual) {
      const auto = classifyCameraAngle(rows);
      if (auto && auto.angle) {
        angle = auto.angle;
        document.querySelectorAll('input[name="angle"]').forEach((r) => {
          r.checked = r.value === angle;
        });
        const label = { side: '真横', diag: '斜め後ろ', rear: '真後ろ' }[angle];
        $('angle-note').textContent =
          `自動判定：${label}。違う場合は選び直してください${angleDiagText(auto)}`;
      } else {
        $('angle-note').textContent =
          `自動判定できませんでした。手で選んでください${angleDiagText(auto)}`;
      }
    } else {
      $('angle-note').textContent = '手で選択中です';
    }
    if (opts.deferSide) return { rows, width, height, personBoxes };
    finalizeSide({ rows, width, height });
    return { rows, width, height, personBoxes };
  } catch (e) {
    if (!stillCurrent()) return null;
    // 人物判定に失敗しても、確認画面の手動選択で解析は続けられる
    if (mode === 'kick') {
      if ($('angle-note').textContent.includes('自動判定しています')) {
        $('angle-note').textContent = '自動判定できませんでした。手で選んでください';
      }
      if ($('side-note').textContent.includes('自動判定しています')) {
        $('side-note').textContent =
          '自動判定できませんでした。「自動で判定」のまま解析時に決めるか、手で選んでください';
      }
    } else if ($('direction-note').textContent.includes('自動判定しています')) {
      $('direction-note').textContent =
        '自動判定できませんでした。「自動で判定」のまま解析時に決めるか、手で選んでください';
    }
    return null;
  }
}

/* 蹴る足の自動判定（ボール位置が分かってから行うと精度が上がる） */
function finalizeSide({ rows, width, height }) {
    const CHECK_FPS = 10;
    if (!selectedSideOverride()) {
      const est = estimateKickingFoot(rows, {
        fpsSample: CHECK_FPS, ball: ballPos, ballMotionTime,
        videoW: width, videoH: height,
      });
      if (est) {
        document.querySelectorAll('input[name="side"]').forEach((r) => {
          r.checked = r.value === est.side;
        });
        $('side-note').textContent =
          `自動判定：${est.side === 'right' ? '右足' : '左足'}。違う場合は選び直してください`;
      } else {
        $('side-note').textContent =
          '自動判定できませんでした。「自動で判定」のまま解析時に決めるか、手で選んでください';
      }
    } else {
      $('side-note').textContent = '手で選択中です';
    }
}

let ballFrameToken = 0;
async function showBallFrame(frac, autoDetect) {
  const token = ++ballFrameToken;
  syncBallVideo();
  const dur = (isFinite(ballVideo.duration) && ballVideo.duration > 0)
    ? ballVideo.duration : video.duration;
  if (!dur || !isFinite(dur)) return;
  const t = Math.max(0, Math.min(dur - 0.001, dur * frac));
  await seekBallVideo(t);
  if (token !== ballFrameToken) return;
  // フレーム提示を少しだけ待つ（来なくても表示は続ける）
  await waitPresentedFrame(ballVideo, 350);
  if (token !== ballFrameToken) return;
  updateBallMarker();
  if (!autoDetect || (ballPos && ballPos.source === 'tap')) return;
  // 自動検出は上限つきで試す。取れなければタップ案内のままにする
  const img = await Promise.race([
    grabBallDetectImage(),
    new Promise((r) => setTimeout(() => r(null), 1200)),
  ]);
  if (token !== ballFrameToken || (ballPos && ballPos.source === 'tap')) return;
  let found = img ? detectBall(img) : null;
  // 画面下端・上部の候補はボールが抜けた跡などの誤検出が多い
  if (found && (found.y > 0.92 || found.y < 0.3)) found = null;
  if (found && found.confidence >= BALL_CONF_OK) {
    ballPos = { ...found, source: 'auto' };
    $('ball-status').textContent = '自動で見つけました（丸の位置）。違う場合は画面のボールをタップしてください。';
  } else if (found) {
    // 信頼度が低い候補はマーカーを出さない（間違った丸が一番困る）
    if (!ballPos) {
      $('ball-status').textContent = '自動で特定できませんでした。画面のボールをタップしてください。見つけにくい場合は表示フレームのスライダーを動かしてください。';
    }
  } else {
    if (!ballPos) {
      $('ball-status').textContent = '自動で特定できませんでした。画面のボールをタップしてください。見つけにくい場合は表示フレームのスライダーを動かしてください。';
    }
  }
  updateBallMarker();
}

$('ball-overlay').addEventListener('click', (e) => {
  if (mode !== 'kick') return; // スプリントではタップ指定なし
  const rect = $('ball-overlay').getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
  ballPos = { x, y, r: ballPos ? ballPos.r : 0.03, source: 'tap' };
  $('ball-status').textContent = 'タップで指定しました。';
  updateBallMarker();
});
$('ball-frame').addEventListener('input', () => {
  showBallFrame(parseInt($('ball-frame').value, 10) / 100, false);
});
/* 確認画面で確定した内容を本解析の入力にする。
 * 確認済みの撮影角度・撮影fpsは、本解析側の自動判定で上書きしない。 */
function confirmCheck() {
  angleManual = true;
  fpsManual = true;
  pauseBallVideo();
  $('ball-panel').classList.add('hidden');
  refreshRunUi();
  runAnalysis();
}
$('ball-confirm').addEventListener('click', () => {
  if (mode === 'kick' && !ballPos) {
    $('ball-status').textContent = autoDetecting
      ? '自動判定中です。画面のボールをタップするか、「ボール位置なしで解析する」を選んでください。'
      : 'まず画面のボールをタップするか、「ボール位置なしで解析する」を選んでください。';
    return;
  }
  checkCancelled = true; // 進行中の自動判定を打ち切る
  ballFrameToken++;
  confirmCheck();
});
$('ball-skip').addEventListener('click', () => {
  checkCancelled = true;
  ballFrameToken++;
  ballPos = null;
  ballMotionTime = null;
  ballDirectMs = null;
  ballDepthSuspected = false;
  confirmCheck();
});

/* ---------- 履歴（キックの前回比） ---------- */
function loadHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch (e) { return []; }
}
function saveHistory(list) {
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(list)); } catch (e) { /* ignore */ }
}
function fileKeyOf(file) {
  return file ? `${file.name}:${file.size}:${file.lastModified || 0}` : null;
}

/* Blob をファイルとしてダウンロードさせる。 */
function downloadBlob(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

/* 解析結果PDF（端末内生成。場面カードの画像を等倍で使う） */
$('pdf-btn').addEventListener('click', async () => {
  if (!lastExport || !lastExport.result) return;
  const btn = $('pdf-btn');
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'PDFを作成中…';
  try {
    await yieldPaint();
    const now = new Date();
    const dateText = `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 `
      + `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    // PDFの場面画像は場面カードと同じ画角を、切り取らず等倍で貼る
    // （2026-12-12 ユーザー指摘「PDFの画像が拡大しすぎてる。等倍でいい」。
    // pdf.js 側で cover 切り取りをやめ、縦横比のまま描く）
    const eventImages = [...document.querySelectorAll('#events .ev canvas')];
    const pages = drawReportPages({
      mode: lastExport.mode, result: lastExport.result, eventImages, dateText,
    });
    const blob = await canvasesToPdfBlob(pages);
    downloadBlob(blob, pdfFilename(lastExport.mode, now));
    btn.textContent = 'PDFを保存しました';
  } catch (e) {
    console.error('PDF generation failed', e);
    btn.textContent = 'PDFの作成に失敗しました';
  } finally {
    setTimeout(() => { btn.disabled = false; btn.textContent = orig; }, 2000);
  }
});

/* 品質確認の警告を表示し、このまま進むか聞く */
function askQualityProceed(warnings) {
  return new Promise((resolve) => {
    const panel = $('quality-panel');
    $('quality-warnings').innerHTML =
      warnings.map((w) => `<p>${w}</p>`).join('');
    panel.classList.remove('hidden');
    panel.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const done = (v) => {
      panel.classList.add('hidden');
      $('quality-proceed').onclick = null;
      $('quality-cancel').onclick = null;
      resolve(v);
    };
    $('quality-proceed').onclick = () => done(true);
    $('quality-cancel').onclick = () => done(false);
  });
}

/* 選択中の動画を削除（×ボタン、確認あり） */
$('clear-file').addEventListener('click', (e) => {
  e.stopPropagation();
  if (running || !selectedFile) return;
  if (!window.confirm(`選択中の動画「${selectedFile.name}」を削除しますか？`)) return;
  selectedFile = null;
  ballPos = null;
  ballMotionTime = null;
  ballDirectMs = null;
  ballDepthSuspected = false;
  videoLoaded = false;
  checkPreparedKey = null;
  checkQualityKey = null;
  lastExport = null;
  clearGeneratedVideos();
  if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = null; }
  video.removeAttribute('src');
  try { $('ball-video').pause(); } catch (e) { /* ignore */ }
  $('ball-video').removeAttribute('src');
  delete $('ball-video').dataset.src;
  $('selected-file').classList.add('hidden');
  $('ball-panel').classList.add('hidden');
  $('result-card').classList.add('hidden');
  $('video-card').classList.add('hidden');
  $('events-card').classList.add('hidden');
  $('fps-note').textContent = '';
  setStatus('動画を削除しました。別の動画を入れてください。');
  refreshRunUi();
});

/* キック履歴の削除（確認あり） */
function refreshHistoryUi() {
  const n = loadHistory().length;
  $('history-note').textContent = n
    ? `この端末に${n}件の記録があります（前回比に使います）`
    : 'この端末に記録はありません';
  $('history-delete').disabled = n === 0;
}
$('history-delete').addEventListener('click', () => {
  const n = loadHistory().length;
  if (!n) return;
  if (!window.confirm(`キックの履歴${n}件を削除しますか？前回比がリセットされます。`)) return;
  try { localStorage.removeItem(HISTORY_KEY); } catch (e) { /* ignore */ }
  refreshHistoryUi();
  setStatus('キックの履歴を削除しました。');
});

/* Notion「解析記録_DB」に貼れる形でコピー */
$('notion-btn').addEventListener('click', async () => {
  if (!lastExport || !lastExport.result) return;
  const btn = $('notion-btn');
  const orig = btn.textContent;
  const text = buildNotionText({
    mode: lastExport.mode,
    result: lastExport.result,
    fileName: selectedFile ? selectedFile.name : '',
  });
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = 'コピーしました（Notionに貼ってください）';
  } catch (e) {
    // クリップボード不可の環境向けフォールバック
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let okCopy = false;
    try { okCopy = document.execCommand('copy'); } catch (e2) { okCopy = false; }
    ta.remove();
    btn.textContent = okCopy
      ? 'コピーしました（Notionに貼ってください）'
      : 'コピーできませんでした';
  }
  setTimeout(() => { btn.textContent = orig; }, 2500);
});

$('csv-btn').addEventListener('click', () => {
  if (!lastRows) return;
  downloadBlob(new Blob([rowsToCsv(lastRows)], { type: 'text/csv' }), 'pose_metrics.csv');
});

/* ---------- 動画（等速→イベント→骨格だけ。再生＋ダウンロード） ---------- */
const VIDEO_KINDS = [
  { kind: 'realtime', label: '等速動画' },
  { kind: 'event', label: 'イベント動画' },
  { kind: 'skeleton', label: '骨格だけ動画' },
];
function setDlStatus(msg, isErr = false) {
  const el = $('dl-status');
  el.textContent = msg;
  el.className = isErr ? 'err' : '';
}
/* 生成進捗は各動画カードの中に出す（自動生成でも手動でも同じ） */
let exportingKind = null;
let lastDlPaint = 0;
function setGenProgress(kind, frac) {
  const f = Math.max(0, Math.min(1, frac));
  const now = performance.now();
  if (f < 1 && now - lastDlPaint < 100) return;
  lastDlPaint = now;
  const pct = Math.round(f * 100);
  $('gen-progress-' + kind).classList.remove('hidden');
  $('gen-bar-' + kind).style.width = pct + '%';
  $('gen-pct-' + kind).textContent = pct + '%';
  $('gen-track-' + kind).setAttribute('aria-valuenow', String(pct));
}
function hideGenProgress(kind) {
  $('gen-progress-' + kind).classList.add('hidden');
}
function hideAllGenProgress() {
  for (const { kind } of VIDEO_KINDS) hideGenProgress(kind);
}
function clearGeneratedVideos() {
  for (const { kind } of VIDEO_KINDS) {
    const g = generatedVideos[kind];
    if (g && g.url) URL.revokeObjectURL(g.url);
    delete generatedVideos[kind];
    const preview = $('preview-' + kind);
    preview.removeAttribute('src');
    preview.load();
    preview.classList.add('hidden');
    $('gen-' + kind).textContent = '作って再生';
    $('dl-' + kind).disabled = true;
    hideGenProgress(kind);
  }
}
function setDlButtonsEnabled(on) {
  for (const { kind } of VIDEO_KINDS) {
    $('gen-' + kind).disabled = !on;
    $('dl-' + kind).disabled = !(on && generatedVideos[kind]);
  }
}
function refreshDownloadUi() {
  hideAllGenProgress();
  if (!lastExport) { setDlButtonsEnabled(false); return; }
  $('video-card').classList.remove('hidden');
  if (!isExportSupported()) {
    setDlButtonsEnabled(false);
    setDlStatus(UNSUPPORTED_MSG, true);
    return;
  }
  setDlButtonsEnabled(true);
  const rt = buildRealtimeTimeline(lastExport.data.segRanges);
  const ev = buildEventTimeline(lastExport.data.segRanges, lastExport.result.events, APP.videoExport.freezeSec);
  $('dl-realtime-note').textContent = `約${rt.total.toFixed(1)}秒`;
  $('dl-event-note').textContent = `約${Math.round(ev.total)}秒（場面${ev.included.length}件）`;
  $('dl-skeleton-note').textContent = `約${rt.total.toFixed(1)}秒`;
}
async function runExport(kind, { auto = false } = {}) {
  if (!lastExport || exporting) return false;
  exporting = true;
  exportingKind = kind;
  exportCancelled = false;
  setDlButtonsEnabled(false);
  if (!auto) setDlStatus('');
  const label = (VIDEO_KINDS.find((v) => v.kind === kind) || {}).label || '動画';
  $('gen-' + kind).textContent = '生成中…';
  lastDlPaint = 0;
  setGenProgress(kind, 0);
  if (!auto) {
    $('gen-progress-' + kind).scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  await yieldPaint();
  let ok = false;
  try {
    const out = await exportVideo({
      kind, video, data: lastExport.data, result: lastExport.result,
      onProgress: (f) => setGenProgress(kind, f),
      isCancelled: () => exportCancelled,
    });
    const old = generatedVideos[kind];
    if (old && old.url) URL.revokeObjectURL(old.url);
    const url = URL.createObjectURL(out.blob);
    generatedVideos[kind] = { blob: out.blob, url, filename: out.filename };
    const preview = $('preview-' + kind);
    preview.src = url;
    preview.classList.remove('hidden');
    $('gen-' + kind).textContent = '作り直す';
    setDlStatus(`${label}ができました。動画カードのプレビューで再生できます（${out.filename}、約${Math.round(out.durationSec)}秒）。`);
    if (!auto) preview.scrollIntoView({ behavior: 'smooth', block: 'center' });
    ok = true;
  } catch (e) {
    $('gen-' + kind).textContent = generatedVideos[kind] ? '作り直す' : '作って再生';
    if (e && e.message === 'CANCELLED') setDlStatus('動画の生成を中止しました。');
    else setDlStatus((e && e.message) || '動画の生成に失敗しました。', true);
  } finally {
    exporting = false;
    exportingKind = null;
    hideGenProgress(kind);
    setDlButtonsEnabled(!!lastExport && isExportSupported());
  }
  return ok;
}

/* 解析完了後の自動生成（2026-12-12 ユーザー決定）。
 * 結果表示を止めないよう、表示後に裏で順番に作る。
 * 優先順位: イベント動画 → 等速動画 → 骨格だけ動画。
 * 中止ボタン・新しい解析で止まる。 */
let autoGenToken = 0;
const AUTO_GEN_ORDER = ['event', 'realtime', 'skeleton'];
function stopAutoGenerate() {
  autoGenToken++;
  if (exporting) exportCancelled = true;
}
async function autoGenerateVideos() {
  if (!lastExport || !isExportSupported()) return;
  const token = ++autoGenToken;
  // 結果の描画とスクロールを先に済ませてから始める
  await new Promise((r) => setTimeout(r, 800));
  for (const kind of AUTO_GEN_ORDER) {
    if (token !== autoGenToken || !lastExport) return;
    if (generatedVideos[kind]) continue;
    // 手動生成が走っていたら終わるまで待つ
    while (exporting && token === autoGenToken) {
      await new Promise((r) => setTimeout(r, 300));
    }
    if (token !== autoGenToken || !lastExport) return;
    const ok = await runExport(kind, { auto: true });
    if (!ok) return; // 中止・失敗時は残りを作らない（手動で作れる）
  }
}
for (const { kind } of VIDEO_KINDS) {
  $('gen-' + kind).addEventListener('click', () => runExport(kind));
  $('dl-' + kind).addEventListener('click', () => {
    const g = generatedVideos[kind];
    if (g) downloadBlob(g.blob, g.filename);
  });
}
for (const { kind } of VIDEO_KINDS) {
  $('gen-cancel-' + kind).addEventListener('click', () => {
    if (exportingKind === kind) stopAutoGenerate();
  });
}

async function runAnalysis() {
  if (!selectedFile || running) return;
  running = true;
  cancelled = false;
  stopAutoGenerate();
  lastExport = null;
  clearGeneratedVideos();
  setDlStatus('');
  hideAllGenProgress();
  setStatus('');
  refreshRunUi();
  setControlsEnabled(false);
  $('result-card').classList.add('hidden');
  $('video-card').classList.add('hidden');
  $('events-card').classList.add('hidden');
  // 押した直後から進捗を見せ、進捗の場所までスクロールする
  // （スマホでは進捗が画面外にあり、固まったように見えるため）
  lastProgressPaint = 0;
  showProgressStage('準備中…', null, '動画を読み込んでいます…');
  $('progress-wrap').scrollIntoView({ behavior: 'smooth', block: 'center' });
  await yieldPaint();
  try {
    if (!videoLoaded) {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = await loadVideoFile(video, selectedFile);
      videoLoaded = true;
    }
    const landmarker = await loadLandmarker((s) => {
      showProgressStage('準備中…', null, s + '（初回は少し時間がかかります）');
    }, mode === 'kick' ? 3 : 1);
    // 品質確認: 確認画面で警告を表示済みなら聞き直さない。
    // 未表示の場合だけ、最初の数秒で検出率と人物の大きさを見て先に知らせる
    showProgressStage('準備中…', null, '撮影条件を確認しています…');
    await yieldPaint();
    const quality = (checkQualityKey && checkQualityKey === checkKey())
      ? { warnings: [] }
      : await qualityCheck(video, landmarker);
    if (quality.warnings.length && !cancelled) {
      hideProgress();
      const proceed = await askQualityProceed(quality.warnings);
      if (!proceed) {
        setStatus('解析をやめました。人物が大きく写る距離で、真横から撮り直してください。');
        return;
      }
      showProgressStage('解析中…', analysisProgressPct('pose', 0), '骨格推定を始めます…');
      $('progress-wrap').scrollIntoView({ behavior: 'smooth', block: 'center' });
    } else {
      showProgressStage('解析中…', analysisProgressPct('pose', 0), '骨格推定を始めます…');
    }
    await yieldPaint();
    // 120fps以上のスローモーションでは、キックのインパクト前後を
    // 逃さないようサンプリングを密にする（通常は30/秒）
    const fpsChecked0 = document.querySelector('input[name="fps"]:checked');
    const captureFps0 = fpsChecked0 ? (parseInt(fpsChecked0.value, 10) || 30) : 30;
    // 素材fpsを上限60まで尊重（60fps素材は60/秒。スプリントも同じ）
    const sampleFps = sampleFpsFor(captureFps0, playbackFps);
    const { frames, width, height, detected } = await processVideo(video, landmarker, {
      stepSec: 1 / sampleFps,
      // キックは短い映像で、インパクト時刻と速度の再現性が重要。
      // 順方向再生サンプリングは実行ごとに拾うフレームが変わって
      // 数値が大きくぶれるため、シーク方式に統一する（iOSと同経路）。
      sequential: mode !== 'kick',
      // 複数人が写る場合はボールに最も近い人物（キッカー）を追う
      preferPoint: mode === 'kick' && ballPos ? { x: ballPos.x, y: ballPos.y } : null,
      onProgress: setProgress,
      isCancelled: () => cancelled,
    });
    showProgressStage('集計中…', analysisProgressPct('summarize', 0.2),
      '数値を集計しています…');
    await yieldPaint();
    if (!detected) {
      throw new Error('人物を検出できませんでした。撮影を近づけるか、別の動画で試してください。');
    }
    const fpsChecked = document.querySelector('input[name="fps"]:checked');
    const captureFps = fpsChecked ? (parseInt(fpsChecked.value, 10) || 30) : 30;
    // 実時間のサンプリングレート。撮影fpsをそのまま使うと通常60/120fps
    // 動画で速度・ピッチが2〜4倍になる（2026-12-12 実映像で発覚）
    const fpsReal = effectiveSampleFps(sampleFps, captureFps, playbackFps);

    // 方向確定: 確認画面で選ばれていればそれを優先する。
    // なければ仮方向で計測 → 動作区間 → 本方向。変わったら計測し直す
    const dirOverride = selectedDirectionOverride();
    let direction = dirOverride || directionFromHipFull(frames);
    let rows = buildRows(frames, direction);
    let segments = movingSegments(rows, sampleFps);
    if (!dirOverride) {
      const dir2 = directionFromSegments(rows, segments);
      if (dir2 !== direction) {
        direction = dir2;
        rows = buildRows(frames, direction);
        segments = movingSegments(rows, sampleFps);
      }
    }
    lastRows = rows;

    if (mode === 'kick' && !angleManual) {
      const auto = classifyCameraAngle(rows);
      if (auto && auto.angle) {
        angle = auto.angle;
        document.querySelectorAll('input[name="angle"]').forEach((r) => {
          r.checked = r.value === angle;
        });
        const label = { side: '真横', diag: '斜め後ろ', rear: '真後ろ' }[angle];
        $('angle-note').textContent = `撮影角度を「${label}」と自動判定しました。違う場合は手で選んでください`;
      } else {
        $('angle-note').textContent = '撮影角度を自動判定できませんでした。手で選んでください';
      }
    }
    let result;
    if (mode === 'sprint') {
      if (!segments.length) {
        throw new Error('動いている部分が見つかりませんでした。走りの動きが入った範囲を切り取ってアップロードしてください。');
      }
      result = analyzeSprint(rows, segments, direction, sampleFps, fpsReal);
      result.modeLabel = 'スプリント';
    } else {
      const heightVal = parseFloat($('height-input').value);
      const heightProvided = isFinite(heightVal) && heightVal >= 100 && heightVal <= 220;
      const history = loadHistory();
      const fk = fileKeyOf(selectedFile);
      // 前回比は同じ側の前回記録と比べる（側は解析後に確定するため、両側分を渡す）
      result = analyzeKick(rows, sampleFps, fpsReal, {
        segments, direction, angle,
        heightCm: heightProvided ? heightVal : KICK.speed.defaultHeightCm,
        heightProvided,
        ball: ballPos ? { x: ballPos.x, y: ballPos.y, r: ballPos.r } : null,
        ballSource: ballPos ? ballPos.source : null,
        ballMotionTime,
        ballDirectMs,
        ballDepthSuspected,
        videoW: width, videoH: height,
        sideOverride: selectedSideOverride(),
        prevEntry: null,
      });
      // 側が確定したので、同じ側の前回記録で前回比を付け直す
      const prev = previousSameSide(history, result.historyEntry.side, fk);
      if (prev) {
        result = analyzeKick(rows, sampleFps, fpsReal, {
          segments, direction, angle,
          heightCm: heightProvided ? heightVal : KICK.speed.defaultHeightCm,
          heightProvided,
          ball: ballPos ? { x: ballPos.x, y: ballPos.y, r: ballPos.r } : null,
          ballSource: ballPos ? ballPos.source : null,
          ballMotionTime,
        ballDirectMs,
        ballDepthSuspected,
          videoW: width, videoH: height,
          sideOverride: selectedSideOverride(),
          prevEntry: prev,
        });
      }
      // 履歴に保存（同じ動画の再解析は置き換える）
      saveHistory(appendHistory(history, {
        date: new Date().toISOString(),
        fileKey: fk,
        side: result.historyEntry.side,
        angle: result.historyEntry.angle,
        metrics: result.historyEntry.metrics,
      }));
      refreshHistoryUi();
      segments = result.segments;
    }

    // 場面の時刻は、実際に推定したフレームの時刻に合わせる
    // （カード・PDF・イベント動画で人物と骨格を一致させるため）
    for (const ev of result.events || []) {
      const fr = frames[ev.index];
      if (fr && typeof fr.tActual === 'number') ev.timeS = fr.tActual;
    }

    // 結果描画
    renderSummary($('summary'), result, mode);
    $('cue').textContent = result.cue;
    $('cue-desc').textContent = result.cueDesc || '';
    renderNotes($('notes'), result.notes, result.guidance);
    $('result-card').classList.remove('hidden');

    $('events-card').classList.remove('hidden');
    showProgressStage('集計中…', analysisProgressPct('summarize', 0.6),
      '場面ごとの画像を用意しています…');
    await yieldPaint();
    await renderEvents($('events'), result.events, result.metricFn, async (index) => {
      const fr = frames[index];
      if (!fr || !fr.lm) return null;
      // 名目時刻ではなく、実際に推定したフレームの時刻で画像を取る
      // （でないと人物と骨格がずれる。2026-12-12 ユーザー指摘）
      const img = await captureFrame(video, fr.tActual ?? fr.t);
      return { img, lmFull: fullLandmarks(fr, width, height), ball: mode === 'kick' ? ballPos : null };
    });

    lastExport = {
      data: prepareExportData({
        frames, rows, segments, width, height,
        stepSec: 1 / sampleFps, duration: video.duration,
      }),
      result,
      mode,
      frames,
      width,
      height,
    };
    refreshDownloadUi();

    showProgressStage('完了', 100, '');
    await yieldPaint();
    hideProgress();
    setStatus(`完了しました（${frames.length}フレーム中 ${detected} フレームで人物を検出）。`);
    $('result-card').scrollIntoView({ behavior: 'smooth' });
    // イベント動画などを裏で自動生成（結果表示は止めない）
    autoGenerateVideos();
  } catch (e) {
    hideProgress();
    if (e && e.message === 'CANCELLED') setStatus('中止しました。');
    else setStatus((e && e.message) || 'エラーが発生しました。', true);
  } finally {
    running = false;
    setControlsEnabled(true);
    refreshRunUi();
  }
}

refreshDownloadUi();
refreshHistoryUi();
setMode(mode, false);
setStatus('動画を入れてください。読み込むと自動判定して、解析前に確認画面を出します。解析はこの端末の中だけで行われます。');
