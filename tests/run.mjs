/* 合成ランドマークによるユニットテスト
 * 実行: node tests/run.mjs
 */
import { buildRows, directionFromHipFull, createCropTracker, searchCrops, firstDetectedIndex, correctLegSwap } from '../js/metrics.js';
import { parseModeParam, analysisProgressPct } from '../js/config.js';
import { movingSegments, analyzeSprint, analyzeKick, holdJudgment, pairSyncLags, syncLagLine, estimateBallSpeed, kickGate, appendHistory, previousSameSide, historyDiff, chainAnalysis, lastStepStart, selectRepresentativeEvents, refineImpact, combineBallSpeed, classifyCameraAngle, estimateKickingFoot, impactSoftWording } from '../js/analysis.js';
import { detectBall, detectBallByMotion, isPlausibleBall } from '../js/ball.js';
import { parseMp4Fps, snapFps, effectiveSampleFps, sampleFpsFor } from '../js/fps.js';
import { drawSkeleton } from '../js/render.js';
import { buildRealtimeTimeline, buildEventTimeline, classifyEventLines, pickMimeType, makeFilename, segmentRangesOf, timelineAt, prepareExportData } from '../js/video_export.js';
import { fitRect, eventTableRows } from '../js/render.js';
import { pdfFilename } from '../js/pdf.js';
import { assessQuality, isBlackPixels } from '../js/pose.js';
import { buildNotionText } from '../js/notion_copy.js';

let pass = 0, fail = 0;
function ok(cond, name, extra = '') {
  if (cond) { pass++; console.log('  ok - ' + name); }
  else { fail++; console.log('  NG - ' + name + (extra ? ' :: ' + extra : '')); }
}
function near(v, lo, hi) { return v !== null && v !== undefined && v >= lo && v <= hi; }

const D2R = Math.PI / 180;
function frame(pts, i) {
  const lm = {};
  for (const [k, v] of Object.entries(pts)) lm[k] = { x: v[0], y: v[1], vis: 0.99 };
  return { t: i / 30, lm, crop: { x0: 0, y0: 0, box: 1000 } };
}
function leg(hip, thighDeg, flexDeg, L1 = 0.20, L2 = 0.20) {
  const th = thighDeg * D2R, be = (thighDeg - flexDeg) * D2R;
  const knee = [hip[0] + L1 * Math.sin(th), hip[1] + L1 * Math.cos(th)];
  const ank = [knee[0] + L2 * Math.sin(be), knee[1] + L2 * Math.cos(be)];
  return { knee, ank, foot: [ank[0] + 0.05, ank[1] + 0.02], heel: [ank[0] - 0.02, ank[1] + 0.02] };
}
function arm(sh, phase) {
  const ua = 40 * Math.sin(phase) * D2R;
  const el = [sh[0] + 0.12 * Math.sin(ua), sh[1] + 0.12 * Math.cos(ua)];
  const fa = ua + 75 * D2R;
  const wr = [el[0] + 0.11 * Math.sin(fa), el[1] + 0.11 * Math.cos(fa)];
  return { el, wr };
}

/* ============ スプリント合成歩行 ============ */
console.log('[sprint] synthetic gait');
function gaitFrames(n = 180, mirror = false) {
  const frames = [];
  for (let i = 0; i < n; i++) {
    const phi = 2 * Math.PI * i / 30; // 30フレーム=1サイクル(2歩) → ピッチ120
    const hipX = 0.30 + 0.001 * i;
    const hipY = 0.45 + 0.008 * Math.sin(2 * phi);
    const lean = 7 * D2R;
    const shMid = [hipX + Math.sin(lean) * 0.22, hipY - Math.cos(lean) * 0.22];
    const lHip = [hipX - 0.01, hipY], rHip = [hipX + 0.01, hipY];
    const lSh = [shMid[0] - 0.01, shMid[1]], rSh = [shMid[0] + 0.01, shMid[1]];
    const thL = 62 * Math.sin(phi), thR = 62 * Math.sin(phi + Math.PI);
    const flexL = 45 + 35 * Math.sin(phi - 1.4), flexR = 45 + 35 * Math.sin(phi + Math.PI - 1.4);
    const L = leg(lHip, thL, flexL), R = leg(rHip, thR, flexR);
    const aL = arm(lSh, phi + Math.PI - 1.25), aR = arm(rSh, phi - 1.25);
    const pts = {
      nose: [shMid[0] + 0.03, shMid[1] - 0.08],
      l_sh: lSh, r_sh: rSh, l_el: aL.el, r_el: aR.el, l_wr: aL.wr, r_wr: aR.wr,
      l_hip: lHip, r_hip: rHip, l_knee: L.knee, r_knee: R.knee,
      l_ank: L.ank, r_ank: R.ank, l_heel: L.heel, r_heel: R.heel,
      l_foot: L.foot, r_foot: R.foot,
    };
    if (mirror) for (const k of Object.keys(pts)) pts[k] = [1 - pts[k][0], pts[k][1]];
    frames.push(frame(pts, i));
  }
  return frames;
}

{
  const frames = gaitFrames();
  const dir = directionFromHipFull(frames);
  ok(dir === 1, 'direction +1 (left-to-right)');
  const rows = buildRows(frames, dir);
  // 腿上げ符号: φ=π/2 付近 (i≈7) で最大、前方正
  ok(near(rows[7].left_thigh_lift_deg, 55, 68), 'thigh lift peak ~62 (forward positive)', String(rows[7].left_thigh_lift_deg));
  // φ=3π/2 付近 (i≈22) で後方 → 負
  ok(rows[22].left_thigh_lift_deg < -40, 'thigh lift negative when leg back', String(rows[22].left_thigh_lift_deg));
  // 脛のトレーリング: どこかで -30 未満
  const minShin = Math.min(...rows.map((r) => r.left_shin_angle_deg));
  ok(minShin < -30, 'shin trailing negative exists', String(minShin));
  // 体幹前傾 ~7°
  ok(near(rows[10].trunk_lean_deg, 5, 9), 'trunk lean ~7', String(rows[10].trunk_lean_deg));
  // 肘 ~105°
  ok(near(rows[10].left_elbow_angle_deg, 95, 115), 'elbow ~105', String(rows[10].left_elbow_angle_deg));

  const segs = movingSegments(rows, 30);
  ok(segs.length >= 1 && segs[0][0] <= 30 && segs[segs.length - 1][1] >= 150, 'moving segment covers gait', JSON.stringify(segs));

  const res = analyzeSprint(rows, segs, dir, 30, 30);
  const labels = res.events.map((e) => e.label);
  ok(labels.some((l) => l.startsWith('接地（左）')), 'contact event (left) detected', labels.join(','));
  ok(labels.some((l) => l.startsWith('腿上げピーク（左）')), 'thigh peak event (left) detected');
  ok(labels.some((l) => l.startsWith('腕振り出し')), 'arm-forward event detected');
  ok(res.events.every((e) => e.lines.length >= 1), 'all events have comments');
  ok(res.events.every((e) => Array.isArray(e.lineTones) && e.lineTones.length === e.lines.length
    && e.lineTones.every((t) => ['good', 'bad', 'neutral'].includes(t))), 'sprint events carry line tones');
  const cad = res.extraRows.find((r) => r.label === 'ピッチ推定');
  ok(near(cad.value, 100, 145), 'cadence ~120', String(cad.value));
  const thighRow = res.summaryRows.find((r) => r.label === '腿上げピーク中央値');
  ok(near(thighRow.L, 52, 68), 'thigh median L ~62', String(thighRow.L));
  ok(res.metricFn(res.events[0].index, res.events[0].label).length === 6, 'metricFn returns 6 rows');
  ok(res.cue.length > 0 && !res.cue.startsWith('意識ポイント'), 'cue is phrase only (label in UI)', res.cue);
  ok(typeof res.cueDesc === 'string' && res.cueDesc.length > 10, 'cue has explanation', res.cueDesc);
  ok(res.guidance && res.guidance.top && res.guidance.top.drill && res.guidance.top.checkText,
    'guidance has drill + next check');
  ok(res.detection && res.detection.detected === 180 && res.detection.total === 180,
    'detection count reported', JSON.stringify(res.detection));
  // イベント別目安: 腿上げピークでは膝に接地目安を付けない、接地では付ける
  const kneeAtThigh = res.metricFn(7, '腿上げピーク（左）').find((r) => r[0] === '膝');
  ok(kneeAtThigh[3] === null, 'knee has no contact range at thigh peak');
  const kneeAtContact = res.metricFn(7, '接地（左）').find((r) => r[0] === '膝');
  ok(kneeAtContact[3] === 150 && kneeAtContact[4] === 170, 'knee contact range only at contact');
  const shinAtThigh = res.metricFn(7, '腿上げピーク（左）').find((r) => r[0] === '脛');
  ok(shinAtThigh[3] === -10 && shinAtThigh[4] === 10, 'shin range shown at thigh peak');
  // 代表場面は6件まで（2026-12-12 ユーザー決定）
  ok(res.events.length <= 6, 'sprint scenes capped at 6', String(res.events.length));
}

{
  // 代表6件の選別: 接地左右・腿上げ左右・離地・腕振り出しの各枠で
  // 逸脱最大を選ぶ
  const groups = new Map([
    ['接地（左）', [10, 40, 70]], ['接地（右）', [25, 55]],
    ['腿上げピーク（左）', [15, 45]], ['腿上げピーク（右）', [30, 60]],
    ['離地（左）', [20]], ['離地（右）', [50, 80]],
    ['腕振り出し（左）', [18, 48]], ['腕振り出し（右）', [33]],
  ]);
  const devs = { 10: 5, 40: 30, 70: 1, 25: 2, 55: 12, 15: 3, 45: 20, 30: 8, 60: 4,
    20: 6, 50: 25, 80: 0, 18: 9, 48: 1, 33: 15 };
  const sel = selectRepresentativeEvents(groups, (i) => devs[i] || 0);
  ok(sel.length === 6, 'selectRepresentativeEvents returns 6', sel.join(','));
  ok(sel.join(',') === '30,33,40,45,50,55', 'slots pick worst deviation each', sel.join(','));
  // 枠が欠けたら残りから補って6件にする
  const sparse = new Map([['接地（左）', [1, 2, 3, 4, 5, 6, 7]]]);
  const sel2 = selectRepresentativeEvents(sparse, (i) => i);
  ok(sel2.length === 6 && sel2.includes(7), 'missing slots filled from rest', sel2.join(','));
}

