/* =====================================================================
 * app.js — UI配線と解析パイプライン
 *
 * 流れ: 動画読み込み → 骨格推定（pose.js） → 計測行（metrics.js）
 *       → 動作区間・方向確定 → 分析（analysis.js） → 描画（render.js）
 * ===================================================================== */
import { APP, SPRINT, SHOOT, parseModeParam } from './config.js';
import { loadLandmarker, loadVideoFile, processVideo, captureFrame } from './pose.js';
import { buildRows, directionFromHipFull, directionFromSegments, fullLandmarks } from './metrics.js';
import { movingSegments, analyzeSprint, analyzeShoot } from './analysis.js';
import { renderSummary, renderNotes, renderEvents, SkeletonPlayer, rowsToCsv } from './render.js';
import { prepareExportData, exportVideo, isExportSupported, buildRealtimeTimeline, buildEventTimeline, UNSUPPORTED_MSG } from './video_export.js';
import { gateConfigured, hashMatches, computeHashHex } from './gate.js';

const $ = (id) => document.getElementById(id);
const video = $('src');
const SAMPLE_FPS = Math.round(1 / APP.sampleStepSec);

/* 種目別リンク: ?mode=sprint|shoot で初期種目を指定できる。
 * 種目を切り替えるとURLも追随する（history.replaceState、再読み込みなし）
 * ので、アドレスバーをそのまま共有できる。 */
let mode = parseModeParam(window.location.search);
let cancelled = false;
let player = null;
let lastRows = null;
let objectUrl = null;
let lastExport = null;      // { data, result } 動画ダウンロード用
let exportCancelled = false;
let exporting = false;

function setStatus(msg, isErr = false) {
  const el = $('status');
  el.textContent = msg;
  el.className = isErr ? 'err' : '';
}
function setProgress(done, total, detected) {
  $('progress-wrap').style.display = 'block';
  $('progress-bar').style.width = (total ? (done / total) * 100 : 0) + '%';
  $('progress-text').textContent = `骨格推定中… ${done} / ${total} フレーム（検出 ${detected}）`;
}
function hideProgress() { $('progress-wrap').style.display = 'none'; }

function setMode(m, updateUrl = true) {
  mode = m;
  $('mode-sprint').classList.toggle('active', m === 'sprint');
  $('mode-shoot').classList.toggle('active', m === 'shoot');
  // シュートは準備中（v0.1.1ではスプリントのみ）。解析コードは残し、UIからは到達できない。
  const shootSoon = m === 'shoot';
  $('upload-area').classList.toggle('hidden', shootSoon);
  $('shoot-soon').classList.toggle('hidden', !shootSoon);
  $('fps-label').classList.toggle('hidden', shootSoon);
  if (shootSoon) {
    $('result-card').classList.add('hidden');
    $('skel-card').classList.add('hidden');
    $('events-card').classList.add('hidden');
  }
  if (updateUrl) {
    const url = new URL(window.location.href);
    url.searchParams.set('mode', m);
    window.history.replaceState(null, '', url);
  }
}
$('mode-sprint').addEventListener('click', () => setMode('sprint'));
$('mode-shoot').addEventListener('click', () => setMode('shoot'));

const drop = $('drop');
const fileInput = $('file');
drop.addEventListener('click', () => fileInput.click());
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  const f = e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) run(f);
});
fileInput.addEventListener('change', () => {
  if (fileInput.files[0]) run(fileInput.files[0]);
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
/* Blob をファイルとしてダウンロードさせる。
 * a.download のファイル名を確実に効かせるため、要素をDOMに入れてからクリックする。 */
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

async function run(file) {
  if (mode === 'shoot') return; // シュートは準備中（UIから到達しない保険）
  cancelled = false;
  lastExport = null;
  setDlStatus('');
  hideDlProgress();
  setStatus('');
  $('result-card').classList.add('hidden');
  $('skel-card').classList.add('hidden');
  $('events-card').classList.add('hidden');
  try {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = await loadVideoFile(video, file);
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
    const fpsReal = parseInt($('fps-select').value, 10) || 30;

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

    if (!segments.length) {
      throw new Error('動いている部分が見つかりませんでした。走りやシュートの動きが入った範囲を切り取ってアップロードしてください。');
    }

    const result = mode === 'sprint'
      ? analyzeSprint(rows, segments, direction, SAMPLE_FPS, fpsReal)
      : analyzeShoot(rows, SAMPLE_FPS, fpsReal, segments);

    // 結果描画
    renderSummary($('summary'), result, mode);
    $('cue').textContent = result.cue;
    renderNotes($('notes'), result.notes, result.guidance);
    $('result-card').classList.remove('hidden');

    player = new SkeletonPlayer($('skel-canvas'), frames, direction, width, height);
    // 初期表示は分析範囲の開始位置（スクラブで全体も見られる）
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

    // 動画ダウンロード用データを用意する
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

function initApp() {
  $('gate').classList.add('hidden');
  $('app').classList.remove('hidden');
  refreshDownloadUi();
  setMode(mode, false);
  setStatus('種目を選んで動画を入れてください。解析はこの端末の中だけで行われます。');
}

/* パスワードゲート: 開錠するまでアプリを初期化しない（モデル読み込みも始まらない）。
 * 同じタブの再読み込みでは聞き直さない（sessionStorage）。 */
const GATE_KEY = 'pose-web-unlocked';
if (!APP.passwordGate || sessionStorage.getItem(GATE_KEY) === '1') {
  initApp();
} else {
  $('app').classList.add('hidden');
  $('gate').classList.remove('hidden');
  const msg = $('gate-msg');
  if (!gateConfigured(APP.passwordHash)) {
    msg.textContent = '準備中です。しばらくお待ちください。';
    $('gate-btn').disabled = true;
    $('gate-pw').disabled = true;
  }
  const tryOpen = async () => {
    const pw = $('gate-pw').value;
    if (!pw) { msg.textContent = 'パスワードを入力してください。'; return; }
    const hex = await computeHashHex(APP.passwordSalt, pw);
    if (hashMatches(hex, APP.passwordHash)) {
      sessionStorage.setItem(GATE_KEY, '1');
      initApp();
    } else {
      msg.textContent = 'パスワードが違います。';
      $('gate-pw').value = '';
      $('gate-pw').focus();
    }
  };
  $('gate-btn').addEventListener('click', tryOpen);
  $('gate-pw').addEventListener('keydown', (e) => { if (e.key === 'Enter') tryOpen(); });
  $('gate-pw').focus();
}
