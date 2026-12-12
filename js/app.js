/* =====================================================================
 * app.js — UI配線と解析パイプライン
 *
 * 流れ: 動画読み込み → 骨格推定（pose.js） → 計測行（metrics.js）
 *       → 動作区間・方向確定 → 分析（analysis.js） → 描画（render.js）
 *
 * 動画ドロップは種目共通: スプリント／キックを切り替えても
 * ドロップゾーンは切り替わらず、選択した動画も残る。
 * キックだけの設定（撮影角度・身長・蹴る足）とボール位置の確認は、
 * ドロップゾーンとは別に追加で表示する。
 * ===================================================================== */
import { APP, KICK, parseModeParam } from './config.js';
import { loadLandmarker, loadVideoFile, processVideo, captureFrame } from './pose.js';
import { buildRows, directionFromHipFull, directionFromSegments, fullLandmarks } from './metrics.js';
import { movingSegments, analyzeSprint, analyzeKick, appendHistory, previousSameSide } from './analysis.js';
import { detectBall, BALL_CONF_OK } from './ball.js';
import { renderSummary, renderNotes, renderEvents, SkeletonPlayer, rowsToCsv } from './render.js';
import { prepareExportData, exportVideo, isExportSupported, buildRealtimeTimeline, buildEventTimeline, UNSUPPORTED_MSG } from './video_export.js';

const $ = (id) => document.getElementById(id);
const video = $('src');
const SAMPLE_FPS = Math.round(1 / APP.sampleStepSec);
const HISTORY_KEY = 'pose-web-kick-history-v1';
const HEIGHT_KEY = 'pose-web-height-cm';

/* 種目別リンク: ?mode=sprint|kick で初期種目を指定できる（旧 ?mode=shoot もキック）。
 * 種目を切り替えるとURLも追随する（history.replaceState、再読み込みなし）。 */
let mode = parseModeParam(window.location.search);
let angle = 'side';
let cancelled = false;
let player = null;
let lastRows = null;
let objectUrl = null;
let selectedFile = null;    // 選択中の動画（種目を切り替えても残る）
let videoLoaded = false;
let ballPos = null;         // {x,y,r,source} 正規化座標。タップが常に優先
let ballFrameImg = null;
let lastExport = null;      // { data, result } 動画ダウンロード用
let exportCancelled = false;
let exporting = false;
let running = false;

function setStatus(msg, isErr = false) {
  const el = $('status');
  el.textContent = msg;
  el.className = isErr ? 'err' : '';
}
function setProgress(done, total, detected) {
  $('progress-wrap').style.display = 'block';
  const pct = total ? Math.round((done / total) * 100) : 0;
  $('progress-bar').style.width = pct + '%';
  $('progress-track').setAttribute('aria-valuenow', String(pct));
  $('progress-text').textContent = `骨格推定中… ${done} / ${total} フレーム（検出 ${detected}）`;
}
function hideProgress() { $('progress-wrap').style.display = 'none'; }

function refreshRunUi() {
  const show = !!selectedFile && !running;
  $('run-btn').classList.toggle('hidden', !show);
  $('run-btn').textContent = mode === 'kick' ? 'キックを解析する' : 'スプリントを解析する';
  $('run-note').textContent = selectedFile
    ? `選択中の動画：${selectedFile.name}（種目を切り替えても残ります）`
    : '';
}

function setMode(m, updateUrl = true) {
  mode = m;
  $('mode-sprint').classList.toggle('active', m === 'sprint');
  $('mode-kick').classList.toggle('active', m === 'kick');
  $('mode-sprint').setAttribute('aria-pressed', String(m === 'sprint'));
  $('mode-kick').setAttribute('aria-pressed', String(m === 'kick'));
  // ドロップゾーンは共通のまま。キック設定だけを追加表示する。
  $('kick-settings').classList.toggle('hidden', m !== 'kick');
  if (m !== 'kick') $('ball-panel').classList.add('hidden');
  document.title = m === 'kick' ? 'フォーム分析 | キック' : 'フォーム分析 | スプリント';
  if (updateUrl) {
    const url = new URL(window.location.href);
    url.searchParams.set('mode', m);
    window.history.replaceState(null, '', url);
  }
  refreshRunUi();
  // キックに切り替えて動画が選択済みなら、ボール位置の確認を出す
  if (m === 'kick' && selectedFile && videoLoaded && !running) prepareBallPanel();
}
$('mode-sprint').addEventListener('click', () => setMode('sprint'));
$('mode-kick').addEventListener('click', () => setMode('kick'));