{
  // 動画書き出しの骨格は実時刻（tActual）で引く:
  // 名目時刻より0.2秒遅れて推定されたフレームは、その実時刻で出る
  const frames = gaitFrames(60);
  frames.forEach((fr, i) => { fr.tActual = i / 30 + 0.2; });
  const rows = buildRows(frames, 1);
  const data = prepareExportData({
    frames, rows, segments: [[0, 60]], width: 1000, height: 1000,
    stepSec: 1 / 30, duration: 2.2,
  });
  const atActual = data.samplePts(30 / 30 + 0.2);
  const hipX = (atActual.l_hip[0] + atActual.r_hip[0]) / 2;
  ok(near(hipX, 0.30 + 0.001 * 30 - 0.005, 0.30 + 0.001 * 30 + 0.005), 'samplePts maps by tActual', String(hipX));
}

{
  // 左右反転（右→左に走る）でも符号が正しくなる
  const frames = gaitFrames(180, true);
  const dir = directionFromHipFull(frames);
  ok(dir === -1, 'direction -1 (right-to-left)');
  const rows = buildRows(frames, dir);
  ok(near(rows[7].left_thigh_lift_deg, 55, 68), 'mirrored thigh lift still forward-positive', String(rows[7].left_thigh_lift_deg));
}

/* ============ キック合成キック ============ */
console.log('[kick] synthetic kick');
function kickFrames(n = 90) {
  const frames = [];
  const theta = (i) => {
    if (i < 30) return 0;
    if (i < 40) return -45 * (i - 30) / 10;
    if (i < 52) { const u = (i - 40) / 12; return -45 + 75 * u * u; }
    if (i < 65) return 30 + 40 * (i - 52) / 13;
    return 70 - 30 * (i - 65) / 25;
  };
  const flex = (i) => {
    if (i < 30) return 20;
    if (i < 40) return 20 + 60 * (i - 30) / 10;
    if (i < 52) return 80 - 65 * (i - 40) / 12;
    if (i < 65) return 15 + 25 * (i - 52) / 13;
    return 40;
  };
  for (let i = 0; i < n; i++) {
    const hipY = 0.45;
    // 助走（0–30）→ キック中の腰の移動（30–65）
    const hipX = i < 30 ? 0.10 + 0.35 * i / 30 : 0.45 + (i < 65 ? 0.05 * Math.sin((i - 30) / 35 * Math.PI) : 0);
    const lHip = [hipX, hipY], rHip = [hipX + 0.02, hipY];
    // 軸足（左）: 足首yが35フレームで地面プラトーへ
    const supAnkY = i < 35 ? 0.80 + 0.05 * i / 35 : 0.85;
    const lKnee = [0.50, 0.65], lAnk = [0.45, supAnkY];
    const R = leg(rHip, theta(i), flex(i));
    const lean = 8 * D2R;
    const shMid = [hipX + 0.01 + Math.sin(lean) * 0.22, hipY - Math.cos(lean) * 0.22];
    const lSh = [shMid[0] - 0.02, shMid[1]], rSh = [shMid[0] + 0.02, shMid[1]];
    const aL = arm(lSh, 0.5), aR = arm(rSh, -0.5);
    frames.push(frame({
      nose: [shMid[0] + 0.03, shMid[1] - 0.08],
      l_sh: lSh, r_sh: rSh, l_el: aL.el, r_el: aR.el, l_wr: aL.wr, r_wr: aR.wr,
      l_hip: lHip, r_hip: rHip, l_knee: lKnee, r_knee: R.knee,
      l_ank: lAnk, r_ank: R.ank,
      l_heel: [lAnk[0] - 0.02, lAnk[1] + 0.02], r_heel: R.heel,
      l_foot: [lAnk[0] + 0.05, lAnk[1] + 0.02], r_foot: R.foot,
    }, i));
  }
  return frames;
}
{
  const frames = kickFrames();
  const rows = buildRows(frames, 1);
  const segs = movingSegments(rows, 30);
  ok(segs.length >= 1, 'kick motion segment found', JSON.stringify(segs));
  const res = analyzeKick(rows, 30, 30, { segments: segs, direction: 1, angle: 'side', heightCm: 170, heightProvided: true, videoW: 1000, videoH: 1000 });
  ok(res.trials.length >= 1, 'kick trial detected', 'trials=' + res.trials.length);
  const t = res.trials[0];
  ok(t.kick === 'right', 'kick side = right', t.kick);
  ok(t.step <= t.contact && t.contact <= t.backswing && t.backswing < t.impact,
    'event order step<=contact<=backswing<impact',
    `${t.step},${t.contact},${t.backswing},${t.impact}`);
  ok(near(t.impact, 46, 58), 'impact near frame 52', String(t.impact));
  ok(t.footSpeedPeak > 2, 'foot speed peak > 2 leg/s', String(t.footSpeedPeak));
  ok(res.events.length === 4, '4 events for 1 trial (no follow-through)', String(res.events.length));
  ok(res.events.map((e) => e.label).join(',').includes('最後の一歩'), 'last-step event present');
  ok(!res.events.some((e) => e.label.includes('フォロー')), 'no follow-through event');
  ok(res.events.every((e) => e.lines.length >= 1), 'kick events have comments');
  ok(res.events.every((e) => Array.isArray(e.lineTones) && e.lineTones.length === e.lines.length), 'kick events carry line tones');
  ok(res.summaryRows.length > 0, 'kick summary rows exist');
  ok(res.summaryRows.every((r) => !('range' in r)), 'kick summary has no guide ranges');
  ok(near(t.metrics.impactKnee, 150, 180), 'impact knee ~165', String(t.metrics.impactKnee));
  ok(res.guidance && res.guidance.top && res.guidance.provisional === true, 'kick guidance present (provisional)');
  ok(res.guidance.dontList && res.guidance.dontList.length >= 5, 'kick guidance has やらないこと list');
  ok(res.cue.length > 0 && !res.cue.startsWith('意識ポイント'), 'kick cue is phrase only', res.cue);
  ok(typeof res.cueDesc === 'string' && res.cueDesc.length > 10, 'kick cue has explanation', res.cueDesc);
  ok(res.kick && res.kick.estBall && res.kick.estBall.center > 0, 'estimated ball speed on side view', JSON.stringify(res.kick && res.kick.estBall));
  ok(res.kick.chain && res.kick.chain.judgment.length > 0, 'chain judgment present', res.kick.chain && res.kick.chain.judgment);
  ok(res.modeLabel === 'キック', 'modeLabel is キック');
  const table = res.metricFn(t.contact, '軸足接地（左軸）');
  ok(table.length === 6 && table[0].label === '軸足のすね', 'kick metricFn rows (object form)');
  ok(table.every((r) => r.rangeText === '変化で見る'), 'kick event table shows no guide range');
  // ボール位置なし: 軸足位置は判定保留、他は出る
  const apRow = res.summaryRows.find((r) => r.key === 'supportAP');
  ok(apRow.holdText && apRow.holdText.includes('ボール位置不明'), 'support AP held without ball', apRow.holdText);
  // ボール位置あり（タップ相当）: 前後距離が出る
  const resB = analyzeKick(rows, 30, 30, { segments: segs, direction: 1, angle: 'side', heightCm: 170, heightProvided: true, videoW: 1000, videoH: 1000, ball: { x: 0.50, y: 0.85, r: 0.03 }, ballSource: 'tap' });
  const apRowB = resB.summaryRows.find((r) => r.key === 'supportAP');
  ok(apRowB.value !== null && !apRowB.holdText, 'support AP measured with ball', JSON.stringify(apRowB));
  ok(apRowB.reference === true && apRowB.label.includes('参考') && apRowB.note.includes('判定しません'), 'support AP labeled reference, no judgment', JSON.stringify(apRowB));
  ok(!resB.guidance.issues.some((g) => g.id === 'kick_support_position'), 'support position not an issue');
  const contactEv = resB.events.find((e) => e.label.startsWith('軸足接地'));
  ok(contactEv.lines.every((l, i) => !l.includes('軸足の前後位置') || contactEv.lineTones[i] === 'neutral'), 'support distance comment is neutral', JSON.stringify(contactEv));
  // 真後ろ: 速度とすねは判定不可、横距離は判定対象
  const resR = analyzeKick(rows, 30, 30, { segments: segs, direction: 1, angle: 'rear', heightCm: 170, videoW: 1000, videoH: 1000, ball: { x: 0.50, y: 0.85, r: 0.03 }, ballSource: 'tap' });
  ok(resR.kick.estBall === null, 'no estimated speed from rear view');
  const shinRowR = resR.summaryRows.find((r) => r.key === 'supportShin');
  ok(shinRowR.holdText === 'この角度では判定できません', 'shin not judged from rear', shinRowR.holdText);
  const latRowR = resR.summaryRows.find((r) => r.key === 'supportLat');
  ok(latRowR.value !== null && latRowR.level === 1 && latRowR.reference === true, 'lateral distance reference-only from rear', JSON.stringify(latRowR));
  // 前回比: 同じ側の前回記録との差
  const prev = { date: '2026-12-01T00:00:00.000Z', side: 'right', metrics: { ...res.historyEntry.metrics, lastStepSpeed: (res.historyEntry.metrics.lastStepSpeed || 0) - 0.5 } };
  const resP = analyzeKick(rows, 30, 30, { segments: segs, direction: 1, angle: 'side', heightCm: 170, videoW: 1000, videoH: 1000, prevEntry: prev });
  const lsRow = resP.summaryRows.find((r) => r.key === 'lastStepSpeed');
  ok(near(lsRow.diff, 0.5, 0.5), 'previous diff +0.5 m/s', String(lsRow.diff));
  ok(resP.kick.hasPrev === true, 'hasPrev flag set');
}

/* ============ v0.1.1: 人物探索クロップ ============ */
console.log('[crop] acquisition tracker');
{
  const crops = searchCrops(1280, 720);
  ok(crops.some((c) => c.x0 === 0), 'search covers left edge');
  ok(crops.some((c) => c.x0 + c.box === 1280), 'search covers right edge');
  ok(crops.some((c) => c.box < 720) && crops.some((c) => c.box === 720), 'search is multi-scale (small crop first)');
  ok(crops[0].box < 720, 'first search crop is the small one');
  const tr = createCropTracker(1280, 720, { missLimit: 15 });
  const first = tr.next();
  ok(first.x0 === 0, 'first search crop at left edge', JSON.stringify(first));
  tr.update(null);
  const second = tr.next();
  ok(second.x0 > first.x0, 'search advances while undetected');
  // 左端で検出 → 追従に切り替わり、腰中心のクロップになる
  const lm = {};
  for (const k of ['nose', 'l_sh', 'r_sh', 'l_el', 'r_el', 'l_wr', 'r_wr', 'l_hip', 'r_hip', 'l_knee', 'r_knee', 'l_ank', 'r_ank', 'l_heel', 'r_heel', 'l_foot', 'r_foot']) {
    lm[k] = { x: 0.5, y: 0.5, vis: 0.99 };
  }
  lm.nose = { x: 0.5, y: 0.1, vis: 0.99 };
  lm.l_ank = { x: 0.45, y: 0.9, vis: 0.99 }; lm.r_ank = { x: 0.55, y: 0.9, vis: 0.99 };
  lm.l_foot = { x: 0.45, y: 0.92, vis: 0.99 }; lm.r_foot = { x: 0.55, y: 0.92, vis: 0.99 };
  tr.update(lm);
  ok(tr.mode === 'track', 'switches to track after first detection');
  const tracked = tr.next();
  ok(tracked.box < 720, 'track crop zooms to person', JSON.stringify(tracked));
  // 15フレーム連続未検出で再探索に戻る
  for (let i = 0; i < 15; i++) { tr.next(); tr.update(null); }
  ok(tr.mode === 'search', 're-acquires after 15 misses');
  ok(firstDetectedIndex([{ lm: null }, { lm: null }, { lm }, { lm }]) === 2, 'firstDetectedIndex finds first detection');
}

/* ============ v0.1.1: 元動画座標での接地検出 ============ */
console.log('[contact] full-frame ankle y');
{
  const frames = gaitFrames();
  // 左足首のクロップ内yを一定にし、クロップ位置の上下で元動画yだけが上下する形にする
  frames.forEach((fr) => {
    const origY = fr.lm.l_ank.y;
    fr.crop.y0 = Math.round(origY * 1000 - 850);
    fr.lm.l_ank.y = 0.85; fr.lm.l_foot.y = 0.87; fr.lm.l_heel.y = 0.87;
  });
  const rows = buildRows(frames, 1);
  const cropYs = new Set(rows.map((r) => r.lm_l_ank_y));
  ok(cropYs.size === 1, 'crop-relative ankle y is flat', [...cropYs].join(','));
  const fullYs = rows.map((r) => r.left_ankle_full_y);
  ok(Math.max(...fullYs) - Math.min(...fullYs) > 50, 'full-frame ankle y peaks', String(Math.max(...fullYs) - Math.min(...fullYs)));
  const segs = movingSegments(rows, 30);
  const res = analyzeSprint(rows, segs, 1, 30, 30);
  const labels = res.events.map((e) => e.label);
  ok(labels.some((l) => l.startsWith('接地（左）')), 'contact detected from full-frame y', labels.join(','));
  ok(labels.some((l) => l.startsWith('離地（左）')), 'toe-off detected from full-frame y', labels.join(','));
}

/* ============ v0.1.1: 課題3層と判定保留 ============ */
console.log('[guidance] issues + hold');
{
  const frames = gaitFrames();
  // 足首を後ろへずらして脛を寝かせる
  frames.forEach((fr) => {
    for (const k of ['l_ank', 'r_ank', 'l_foot', 'r_foot', 'l_heel', 'r_heel']) fr.lm[k].x -= 0.12;
  });
  const rows = buildRows(frames, 1);
  const res = analyzeSprint(rows, movingSegments(rows, 30), 1, 30, 30);
  ok(res.guidance.top && res.guidance.top.id === 'sprint_shin_back', 'shin issue is top guidance',
    res.guidance.top && res.guidance.top.id);
  ok(res.cue === '膝の下に足を落とす', 'cue is shin phrase', res.cue);
  ok(res.cueDesc.includes('脛'), 'cueDesc explains shin cue', res.cueDesc);
  ok(res.guidance.top.drill.includes('Aマーチ'), 'guidance drill from mapping table');
  ok(res.guidance.top.checkMetric === 'shin' && !!res.guidance.top.checkCriterion, 'guidance has stable check metric');

  const h1 = holdJudgment({ detectedInSeg: 10, segFrames: 100, contactsL: 5, contactsR: 5 });
  ok(h1.lowDetection && h1.holdL && h1.holdR, 'hold when detection under 30%');
  const h2 = holdJudgment({ detectedInSeg: 90, segFrames: 100, contactsL: 2, contactsR: 6 });
  ok(!h2.lowDetection && h2.holdL && !h2.holdR && h2.holdRatio, 'hold per side when contacts < 3');
  const h3 = holdJudgment({ detectedInSeg: 90, segFrames: 100, contactsL: 6, contactsR: 6 });
  ok(!h3.holdL && !h3.holdR && !h3.holdRatio, 'no hold when detection is enough');
}

/* ============ v0.1.1: 動作区間（動いている部分だけ） ============ */
console.log('[motion] moving segments only');
function motionFrames() {
  const frames = [];
  const hipXAt = (i) => {
    if (i < 60) return 0.20;                                   // 立っている
    if (i < 150) return 0.20 + 0.012 * (i - 60);               // 走る
    if (i < 180) { const u = i - 150; return 0.20 + 0.012 * 90 + 0.012 * u - 0.000183 * u * u; } // 減速
    return 0.20 + 0.012 * 90 + 0.195 - 0.0015 * (i - 180);     // 歩き戻し
  };
  for (let i = 0; i < 240; i++) {
    const hipX = hipXAt(i), hipY = 0.45;
    let thL = 0, thR = 0, flex = 5;
    if (i >= 60 && i < 150) {
      const phi = 2 * Math.PI * (i - 60) / 30;
      thL = 62 * Math.sin(phi); thR = 62 * Math.sin(phi + Math.PI); flex = 45;
    } else if (i >= 150 && i < 180) {
      const phi = 2 * Math.PI * (i - 60) / 30;
      const amp = 62 - 42 * (i - 150) / 30;
      thL = amp * Math.sin(phi); thR = amp * Math.sin(phi + Math.PI); flex = 30;
    } else if (i >= 180) {
      const phi = 2 * Math.PI * (i - 180) / 40;
      thL = -15 * Math.sin(phi); thR = -15 * Math.sin(phi + Math.PI); flex = 15;
    }
    const lHip = [hipX - 0.01, hipY], rHip = [hipX + 0.01, hipY];
    const lean = 7 * D2R;
    const shMid = [hipX + Math.sin(lean) * 0.22, hipY - Math.cos(lean) * 0.22];
    const lSh = [shMid[0] - 0.01, shMid[1]], rSh = [shMid[0] + 0.01, shMid[1]];
    const L = leg(lHip, thL, flex), R = leg(rHip, thR, flex);
    const aL = arm(lSh, 0.5), aR = arm(rSh, -0.5);
    frames.push(frame({
      nose: [shMid[0] + 0.03, shMid[1] - 0.08],
      l_sh: lSh, r_sh: rSh, l_el: aL.el, r_el: aR.el, l_wr: aL.wr, r_wr: aR.wr,
      l_hip: lHip, r_hip: rHip, l_knee: L.knee, r_knee: R.knee,
      l_ank: L.ank, r_ank: R.ank, l_heel: L.heel, r_heel: R.heel,
      l_foot: L.foot, r_foot: R.foot,
    }, i));
  }
  return frames;
}
{
  const rows = buildRows(motionFrames(), 1);
  const segs = movingSegments(rows, 30);
  ok(segs.length >= 1, 'running segment found', JSON.stringify(segs));
  ok(segs[0][0] >= 40 && segs[0][0] <= 78, 'segment excludes standing start', JSON.stringify(segs[0]));
  ok(segs[segs.length - 1][1] <= 196, 'segment excludes walk-back', JSON.stringify(segs));
  ok(!segs.some(([a, b]) => a <= 210 && 210 < b), 'walk-back middle not analyzed');
  ok(!segs.some(([a, b]) => a <= 20 && 20 < b), 'standing middle not analyzed');

  const still = buildRows(motionFrames().slice(0, 60), 1);
  ok(movingSegments(still, 30).length === 0, 'all-standing yields no segment');
}