document.querySelectorAll('.angle-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    angle = btn.dataset.angle;
    document.querySelectorAll('.angle-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
      b.setAttribute('aria-pressed', String(b === btn));
    });
  });
});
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
  $('skel-card').classList.add('hidden');
  $('events-card').classList.add('hidden');
  lastExport = null;
  setDlStatus('');
  hideDlProgress();
  setStatus('');
  window.scrollTo({ top: 0, behavior: 'smooth' });
});
$('run-btn').addEventListener('click', () => {
  if (!selectedFile || running) return;
  if (mode === 'kick') prepareBallPanel();
  else runAnalysis();
});

async function onFile(file) {
  selectedFile = file;
  ballPos = null;
  videoLoaded = false;
  const sel = $('selected-file');
  sel.textContent = `選択中：${file.name}`;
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
  if (mode === 'kick') prepareBallPanel();
  else runAnalysis();
}

/* ---------- ボール位置の確認（キックのみ） ---------- */
async function prepareBallPanel() {
  if (!videoLoaded || running) return;
  $('ball-panel').classList.remove('hidden');
  const frac = parseInt($('ball-frame').value, 10) / 100;
  await showBallFrame(frac, true);
  $('ball-panel').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function showBallFrame(frac, autoDetect) {
  const t = Math.max(0, Math.min(video.duration - 0.001, video.duration * frac));
  ballFrameImg = await captureFrame(video, t);
  const canvas = $('ball-canvas');
  canvas.width = ballFrameImg.width;
  canvas.height = ballFrameImg.height;
  if (autoDetect && (!ballPos || ballPos.source !== 'tap')) {
    const ctx = ballFrameImg.getContext('2d');
    const img = ctx.getImageData(0, 0, ballFrameImg.width, ballFrameImg.height);
    const found = detectBall(img);
    if (found && found.confidence >= BALL_CONF_OK) {
      ballPos = { ...found, source: 'auto' };
      $('ball-status').textContent = 'ボールを自動で見つけました。位置が合っていれば「この位置で解析する」を押してください。違う場合はボールをタップしてください。';
    } else if (found) {
      ballPos = { ...found, source: 'auto-low' };
      $('ball-status').textContent = 'ボールの候補が曖昧です。丸の位置が合っていればそのまま解析へ、違う場合はボールをタップしてください。';
    } else {
      ballPos = null;
      $('ball-status').textContent = 'ボールを見つけられませんでした。画面のボールをタップしてください。';
    }
  }
  drawBallCanvas();
}

function drawBallCanvas() {
  if (!ballFrameImg) return;
  const canvas = $('ball-canvas');
  const ctx = canvas.getContext('2d');
  ctx.drawImage(ballFrameImg, 0, 0);
  if (ballPos) {
    const x = ballPos.x * canvas.width, y = ballPos.y * canvas.height;
    const r = Math.max(14, (ballPos.r || 0.03) * canvas.width);
    ctx.strokeStyle = '#F5C400';
    ctx.lineWidth = Math.max(3, canvas.width / 320);
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.stroke();
    ctx.fillStyle = '#F5C400';
    ctx.beginPath(); ctx.arc(x, y, Math.max(3, canvas.width / 320), 0, Math.PI * 2); ctx.fill();
  }
}

$('ball-canvas').addEventListener('click', (e) => {
  const canvas = $('ball-canvas');
  const rect = canvas.getBoundingClientRect();
  const x = (e.clientX - rect.left) / rect.width;
  const y = (e.clientY - rect.top) / rect.height;
  ballPos = { x, y, r: ballPos ? ballPos.r : 0.03, source: 'tap' };
  $('ball-status').textContent = 'ボール位置を指定しました。「この位置で解析する」を押してください。';
  drawBallCanvas();
});
$('ball-frame').addEventListener('input', () => {
  showBallFrame(parseInt($('ball-frame').value, 10) / 100, false);
});
$('ball-confirm').addEventListener('click', () => {
  if (!ballPos) {
    $('ball-status').textContent = 'まずボールをタップするか、「ボール位置なしで解析する」を選んでください。';
    return;
  }
  $('ball-panel').classList.add('hidden');
  runAnalysis();
});
$('ball-skip').addEventListener('click', () => {
  ballPos = null;
  $('ball-panel').classList.add('hidden');
  runAnalysis();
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

$('csv-btn').addEventListener('click', () => {
  if (!lastRows) return;
  downloadBlob(new Blob([rowsToCsv(lastRows)], { type: 'text/csv' }), 'pose_metrics.csv');
});

/* ---------- 動画ダウンロード（等速動画・イベント動画） ---------- */
function setDlStatus(msg, isErr = false) {
  const el = $('dl-status');
  el.textContent = msg;
  el.className = isErr ? 'err' : '';
}
function setDlProgress(frac) {
  $('dl-progress').classList.remove('hidden');
  $('dl-bar').style.width = Math.round(Math.max(0, Math.min(1, frac)) * 100) + '%';
  $('dl-track').setAttribute('aria-valuenow', String(Math.round(Math.max(0, Math.min(1, frac)) * 100)));
  $('dl-progress-text').textContent = `生成中… ${Math.round(Math.max(0, Math.min(1, frac)) * 100)}%`;
}
function hideDlProgress() { $('dl-progress').classList.add('hidden'); }
function setDlButtonsEnabled(on) {
  $('dl-realtime').disabled = !on;
  $('dl-event').disabled = !on;
}
function refreshDownloadUi() {
  hideDlProgress();
  if (!lastExport) { setDlButtonsEnabled(false); return; }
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
}
async function runExport(kind) {
  if (!lastExport || exporting) return;
  exporting = true;
  exportCancelled = false;
  setDlButtonsEnabled(false);
  setDlStatus('');
  setDlProgress(0);
  try {
    const out = await exportVideo({
      kind, video, data: lastExport.data, result: lastExport.result,
      onProgress: setDlProgress,
      isCancelled: () => exportCancelled,
    });
    downloadBlob(out.blob, out.filename);
    setDlStatus(`ダウンロードしました（${out.filename}、${out.ext}、約${Math.round(out.durationSec)}秒）。`);
  } catch (e) {
    if (e && e.message === 'CANCELLED') setDlStatus('中止しました。');
    else setDlStatus((e && e.message) || '動画の生成に失敗しました。', true);
  } finally {
    exporting = false;
    hideDlProgress();
    setDlButtonsEnabled(!!lastExport && isExportSupported());
  }
}
$('dl-realtime').addEventListener('click', () => runExport('realtime'));
$('dl-event').addEventListener('click', () => runExport('event'));
$('dl-cancel').addEventListener('click', () => { exportCancelled = true; });

async function runAnalysis() {
  if (!selectedFile || running) return;
  running = true;
  cancelled = false;
  lastExport = null;
  setDlStatus('');
  hideDlProgress();
  setStatus('');
  refreshRunUi();
  $('result-card').classList.add('hidden');
  $('skel-card').classList.add('hidden');
  $('events-card').classList.add('hidden');
  try {
    if (!videoLoaded) {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = await loadVideoFile(video, selectedFile);
      videoLoaded = true;
    }
    const landmarker = await loadLandmarker((s) => setStatus(s));
    setStatus('骨格推定を実行しています…');
    const { frames, width, height, detected } = await processVideo(video, landmarker, {
      stepSec: APP.sampleStepSec,
      onProgress: setProgress,
      isCancelled: () => cancelled,
    });
    hideProgress();
    if (!detected) {
      throw new Error('人物を検出できませんでした。撮影を近づけるか、別の動画で試してください。');
    }
    const fpsChecked = document.querySelector('input[name="fps"]:checked');
    const fpsReal = fpsChecked ? (parseInt(fpsChecked.value, 10) || 30) : 30;

    // 方向確定: 仮方向で計測 → 動作区間 → 本方向。変わったら計測し直す
    let direction = directionFromHipFull(frames);
    let rows = buildRows(frames, direction);
    let segments = movingSegments(rows, SAMPLE_FPS);
    const dir2 = directionFromSegments(rows, segments);
    if (dir2 !== direction) {
      direction = dir2;
      rows = buildRows(frames, direction);
      segments = movingSegments(rows, SAMPLE_FPS);
    }
    lastRows = rows;

    let result;
    if (mode === 'sprint') {
      if (!segments.length) {
        throw new Error('動いている部分が見つかりませんでした。走りの動きが入った範囲を切り取ってアップロードしてください。');
      }
      result = analyzeSprint(rows, segments, direction, SAMPLE_FPS, fpsReal);
      result.modeLabel = 'スプリント';
    } else {
      const heightVal = parseFloat($('height-input').value);
      const heightProvided = isFinite(heightVal) && heightVal >= 100 && heightVal <= 220;
      const history = loadHistory();
      const fk = fileKeyOf(selectedFile);
      // 前回比は同じ側の前回記録と比べる（側は解析後に確定するため、両側分を渡す）
      result = analyzeKick(rows, SAMPLE_FPS, fpsReal, {
        segments, direction, angle,
        heightCm: heightProvided ? heightVal : KICK.speed.defaultHeightCm,
        heightProvided,
        ball: ballPos ? { x: ballPos.x, y: ballPos.y, r: ballPos.r } : null,
        ballSource: ballPos ? ballPos.source : null,
        videoW: width, videoH: height,
        sideOverride: $('side-select').value || null,
        prevEntry: null,
      });
      // 側が確定したので、同じ側の前回記録で前回比を付け直す
      const prev = previousSameSide(history, result.historyEntry.side, fk);
      if (prev) {
        result = analyzeKick(rows, SAMPLE_FPS, fpsReal, {
          segments, direction, angle,
          heightCm: heightProvided ? heightVal : KICK.speed.defaultHeightCm,
          heightProvided,
          ball: ballPos ? { x: ballPos.x, y: ballPos.y, r: ballPos.r } : null,
          ballSource: ballPos ? ballPos.source : null,
          videoW: width, videoH: height,
          sideOverride: $('side-select').value || null,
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
      segments = result.segments;
    }

    // 結果描画
    renderSummary($('summary'), result, mode);
    $('cue').textContent = result.cue;
    renderNotes($('notes'), result.notes, result.guidance);
    $('result-card').classList.remove('hidden');

    player = new SkeletonPlayer($('skel-canvas'), frames, direction, width, height);
    player.pos = segments.length ? Math.max(segments[0][0], player.firstDetected) : player.firstDetected;
    player.draw(player.pos);
    $('skel-scrub').value = Math.round(player.pos / Math.max(1, player.total - 1) * 100);
    $('skel-card').classList.remove('hidden');
    bindPlayer();

    $('events-card').classList.remove('hidden');
    await renderEvents($('events'), result.events, result.metricFn, async (index) => {
      const fr = frames[index];
      if (!fr || !fr.lm) return null;
      const img = await captureFrame(video, fr.t);
      return { img, lmFull: fullLandmarks(fr, width, height) };
    });

    lastExport = {
      data: prepareExportData({
        frames, rows, segments, width, height,
        stepSec: APP.sampleStepSec, duration: video.duration,
      }),
      result,
    };
    refreshDownloadUi();

    setStatus(`完了しました（${frames.length}フレーム中 ${detected} フレームで人物を検出）。`);
    $('result-card').scrollIntoView({ behavior: 'smooth' });
  } catch (e) {
    hideProgress();
    if (e && e.message === 'CANCELLED') setStatus('中止しました。');
    else setStatus((e && e.message) || 'エラーが発生しました。', true);
  } finally {
    running = false;
    refreshRunUi();
  }
}

function bindPlayer() {
  const playBtn = $('skel-play');
  const scrub = $('skel-scrub');
  const speedSel = $('skel-speed');
  playBtn.textContent = '再生';
  playBtn.onclick = () => {
    if (!player) return;
    if (player.playing) {
      player.pause();
      playBtn.textContent = '再生';
    } else {
      if (player.pos >= player.total - 1) player.pos = player.firstDetected;
      player.speed = parseFloat(speedSel.value);
      playBtn.textContent = '一時停止';
      player.play((frac, playing) => {
        scrub.value = Math.round(frac * 100);
        if (!playing) playBtn.textContent = '再生';
      });
    }
  };
  scrub.oninput = () => {
    if (!player) return;
    player.pause();
    playBtn.textContent = '再生';
    player.seek(parseInt(scrub.value, 10) / 100);
  };
  speedSel.onchange = () => { if (player) player.speed = parseFloat(speedSel.value); };
}

refreshDownloadUi();
setMode(mode, false);
setStatus('種目を選んで動画を入れてください。解析はこの端末の中だけで行われます。');