/* ============ v0.1.1: 種目別リンク ============ */
console.log('[link] mode deep link');
{
  ok(parseModeParam('?mode=kick') === 'kick', '?mode=kick selects kick');
  ok(parseModeParam('?mode=shoot') === 'kick', 'legacy ?mode=shoot selects kick');
  ok(parseModeParam('?mode=sprint') === 'sprint', '?mode=sprint selects sprint');
  ok(parseModeParam('') === 'kick', 'missing mode defaults to kick');
  ok(parseModeParam('?mode=unknown') === 'kick', 'invalid mode defaults to kick');
  ok(parseModeParam('?foo=1&mode=kick') === 'kick', 'mode found among other params');
}

/* ============ 動画書き出し（タイムライン計画） ============ */
console.log('[video] timeline plan');
{
  const ev = (timeS, label = '接地（左）') => ({ timeS, label, index: 0, lines: [] });
  // 等速: 区間の合計が総時間になる
  const rt = buildRealtimeTimeline([[1.5, 5.6], [8, 10]]);
  ok(rt.steps.length === 2 && near(rt.total, 6.1, 6.1), 'realtime total = sum of segments', String(rt.total));
  ok(rt.steps[1].outStart === 4.1, 'realtime second segment outStart', String(rt.steps[1].outStart));

  // イベント: 再生+静止の並びと合計（区間長 + 2秒×件数）
  const et = buildEventTimeline([[1.5, 5.6]], [ev(2.5), ev(4.0)], 2.0);
  ok(et.steps.map((s) => s.type).join(',') === 'play,freeze,play,freeze,play', 'event steps alternate play/freeze', et.steps.map((s) => s.type).join(','));
  ok(near(et.total, 4.1 * 2 + 4.0, 12.2), 'event total = segment*2 (slow) + freeze*count', String(et.total));
  ok(et.steps[0].next && et.steps[0].next.timeS === 2.5, 'play step knows next event');
  ok(et.steps[4].next === null, 'last play step has no next event');
  // outStart が連続する
  let cont = true;
  for (let i = 1; i < et.steps.length; i++) {
    const prev = et.steps[i - 1];
    const prevDur = prev.dur;
    if (Math.abs(et.steps[i].outStart - (prev.outStart + prevDur)) > 1e-9) cont = false;
  }
  ok(cont, 'event steps outStart is continuous');

  // 範囲外イベントは除外される
  const et2 = buildEventTimeline([[1.5, 5.6]], [ev(0.5), ev(3.0), ev(9.0)], 2.0);
  ok(et2.included.length === 1 && et2.included[0].timeS === 3.0, 'events outside segments excluded');
  ok(near(et2.total, 4.1 * 2 + 2.0, 10.2), 'excluded events do not add freeze time', String(et2.total));

  // 区間開始ちょうどのイベント: 最初に静止する（0秒再生なし）
  const et3 = buildEventTimeline([[2, 6]], [ev(2.0)], 2.0);
  ok(et3.steps[0].type === 'freeze' && et3.steps.length === 2, 'event at segment start freezes first');
  ok(near(et3.total, 10.0, 10.0), 'event at start total (slow play)', String(et3.total));

  // 区間終端ちょうどのイベント: 最後まで再生してから静止
  const et4 = buildEventTimeline([[2, 6]], [ev(6.0)], 2.0);
  ok(et4.steps.map((s) => s.type).join(',') === 'play,freeze', 'event at segment end freezes last');
  ok(near(et4.total, 10.0, 10.0), 'event at end total (slow play)', String(et4.total));

  // 複数区間: 順序と連結
  const et5 = buildEventTimeline([[0, 2], [5, 9]], [ev(7.0), ev(1.0)], 2.0);
  ok(et5.included.map((e) => e.timeS).join(',') === '1,7', 'multi-segment events sorted and concatenated', et5.included.map((e) => e.timeS).join(','));
  ok(near(et5.total, (2 + 4) * 2 + 4, 16), 'multi-segment total (slow)', String(et5.total));
  ok(et5.steps.filter((s) => s.type === 'freeze').length === 2, 'multi-segment freeze count');

  // 同時刻イベント: 静止が連続する
  const et6 = buildEventTimeline([[0, 4]], [ev(2.0, '接地（左）'), ev(2.0, '離地（右）')], 2.0);
  ok(et6.steps.map((s) => s.type).join(',') === 'play,freeze,freeze,play', 'same-time events freeze sequentially');
  ok(near(et6.total, 12.0, 12.0), 'same-time total (slow)', String(et6.total));

  // イベントなし: 再生のみ
  const et7 = buildEventTimeline([[1, 3]], [], 2.0);
  ok(et7.steps.length === 1 && et7.steps[0].type === 'play' && near(et7.total, 4, 4), 'no events = slow play only');

  // segmentRangesOf: 終端は最終フレーム+1ステップ
  const rows = Array.from({ length: 10 }, (_, i) => ({ time_s: i / 30 }));
  const sr = segmentRangesOf(rows, [[3, 7]], 1 / 30, 10);
  ok(near(sr[0][0], 0.1, 0.1) && near(sr[0][1], 7 / 30, 7 / 30), 'segmentRangesOf includes last frame duration', JSON.stringify(sr));

  // timelineAt: 出力時刻→ステップと元動画時刻
  const tl = buildEventTimeline([[1.5, 5.6]], [ev(2.5), ev(4.0)], 2.0);
  // steps(2倍スロー): play 1.5-2.5 (out 0-2), freeze@2.5 (2-4), play 2.5-4.0 (4-7), freeze@4.0 (7-9), play 4.0-5.6 (9-12.2)
  ok(timelineAt(tl, 0).step.type === 'play' && near(timelineAt(tl, 0).vt, 1.5, 1.5), 'timelineAt start of play');
  ok(near(timelineAt(tl, 1.0).vt, 2.0, 2.0), 'timelineAt mid slow play maps to video time', String(timelineAt(tl, 1.0).vt));
  ok(timelineAt(tl, 2.0).step.type === 'freeze' && timelineAt(tl, 2.0).vt === 2.5, 'timelineAt freeze start');
  ok(timelineAt(tl, 3.9).step.type === 'freeze' && timelineAt(tl, 3.9).vt === 2.5, 'timelineAt during freeze holds frame');
  ok(timelineAt(tl, 4.0).step.type === 'play' && near(timelineAt(tl, 4.0).vt, 2.5, 2.5), 'timelineAt resumes after freeze');
  ok(timelineAt(tl, 7.0).step.type === 'freeze' && timelineAt(tl, 7.0).vt === 4.0, 'timelineAt second freeze');
  ok(near(timelineAt(tl, 12.2).vt, 5.6, 5.6), 'timelineAt end clamps to segment end', String(timelineAt(tl, 12.2).vt));
  ok(near(timelineAt(tl, 99).vt, 5.6, 5.6), 'timelineAt beyond total clamps');
  ok(timelineAt(tl, -1).vt === 1.5, 'timelineAt negative clamps to start');
  const tl2 = buildRealtimeTimeline([[0, 2], [5, 9]]);
  ok(near(timelineAt(tl2, 3).vt, 6, 6), 'timelineAt multi-segment second range', String(timelineAt(tl2, 3).vt));
}

/* ============ 動画書き出し（コメント分類・形式・ファイル名） ============ */
console.log('[video] comments / mime / filename');
{
  const g = classifyEventLines([
    '左腿上げ71°、上がりすぎ。真下に置く準備を',
    '左脛-39°、後ろに寝ている。膝の下に足を落とす意識で脛を立てる',
    '体幹2°、前傾は適正',
  ]);
  ok(g.bad.length === 2, 'classify: two bad facts', JSON.stringify(g));
  ok(g.good.length === 1 && g.good[0].includes('適正'), 'classify: trunk line is good');
  ok(g.cues.length === 2 && g.cues[0] === '真下に置く準備を', 'classify: cues extracted from bad lines', JSON.stringify(g.cues));

  const g2 = classifyEventLines([
    '右腿上げ69°、目安内。この高さを速い走りでも再現する',
    '右脛-6°、立っている',
    '右膝106°、伸びすぎ。膝を畳んで引き上げる',
  ]);
  ok(g2.good.length === 2 && g2.bad.length === 1, 'classify: good/bad split', JSON.stringify(g2));
  ok(g2.cues.length === 1 && g2.cues[0] === '膝を畳んで引き上げる', 'classify: good-line second part is not a cue');

  const g3 = classifyEventLines(['判定材料が不足しています']);
  ok(g3.good.length === 0 && g3.bad.length === 0, 'classify: insufficient-data line skipped');

  const g4 = classifyEventLines(['左肘150°、伸びている。90°前後に曲げて前後に振る', '反対の右腿上げ-13°、連動が弱い。腕と対側脚を合わせて前へ']);
  ok(g4.bad.length === 2 && g4.cues.length === 2, 'classify: elbow extension and weak linkage are bad', JSON.stringify(g4));

  ok(pickMimeType(() => true).ext === 'mp4', 'mime: mp4 preferred');
  ok(pickMimeType((m) => m.includes('vp9')).ext === 'webm', 'mime: vp9 webm fallback');
  ok(pickMimeType((m) => m === 'video/webm').mime === 'video/webm', 'mime: plain webm fallback');
  ok(pickMimeType(() => false) === null, 'mime: none supported -> null');

  const d = new Date(2026, 11, 11, 19, 5);
  ok(makeFilename('realtime', 'mp4', d) === 'スプリント_等速_20261211_1905.mp4', 'filename realtime', makeFilename('realtime', 'mp4', d));
  ok(makeFilename('event', 'webm', d) === 'スプリント_イベント_20261211_1905.webm', 'filename event', makeFilename('event', 'webm', d));
  ok(makeFilename('realtime', 'mp4', d, 'キック') === 'キック_等速_20261211_1905.mp4', 'filename kick realtime', makeFilename('realtime', 'mp4', d, 'キック'));
  ok(makeFilename('event', 'mp4', d, 'キック') === 'キック_イベント_20261211_1905.mp4', 'filename kick event', makeFilename('event', 'mp4', d, 'キック'));

  const f1 = fitRect(640, 480, 1280, 720);
  ok(f1.h === 720 && f1.w === 960 && f1.x === 160 && f1.y === 0, 'fitRect 4:3 into 16:9 pillarbox', JSON.stringify(f1));
  const f2 = fitRect(1920, 1080, 1280, 720);
  ok(f2.w === 1280 && f2.h === 720 && f2.x === 0 && f2.y === 0, 'fitRect 16:9 exact');
  const f3 = fitRect(720, 1280, 1280, 720);
  ok(f3.h === 720 && f3.w === 405, 'fitRect portrait into landscape', JSON.stringify(f3));
}

/* ============ v0.1.4: 連動のずれ（腕と脚のペアリング） ============ */
console.log('[sync] arm-leg lag pairing');
{
  // 完全同期 → ずれ0
  const p0 = pairSyncLags([0, 1000, 2000], [0, 1000, 2000], 1000);
  ok(p0.length === 3 && p0.every((p) => p.lagMs === 0), 'exact sync -> lag 0', JSON.stringify(p0));
  // 腕が80ms遅い → +80
  const p1 = pairSyncLags([0, 1000], [80, 1080], 1000);
  ok(p1.length === 2 && p1.every((p) => p.lagMs === 80), 'arm 80ms late -> +80', JSON.stringify(p1));
  // 腕が早い → 負
  const p2 = pairSyncLags([500, 1500], [380, 1380], 1000);
  ok(p2.length === 2 && p2.every((p) => p.lagMs === -120), 'arm early -> negative lag', JSON.stringify(p2));
  // 許容幅（±0.5サイクル）の外は対応付かない
  const p3 = pairSyncLags([0], [600], 1000);
  ok(p3.length === 0, 'arm peak outside +-0.5 cycle is unpaired', JSON.stringify(p3));
  const p3b = pairSyncLags([0, 1000], [480], 1000);
  ok(p3b.length === 1 && p3b[0].thighMs === 0 && p3b[0].lagMs === 480, 'nearest thigh peak wins the arm peak', JSON.stringify(p3b));
  // サイクル不明時は ±250ms にフォールバック
  ok(pairSyncLags([0], [200], null).length === 1, 'fallback window pairs within 250ms');
  ok(pairSyncLags([0], [300], null).length === 0, 'fallback window rejects beyond 250ms');
  // 腕ピークは再利用しない
  const p4 = pairSyncLags([0, 100], [50], 1000);
  ok(p4.length === 1, 'arm peak is not reused for two thigh peaks', JSON.stringify(p4));
  // 左右は別々に計算する（左脚×右腕、右脚×左腕で独立）
  const leftPairs = pairSyncLags([0, 1000], [30, 1030], 1000);   // 左脚と右腕
  const rightPairs = pairSyncLags([500, 1500], [380, 1380], 1000); // 右脚と左腕
  ok(leftPairs.every((p) => p.lagMs === 30) && rightPairs.every((p) => p.lagMs === -120),
    'left/right sides paired independently');
  // 表示文の言い分け
  ok(syncLagLine(35).includes('+35ms') && syncLagLine(35).includes('ほぼ同時'), 'sync line: within guide', syncLagLine(35));
  ok(syncLagLine(120).includes('腕が遅れている'), 'sync line: arm late', syncLagLine(120));
  ok(syncLagLine(-120).includes('腕が早い'), 'sync line: arm early', syncLagLine(-120));
  // パネル分類: ほぼ同時=いい点、遅れている=悪い点＋改善点の合図
  const cg = classifyEventLines([syncLagLine(20), syncLagLine(150)]);
  ok(cg.good.some((l) => l.includes('ほぼ同時')), 'classify: sync within guide is good', JSON.stringify(cg));
  ok(cg.bad.some((l) => l.includes('遅れている')), 'classify: arm late is bad');
  ok(cg.cues.some((l) => l.includes('一緒に前へ')), 'classify: sync cue extracted', JSON.stringify(cg.cues));
}
{
  // 合成歩行への組み込み（腕の位相が脚より遅れる作りなので、ずれは正で大きい）
  const frames = gaitFrames();
  const rows = buildRows(frames, 1);
  const res = analyzeSprint(rows, movingSegments(rows, 30), 1, 30, 30);
  const syncRow = res.summaryRows.find((r) => r.label === '連動のずれ');
  ok(!!syncRow, 'summary has 連動のずれ row');
  ok(syncRow && syncRow.range[0] === -50 && syncRow.range[1] === 50 && syncRow.unit === 'ms',
    'sync row guide is +-50ms', JSON.stringify(syncRow));
  ok(syncRow && near(syncRow.L, 100, 300), 'sync lag L positive (arm late in synthetic gait)', String(syncRow && syncRow.L));
  ok(syncRow && near(syncRow.R, 100, 300), 'sync lag R positive', String(syncRow && syncRow.R));
  ok(syncRow && syncRow.pctL !== null && syncRow.pctL > 5, 'sync row has cycle %', String(syncRow && syncRow.pctL));
  ok(res.sync.left.pairs >= 3 && res.sync.right.pairs >= 3, 'sync pairs >= 3 per side',
    JSON.stringify(res.sync));
  const thighCards = res.events.filter((e) => e.label.startsWith('腿上げピーク'));
  ok(thighCards.length >= 1 && thighCards.every((e) => e.lines.some((l) => l.includes('反対の腕との連動'))),
    'thigh-peak cards carry sync line', JSON.stringify(thighCards.map((e) => e.lines)));
  // 課題提示: 連動は脛より優先度が下（脛が課題のとき最優先にはならない）
  const ids = res.guidance.issues.map((g) => g.id);
  ok(ids.includes('sprint_arm_leg_sync'), 'sync issue surfaced in guidance', ids.join(','));
  ok(res.guidance.top.id !== 'sprint_arm_leg_sync' || !ids.includes('sprint_shin_back'),
    'sync issue does not outrank shin issue', ids.join(','));
  const syncIssue = res.guidance.issues.find((g) => g.id === 'sprint_arm_leg_sync');
  ok(syncIssue && syncIssue.checkMetric === 'syncLag' && syncIssue.point === '腕と反対の脚を一緒に前へ',
    'sync issue has stable check metric + point');
}


/* ============ v0.2.0: キック指標・履歴・ボール検出 ============ */
console.log('[kick] speed / gating / history / ball');
{
  // 速度換算: 足20m/s ×1.3 = 26m/s = 93.6km/h → 約94、幅 90〜101
  const est = estimateBallSpeed(20);
  ok(est.center === 94 && est.low === 90 && est.high === 101, 'ball speed range x1.25-1.40 center 1.3', JSON.stringify(est));
  ok(estimateBallSpeed(null) === null, 'ball speed null when foot speed unknown');

  // 角度ゲーティング（仕様§3）
  ok(kickGate('estSpeed', 'side') === 2 && kickGate('estSpeed', 'diag') === -1 && kickGate('estSpeed', 'rear') === -1,
    'estimated speed only from side');
  ok(kickGate('supportShin', 'side') === 2 && kickGate('supportShin', 'rear') === -1, 'shin not from rear');
  ok(kickGate('supportLat', 'side') === -1 && kickGate('supportLat', 'rear') === 1, 'lateral reference-only diag/rear');
  ok(kickGate('supportAP', 'side') === 1, 'support AP reference-only');
  ok(kickGate('lastStepSpeed', 'side') === 2 && kickGate('lastStepSpeed', 'rear') === 0, 'last-step speed rear is display-only');

  // 履歴: 同じ動画の再解析は置き換え、同じ側の前回を取る
  let hist = [];
  hist = appendHistory(hist, { date: '2026-12-01', fileKey: 'a', side: 'right', metrics: { lastStepSpeed: 3 } });
  hist = appendHistory(hist, { date: '2026-12-05', fileKey: 'b', side: 'left', metrics: { lastStepSpeed: 2 } });
  hist = appendHistory(hist, { date: '2026-12-10', fileKey: 'a', side: 'right', metrics: { lastStepSpeed: 3.5 } });
  ok(hist.length === 2, 'history replaces same file', JSON.stringify(hist));
  ok(previousSameSide(hist, 'right', 'a') === null, 'previous excludes same file');
  ok(previousSameSide(hist, 'left').metrics.lastStepSpeed === 2, 'previous same side found');
  const diff = historyDiff({ lastStepSpeed: 3.5, supportShin: 12 }, { lastStepSpeed: 3.0, supportShin: 20 });
  ok(diff.lastStepSpeed === 0.5 && diff.supportShin === -8, 'history diff signed', JSON.stringify(diff));
  ok(Object.keys(historyDiff({ a: 1 }, null)).length === 0, 'history diff empty without prev');

  // 連鎖: 合成キックでは股関節→膝→足の順序判定が返る
  const rows = buildRows(kickFrames(), 1);
  const res = analyzeKick(rows, 30, 30, { direction: 1, angle: 'side', heightCm: 170, videoW: 1000, videoH: 1000 });
  const chain = chainAnalysis(rows, res.trials[0], 30, 30);
  ok(chain.peaks.length === 3 && chain.peaks[2].label === '足', 'chain peaks thigh/shank/foot');
  ok(chain.series.every((s2) => s2.pts.length > 3), 'chain series for chart');
  ok(typeof chain.orderOk === 'boolean' && chain.judgment.length > 0, 'chain judgment text', chain.judgment);

  // 最後の一歩の開始は軸足接地より前
  const t = res.trials[0];
  ok(lastStepStart(rows, t.support, t.contact, 30) <= t.contact, 'last step start before contact');

  // ボール検出: 緑の背景に白い円 → 検出できる
  const W = 640, H = 480;
  const data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    const inBall = Math.hypot(x - 400, y - 380) < 34;
    const inLine = y > 440 && y < 448; // 白線（細長いので除外されるはず）
    if (inBall || inLine) { data[i] = 245; data[i + 1] = 245; data[i + 2] = 240; }
    else { data[i] = 40; data[i + 1] = 120; data[i + 2] = 50; }
    data[i + 3] = 255;
  }
  const found = detectBall({ data, width: W, height: H });
  ok(found && near(found.x, 0.58, 0.67) && near(found.y, 0.74, 0.84), 'ball detected at white circle', JSON.stringify(found));
  ok(found && found.confidence >= 0.62, 'ball confidence high for clean circle', String(found && found.confidence));
  // 白いものがなければ null
  const data2 = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) { data2[i * 4] = 40; data2[i * 4 + 1] = 120; data2[i * 4 + 2] = 50; data2[i * 4 + 3] = 255; }
  ok(detectBall({ data: data2, width: W, height: H }) === null, 'no ball -> null');
  // キックの場面コメント分類
  const kg = classifyEventLines([
    '軸足のすね-8°、前に倒れている。すねを後ろに倒してブレーキをかける',
    '軸足のすね14°、後ろに倒れてブレーキが効いている',
  ]);
  ok(kg.bad.length === 1 && kg.good.length === 1, 'classify kick shin lines', JSON.stringify(kg));
  ok(kg.cues.some((c) => c.includes('ブレーキをかける')), 'classify kick cue extracted', JSON.stringify(kg.cues));
}

/* ============ 解析の進捗%（段階→全体%） ============ */
console.log('[progress] stage pct mapping');
{
  ok(analysisProgressPct('prepare', 0) === 0, 'prepare start 0%');
  ok(analysisProgressPct('prepare', 1) === 5, 'prepare end 5%');
  ok(analysisProgressPct('pose', 0) === 5, 'pose start 5%');
  ok(analysisProgressPct('pose', 0.5) === 50, 'pose half 50%');
  ok(analysisProgressPct('pose', 1) === 95, 'pose end 95%');
  ok(analysisProgressPct('summarize', 0) === 95, 'summarize start 95%');
  ok(analysisProgressPct('summarize', 1) === 100, 'summarize end 100%');
  ok(analysisProgressPct('pose', 2) === 95, 'frac clamped above');
  ok(analysisProgressPct('pose', -1) === 5, 'frac clamped below');
  ok(analysisProgressPct('unknown', 0.5) === 50, 'unknown stage falls back to pose');
}


/* ============ fps自動判定（MP4/MOVコンテナ解析） ============ */
console.log('[fps] mp4 box parser');
{
  const box = (type, payload) => {
    const b = new Uint8Array(8 + payload.length);
    const v = new DataView(b.buffer);
    v.setUint32(0, b.length);
    for (let i = 0; i < 4; i++) b[4 + i] = type.charCodeAt(i);
    b.set(payload, 8);
    return b;
  };
  const u32s = (...vals) => {
    const b = new Uint8Array(vals.length * 4);
    const v = new DataView(b.buffer);
    vals.forEach((x, i) => v.setUint32(i * 4, x));
    return b;
  };
  const cat = (...parts) => {
    const b = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
    let o = 0;
    for (const p of parts) { b.set(p, o); o += p.length; }
    return b;
  };
  // mdhd version0: version/flags, creation, modification, timescale, duration
  const mdhd = (timescale) => box('mdhd', u32s(0, 0, 0, timescale, 0));
  const hdlr = (handler) => box('hdlr', cat(u32s(0, 0),
    new Uint8Array([...handler].map((c) => c.charCodeAt(0))), u32s(0, 0, 0)));
  const stts = (entries) => box('stts', u32s(0, entries.length, ...entries.flat()));
  const trak = (timescale, entries, handler = 'vide') => box('trak',
    box('mdia', cat(mdhd(timescale), hdlr(handler),
      box('minf', box('stbl', stts(entries))))));
  const mp4 = (...traks) => cat(box('ftyp', u32s(0, 0)), box('moov', cat(...traks))).buffer;

  const cases = [
    [30, 90000, [[300, 3000]]],
    [60, 60000, [[600, 1000]]],
    [120, 120000, [[1200, 1000]]],
    [240, 240000, [[2400, 1000]]],
    [59.94, 60000, [[600, 1001]]],
  ];
  for (const [want, ts, entries] of cases) {
    const got = parseMp4Fps(mp4(trak(ts, entries)));
    ok(got && near(got.fps, want - 0.05, want + 0.05), `fps ${want} parsed`, JSON.stringify(got));
  }
  // 可変フレームレート: 平均fps
  const vfr = parseMp4Fps(mp4(trak(60000, [[100, 1000], [100, 2000]])));
  ok(vfr && near(vfr.fps, 39.9, 40.1), 'vfr average fps 40', JSON.stringify(vfr));
  // 音声トラックは無視して映像トラックを読む
  const withAudio = parseMp4Fps(mp4(trak(48000, [[100, 1024]], 'soun'), trak(60000, [[600, 1000]])));
  ok(withAudio && near(withAudio.fps, 59.9, 60.1), 'audio trak skipped', JSON.stringify(withAudio));
  ok(parseMp4Fps(new ArrayBuffer(16)) === null, 'garbage -> null');
  ok(parseMp4Fps(null) === null, 'null -> null');
  ok(snapFps(29.97) === 30 && snapFps(59.94) === 60 && snapFps(119.88) === 120
    && snapFps(239.76) === 240 && snapFps(25) === 30 && snapFps(50) === 60
    && snapFps(480) === 240, 'snapFps nearest option');
  ok(snapFps(0) === null && snapFps(NaN) === null, 'snapFps invalid -> null');
}

/* ============ 骨格だけ動画・場面カードの線の太さ ============ */
console.log('[video] skeleton kind + card line width');
{
  const d = new Date(2026, 11, 12, 17, 30);
  ok(makeFilename('skeleton', 'mp4', d, 'スプリント') === 'スプリント_骨格_20261212_1730.mp4',
    'skeleton filename sprint', makeFilename('skeleton', 'mp4', d, 'スプリント'));
  ok(makeFilename('skeleton', 'mp4', d, 'キック') === 'キック_骨格_20261212_1730.mp4',
    'skeleton filename kick', makeFilename('skeleton', 'mp4', d, 'キック'));
  // drawSkeleton の線幅: widthMul=2 で芯・縁取り・関節が2倍、thin は従来通り
  const widths = [];
  const mockCtx = {
    strokeStyle: '', fillStyle: '', lineWidth: 0, lineCap: '',
    beginPath() {}, moveTo() {}, lineTo() {}, arc() {}, fill() {},
    stroke() { widths.push(this.lineWidth); },
  };
  const pts = { l_sh: [0, 0], r_sh: [10, 0], l_hip: [0, 20], r_hip: [10, 20] };
  drawSkeleton(mockCtx, pts, { scale: 1 });
  const normal = [...widths]; widths.length = 0;
  drawSkeleton(mockCtx, pts, { scale: 1, widthMul: 2 });
  const doubled = [...widths]; widths.length = 0;
  drawSkeleton(mockCtx, pts, { scale: 1, thin: true });
  const thin = [...widths];
  ok(normal.length > 0 && doubled.every((w, i) => Math.abs(w - normal[i] * 2) < 1e-9),
    'card skeleton lines 2x', JSON.stringify({ normal, doubled }));
  ok(thin[0] < normal[0], 'video overlay stays thin', JSON.stringify({ thin, normal }));
}


/* ============ 場面カードの色分け（極性） ============ */
console.log('[tone] event line polarity + table coloring');
{
  const rows = eventTableRows({ index: 0, label: '腿上げピーク（左）', red: [] },
    () => [['腿上げ', 60, 40, 55, 65], ['体幹', 7, null, 3, 10], ['股関節', 160, 160, null, null]]);
  ok(rows[0].toneL === 'good' && rows[0].toneR === 'bad', 'in-range green / out-of-range red', JSON.stringify(rows[0]));
  ok(rows[1].toneL === 'good' && rows[1].toneR === '', 'null value no color', JSON.stringify(rows[1]));
  ok(rows[2].toneL === '' && rows[2].toneR === '', 'no range no color', JSON.stringify(rows[2]));
}


console.log('[pdf] filename');
ok(pdfFilename('sprint', new Date(2026, 11, 12, 17, 40)) === 'フォーム分析結果_スプリント_20261212_1740.pdf',
  'sprint pdf filename', pdfFilename('sprint', new Date(2026, 11, 12, 17, 40)));
ok(pdfFilename('kick', new Date(2026, 0, 3, 9, 5)) === 'フォーム分析結果_キック_20260103_0905.pdf',
  'kick pdf filename', pdfFilename('kick', new Date(2026, 0, 3, 9, 5)));


console.log('[quality] assessQuality');
ok(assessQuality({ detectRate: 0.95, heightRatio: 0.6 }).length === 0, 'good filming: no warning');
ok(assessQuality({ detectRate: 0.3, heightRatio: 0.6 }).length === 1, 'low detection warns');
ok(assessQuality({ detectRate: 0.9, heightRatio: 0.1 }).length === 1, 'small person warns');
ok(assessQuality({ detectRate: 0.9, heightRatio: 0.1 })[0].includes('半分以上'), 'advice mentions half frame height');
ok(assessQuality({ detectRate: 0.2, heightRatio: 0.1 }).length === 2, 'both problems warn twice');

console.log('[notion] copy text');
{
  const result = {
    cue: '肘で後ろの壁を叩く',
    cueDesc: '肘を曲げたまま前後に振ってください。',
    notes: [{ chip: 'いい点', text: '接地位置が真下' }, { chip: '悪い点', text: '肘が伸びている' }],
    guidance: { issues: [
      { rank: 1, label: '肘が伸びている', valueText: '肘 左151°', drill: '壁タッチドリル', point: '肘で後ろの壁を叩く', pointDesc: '説明', checkText: '肘角度' },
      { rank: 2, label: '脛が寝ている', valueText: '脛 -30°', drill: '真下置きドリル', point: '真下に置いて、すぐ離す', pointDesc: '', checkText: '脛角度' },
      { rank: 3, label: '腿上げ不足', valueText: '腿上げ 45°', drill: 'Aマーチ', point: '膝を前に引き上げる', pointDesc: '', checkText: '腿上げ' },
    ] },
    summaryRows: [
      { label: '腿上げピーク中央値', L: 64, R: 75.8, range: [55, 65], unit: '°' },
      { label: '接地時膝角度', L: 157.3, R: 149.2, range: [150, 170], unit: '°' },
      { label: '肘角度中央値', L: 151.1, R: 144.8, range: [90, 120], unit: '°' },
    ],
    extraRows: [{ label: 'ピッチ推定', value: 200, range: [180, 200], unit: ' spm' }],
    sync: null,
  };
  const txt = buildNotionText({ mode: 'sprint', result, fileName: 'run1.mp4', date: new Date(2026, 11, 12) });
  ok(txt.includes('名前：2026-12-12 スプリント'), 'notion name field');
  ok(txt.includes('アプリ：フォーム分析'), 'notion app field');
  ok(txt.includes('種目・モード：スプリント'), 'notion mode field');
  ok(txt.includes('腿上げ角度：69.9'), 'notion thigh representative', txt.split('\n').find((l) => l.includes('腿上げ角度')));
  ok(txt.includes('課題1位：肘が伸びている'), 'notion top issue');
  ok(txt.includes('意識ポイント：肘で後ろの壁を叩く'), 'notion cue field');
  ok(txt.includes('映像ファイル名：run1.mp4'), 'notion file name');
  ok(txt.includes('数値JSON：{'), 'notion metrics json');
  ok(txt.includes('1. 1位：肘が伸びている') && txt.includes('3. 3位：腿上げ不足'), 'notion ranking');
  ok(txt.includes('- おすすめドリル：Aマーチ'), 'notion: drill for 3rd issue too');
  ok((txt.match(/意識ポイント「/g) || []).length === 1, 'notion: cue only from #1 in ranking');
  {
    const jsonLine = txt.split('\n').find((l) => l.startsWith('- 数値JSON：'));
    const parsed = JSON.parse(jsonLine.replace('- 数値JSON：', ''));
    ok(Array.isArray(parsed.issues) && parsed.issues.length === 3
      && parsed.issues[2].rank === 3 && parsed.issues[2].drill === 'Aマーチ'
      && parsed.issues[0].point === '肘で後ろの壁を叩く' && parsed.issues[1].point === null,
      'notion: issues array in JSON with rank/drill');
  }
  ok(txt.includes('| 腿上げピーク中央値 |'), 'notion metrics table');
  const kickTxt = buildNotionText({
    mode: 'kick', fileName: 'kick.mp4', date: new Date(2026, 11, 12),
    result: {
      cue: '軸足はボールの真横に置く', cueDesc: '説明', notes: [],
      guidance: { issues: [{ rank: 1, label: '軸足位置', valueText: '前後 -8cm', drill: '杭打ち', point: '軸足はボールの真横に置く', pointDesc: '', checkText: '軸足位置' }] },
      summaryRows: [{ label: '軸足のすね', value: -5, diff: 2, unit: '°' }],
      kick: { estBall: { center: 82, low: 79, high: 88 }, swingSpeedMs: 17.5, lastStepSpeed: 3.2, supportShin: -5, sideLabel: '右足', trials: 1, angleLabel: '真横', chain: null },
    },
  });
  ok(kickTxt.includes('推定球速kmh：82'), 'notion kick ball speed');
  ok(kickTxt.includes('種目・モード：キック'), 'notion kick mode');
}

console.log('[black frame detection]');
{
  const black = new Uint8ClampedArray(32 * 18 * 4);
  for (let i = 3; i < black.length; i += 4) black[i] = 255;
  ok(isBlackPixels(black) === true, 'all black is black');
  const scene = new Uint8ClampedArray(32 * 18 * 4);
  for (let i = 0; i < scene.length; i += 4) {
    scene[i] = 90; scene[i + 1] = 140; scene[i + 2] = 70; scene[i + 3] = 255;
  }
  ok(isBlackPixels(scene) === false, 'grass scene is not black');
  const dark = new Uint8ClampedArray(32 * 18 * 4);
  for (let i = 0; i < dark.length; i += 4) {
    const v = (i / 4) % 2 ? 30 : 5;
    dark[i] = v; dark[i + 1] = v; dark[i + 2] = v; dark[i + 3] = 255;
  }
  ok(isBlackPixels(dark) === false, 'dark but varied is not black');
}

console.log('[effective sample fps / leg swap / speed sanity]');
{
  ok(effectiveSampleFps(30, 60, 60) === 30, 'normal 60fps video is realtime');
  ok(effectiveSampleFps(30, 120, 120) === 30, 'normal 120fps video is realtime');
  ok(effectiveSampleFps(30, 240, 30) === 240, '240 slow-mo played at 30');
  ok(effectiveSampleFps(30, 120, 30) === 120, '120 slow-mo played at 30');
  ok(effectiveSampleFps(30, 240, null) === 30, 'unknown playback assumes realtime');
  ok(sampleFpsFor(60, 59.94) === 60, '60fps material sampled at 60/s');
  ok(sampleFpsFor(30, 30) === 30, '30fps material sampled at 30/s');
  ok(sampleFpsFor(240, 30) === 60, '240 slow-mo sampled at 60/s playback');
  ok(sampleFpsFor(120, 120) === 60, '120fps capped at 60/s');
  ok(estimateBallSpeed(78.8) === null, 'absurd foot speed held');
  ok(estimateBallSpeed(20) !== null, 'plausible foot speed shown');
  const prev = {
    l_hip:{x:.45,y:.5}, r_hip:{x:.55,y:.5},
    l_knee:{x:.40,y:.7}, r_knee:{x:.60,y:.7},
    l_ank:{x:.35,y:.9}, r_ank:{x:.65,y:.9},
    l_heel:{x:.35,y:.92}, r_heel:{x:.65,y:.92},
    l_foot:{x:.33,y:.92}, r_foot:{x:.67,y:.92},
  };
  // labels swapped in current frame (left leg reported on right side)
  const swapped = {
    l_hip:{x:.55,y:.5}, r_hip:{x:.45,y:.5},
    l_knee:{x:.62,y:.7}, r_knee:{x:.38,y:.7},
    l_ank:{x:.67,y:.9}, r_ank:{x:.33,y:.9},
    l_heel:{x:.67,y:.92}, r_heel:{x:.33,y:.92},
    l_foot:{x:.69,y:.92}, r_foot:{x:.31,y:.92},
  };
  const fixed = correctLegSwap(prev, swapped);
  ok(Math.abs(fixed.l_ank.x - .33) < .001, 'leg swap corrected');
  const normal = { ...prev, l_ank:{x:.36,y:.9}, r_ank:{x:.64,y:.9} };
  ok(correctLegSwap(prev, normal) === normal, 'normal frame untouched');
}

/* ============ v0.2.6: インパクト精密化と時刻ジッタ耐性 ============ */
console.log('[kick] impact refinement / iOS timing jitter');
{
  // ボール最接近フレームを選ぶ（速度ピークより後でも）
  const rows = [];
  for (let i = 0; i < 90; i++) {
    rows.push({
      right_toe_full_x: 300 + i * 8, right_toe_full_y: 850,
      leg_full_px: 400, time_actual_s: i / 30,
    });
  }
  // ボールは x=300+54*8=732。ピーク候補52でも最接近54を選ぶ
  const imp = refineImpact(rows, 'right', 52, 40, 30, { x: 0.732, y: 0.85 }, 1000, 1000, null);
  ok(imp === 54, 'impact refined to closest approach to ball', String(imp));
  // ボールが遠すぎる（誤検出）場合は減速フォールバック
  const speeds = new Array(90).fill(1); speeds[52] = 10; speeds[53] = 9; speeds[54] = 5;
  const imp2 = refineImpact(rows, 'right', 52, 40, 30, { x: 0.05, y: 0.1 }, 1000, 1000, speeds);
  ok(imp2 === 53, 'impact refined by deceleration when ball implausible', String(imp2));

  // iOSシークの「重複→跳び」ジッタでも速度が跳ね上がらない
  const base = analyzeKick(buildRows(kickFrames(), 1), 30, 30,
    { direction: 1, angle: 'side', heightCm: 170, videoW: 1000, videoH: 1000 });
  const jittered = kickFrames();
  jittered.forEach((fr, i) => {
    // 提示時刻が名目から最大1サンプル遅れるパターン
    fr.tActual = Math.max(0, (i - (i % 3 === 2 ? 1 : 0))) / 30;
  });
  const jit = analyzeKick(buildRows(jittered, 1), 30, 30,
    { direction: 1, angle: 'side', heightCm: 170, videoW: 1000, videoH: 1000 });
  ok(jit.trials.length >= 1, 'kick detected under timing jitter', 'trials=' + jit.trials.length);
  if (base.trials.length && jit.trials.length) {
    const ratio = jit.trials[0].footSpeedPeak / base.trials[0].footSpeedPeak;
    ok(ratio < 1.35, 'foot speed not inflated by timing jitter', 'ratio=' + ratio.toFixed(2));
    ok(Math.abs(jit.trials[0].impact - base.trials[0].impact) <= 3,
      'impact stable under timing jitter',
      `${base.trials[0].impact} -> ${jit.trials[0].impact}`);
  }
}

console.log('[ball motion reverse detection]');
{
  // 静止ボール(0.4,0.6)が t=1.0 から右へ飛び、背景の静止物(0.85,0.4)は
  // ずっと動かない合成映像。逆算検出は動いた方だけを拾うはず。
  const W = 320, H = 180, fps = 30;
  const frames = [];
  for (let i = 0; i < 60; i++) {
    const gray = new Uint8Array(W * H).fill(60);
    const draw = (cx, cy, r, v) => {
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        if ((x - cx * W) ** 2 + (y - cy * H) ** 2 < (r * W) ** 2) gray[y * W + x] = v;
      }
    };
    draw(0.85, 0.4, 0.03, 220); // 背景のボール置き場（静止）
    const t = i / fps;
    if (t < 1.0) draw(0.4, 0.6, 0.025, 230);
    else draw(0.4 + (t - 1.0) * 1.2, 0.6 - (t - 1.0) * 0.35, 0.025, 230);
    frames.push({ t, gray, w: W, h: H });
  }
  const found = detectBallByMotion(frames, { staticCandidates: [{ x: 0.85, y: 0.4 }] });
  ok(found && Math.abs(found.x - 0.4) < 0.05 && Math.abs(found.y - 0.6) < 0.06,
    'motion detection finds kicked ball pre-motion position', JSON.stringify(found));
  ok(found && Math.abs(found.tMotion - 1.0) < 0.12,
    'motion start time near kick moment', found && String(found.tMotion));
  // 何も動かない映像では null
  const still = frames.slice(0, 20).map((f) => ({ ...f, gray: frames[0].gray }));
  ok(detectBallByMotion(still) === null, 'no motion -> null');
  // refineImpact: 動き出し時刻があればそこに固定される
  const rows = Array.from({ length: 80 }, (_, i) => ({
    right_toe_full_x: 100 + i * 5, right_toe_full_y: 800, leg_full_px: 400,
    time_actual_s: i / 30,
  }));
  const impM = refineImpact(rows, 'right', 50, 40, 30, null, 1000, 1000, null, 54);
  ok(impM === 54, 'impact fixed to ball motion start', String(impM));
  // インパクト定義: 表示フレームはボールが動く前の最後のフレーム
  ok(found && found.tImpactFrame < found.tMotion
    && Math.abs(found.tImpactFrame - (1.0 - 1 / 30)) < 0.04
    && found.tImpact > found.tImpactFrame && found.tImpact < found.tMotion,
    'impact frame is last frame before ball motion', JSON.stringify(found));
  // 人物領域マスク: 速く動く脚先の塊があっても、人物矩形を消せば
  // 残ったボールだけが同定される
  const frames2 = [];
  for (let i = 0; i < 60; i++) {
    const gray = new Uint8Array(W * H).fill(60);
    const draw = (cx, cy, r, v) => {
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        if ((x - cx * W) ** 2 + (y - cy * H) ** 2 < (r * W) ** 2) gray[y * W + x] = v;
      }
    };
    const t = i / fps;
    // 人物（脚先）が左から速く横切る
    draw(0.1 + t * 0.45, 0.45, 0.035, 200);
    if (t < 1.0) draw(0.4, 0.6, 0.025, 230);
    else draw(0.4 + (t - 1.0) * 1.2, 0.6 - (t - 1.0) * 0.35, 0.025, 230);
    frames2.push({ t, gray, w: W, h: H });
  }
  const personBoxes = frames2.map((f) => ({
    t: f.t, x0: 0.1 + f.t * 0.45 - 0.06, x1: 0.1 + f.t * 0.45 + 0.06,
    y0: 0.15, y1: 0.52,
  }));
  const masked = detectBallByMotion(frames2, { personBoxes });
  ok(masked && masked.personMasked
    && Math.abs(masked.x - 0.4) < 0.06 && Math.abs(masked.y - 0.6) < 0.07,
    'person mask isolates ball from moving person', JSON.stringify(masked));
}

console.log('[combined ball speed]');
{
  const foot = { center: 73, low: 70, high: 79 };
  const agree = combineBallSpeed(foot, 18.7); // 67km/h
  ok(agree && agree.method === 'both-agree' && agree.low <= 68 && agree.high >= 73,
    'agreeing methods narrow range containing both', JSON.stringify(agree));
  const disagree = combineBallSpeed(foot, 27); // 97km/h
  ok(disagree && disagree.method === 'both-disagree' && disagree.high >= 97,
    'disagreeing methods widen range', JSON.stringify(disagree));
  ok(combineBallSpeed(foot, 40) === null, 'extreme disagreement -> hold');
  ok(combineBallSpeed(null, 20).method === 'ball', 'ball only');
  ok(combineBallSpeed(foot, null).method === 'foot', 'foot only');
}

console.log('[perfect form / maintain]');
{
  const txt = buildNotionText({
    mode: 'kick', fileName: 'kick.mp4', date: new Date(2026, 11, 12),
    result: {
      cue: '最後の一歩とブレーキを毎回同じに', cueDesc: '説明', notes: [],
      guidance: { issues: [], maintain: true, top: { label: '大きな崩れなし' } },
      summaryRows: [],
      kick: { estBall: { center: 82, low: 79, high: 88 }, swingSpeedMs: 17.5, lastStepSpeed: 3.2, supportShin: 5, sideLabel: '右足', trials: 1, angleLabel: '真横', chain: null },
    },
  });
  ok(txt.includes('大きな課題なし'), 'notion: no invented issue when form is good');
  ok(!txt.includes('課題1位'), 'notion: no top issue field when maintain');
  ok(!txt.includes('独自の計算式'),
    'notion: speed disclaimer removed (user decision)');
  const widened = combineBallSpeed({ center: 73, low: 70, high: 79 }, 18.7, { depthSuspected: true });
  ok(widened && widened.note && widened.low < 64 && widened.high > 77,
    'depth suspected widens range with note', JSON.stringify(widened));
}

console.log('[impact soft wording consistency]');
{
  const kneeOnly = impactSoftWording(true, false);
  ok(kneeOnly.point === '膝が伸びた位置で当てる' && kneeOnly.pointDesc.includes('伸び切る手前') && !kneeOnly.label.includes('足首が曲がる'),
    'knee bad / ankle good: cue names knee only', JSON.stringify(kneeOnly));
  const ankleOnly = impactSoftWording(false, true);
  ok(ankleOnly.point === '足首を固めて当てる',
    'ankle bad / knee good: cue names ankle only', JSON.stringify(ankleOnly));
  const both = impactSoftWording(true, true);
  ok(both.point === '膝が伸びた位置で、足首を固めて当てる',
    'both bad: combined cue', JSON.stringify(both));
}

console.log('[camera angle auto]');
{
  const rows = (v, hip) => Array.from({ length: 30 }, () => ({
    shoulder_width_ratio: v, hip_width_ratio: hip,
  }));
  ok(classifyCameraAngle(rows(0.15, 0.05)).angle === 'side', 'narrow shoulders -> side');
  ok(classifyCameraAngle(rows(0.47, 0.2)).angle === 'diag', 'mid shoulders -> diag');
  ok(classifyCameraAngle(rows(0.85, 0.38)).angle === 'rear', 'wide shoulders+hips -> rear');
  ok(classifyCameraAngle(rows(0.8, 0.08)).angle === null,
    'wide shoulders but narrow hips -> not rear (uncertain)');
  ok(classifyCameraAngle(rows(null)) === null, 'no data -> null');
  // 長い動画: 大半はカメラ向きで立っているが、助走中（腰が横移動）は真横
  const longSide = [];
  for (let i = 0; i < 90; i++) {
    longSide.push({ shoulder_width_ratio: 0.8, hip_width_ratio: 0.36,
      hip_full_x: 500, leg_full_px: 300, time_actual_s: i / 10 });
  }
  for (let i = 0; i < 20; i++) {
    longSide.push({ shoulder_width_ratio: 0.25, hip_width_ratio: 0.08,
      hip_full_x: 500 + i * 60, leg_full_px: 300, time_actual_s: 9 + i / 10 });
  }
  const longRes = classifyCameraAngle(longSide);
  ok(longRes.angle === 'side' && longRes.diag.moving,
    'long video standing + side approach -> side', JSON.stringify(longRes));
}

console.log('[kicking foot pre-estimate]');
{
  // 右つま先がボール（500,850）へ速く近づき、左つま先はボールの横で静止
  const rows = Array.from({ length: 20 }, (_, i) => ({
    time_actual_s: i / 10,
    leg_full_px: 100,
    right_toe_full_x: 200 + i * 16, right_toe_full_y: 850,
    left_toe_full_x: 470, left_toe_full_y: 850,
  }));
  const est = estimateKickingFoot(rows, {
    fpsSample: 10, ball: { x: 0.5, y: 0.85 }, ballMotionTime: 1.9,
    videoW: 1000, videoH: 1000,
  });
  ok(est && est.side === 'right', 'fast foot approaching ball -> right', JSON.stringify(est));
  const still = Array.from({ length: 20 }, (_, i) => ({
    time_actual_s: i / 10, leg_full_px: 400,
    right_toe_full_x: 500, right_toe_full_y: 850,
    left_toe_full_x: 470, left_toe_full_y: 850,
  }));
  ok(estimateKickingFoot(still, { fpsSample: 10 }) === null, 'no movement -> null');
  ok(estimateKickingFoot([], { fpsSample: 10 }) === null, 'empty rows -> null');
}

console.log('[ball plausibility]');
{
  const good = { x: 0.46, y: 0.56, r: 0.03, trackFrames: 5, confidence: 0.67, fitResidual: 0.003 };
  ok(isPlausibleBall(good), 'fixture-like detection plausible');
  ok(!isPlausibleBall({ ...good, y: 0.15 }), 'upper area rejected');
  ok(!isPlausibleBall({ ...good, confidence: 0.5 }), 'low confidence rejected');
  ok(!isPlausibleBall({ ...good, fitResidual: 0.08 }), 'wild track rejected');
  ok(!isPlausibleBall(null), 'null rejected');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
