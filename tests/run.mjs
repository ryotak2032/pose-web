/* 合成ランドマークによるユニットテスト
 * 実行: node tests/run.mjs
 */
import { buildRows, directionFromHipFull, createCropTracker, searchCrops, firstDetectedIndex } from '../js/metrics.js';
import { parseModeParam } from '../js/config.js';
import { gateConfigured, hashMatches } from '../js/gate.js';
import { movingSegments, analyzeSprint, analyzeShoot, holdJudgment } from '../js/analysis.js';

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
  const cad = res.extraRows.find((r) => r.label === 'ピッチ推定');
  ok(near(cad.value, 100, 145), 'cadence ~120', String(cad.value));
  const thighRow = res.summaryRows.find((r) => r.label === '腿上げピーク中央値');
  ok(near(thighRow.L, 52, 68), 'thigh median L ~62', String(thighRow.L));
  ok(res.metricFn(res.events[0].index, res.events[0].label).length === 6, 'metricFn returns 6 rows');
  ok(res.cue.startsWith('意識ポイント：'), 'cue shows 意識ポイント', res.cue);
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
}

{
  // 左右反転（右→左に走る）でも符号が正しくなる
  const frames = gaitFrames(180, true);
  const dir = directionFromHipFull(frames);
  ok(dir === -1, 'direction -1 (right-to-left)');
  const rows = buildRows(frames, dir);
  ok(near(rows[7].left_thigh_lift_deg, 55, 68), 'mirrored thigh lift still forward-positive', String(rows[7].left_thigh_lift_deg));
}

/* ============ シュート合成キック ============ */
console.log('[shoot] synthetic kick');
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
  ok(segs.length >= 1, 'shoot motion segment found', JSON.stringify(segs));
  const res = analyzeShoot(rows, 30, 30, segs);
  ok(res.trials.length >= 1, 'shoot trial detected', 'trials=' + res.trials.length);
  const t = res.trials[0];
  ok(t.kick === 'right', 'kick side = right', t.kick);
  ok(t.contact < t.backswing && t.backswing < t.impact && t.impact <= t.follow,
    'event order contact<backswing<impact<=follow',
    `${t.contact},${t.backswing},${t.impact},${t.follow}`);
  ok(near(t.impact, 46, 58), 'impact near frame 52', String(t.impact));
  ok(t.footSpeedPeak > 2, 'foot speed peak > 2 leg/s', String(t.footSpeedPeak));
  ok(res.events.length === 4, '4 events for 1 trial', String(res.events.length));
  ok(res.events.every((e) => e.lines.length >= 1), 'shoot events have comments');
  ok(res.summaryRows.length > 0, 'shoot summary rows exist');
  ok(near(t.metrics.impactKnee, 150, 180), 'impact knee ~165', String(t.metrics.impactKnee));
  ok(res.guidance && res.guidance.top && res.guidance.provisional === true, 'shoot guidance present (provisional)');
  ok(res.cue.startsWith('意識ポイント：'), 'shoot cue shows 意識ポイント', res.cue);
  const supAtContact = res.metricFn(t.contact, '軸足接地（左軸）').find((r) => r[0] === '軸足膝');
  ok(supAtContact[3] === 130, 'shoot support knee range at contact event');
  const supAtImpact = res.metricFn(t.impact, 'インパクト（推定・右蹴り）').find((r) => r[0] === '軸足膝');
  ok(supAtImpact[3] === null, 'shoot support knee has no range at impact');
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
  ok(res.cue === '意識ポイント：膝の下に足を落とす', 'cue is shin 意識ポイント', res.cue);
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
  ok(parseModeParam('?mode=shoot') === 'shoot', '?mode=shoot selects shoot');
  ok(parseModeParam('?mode=sprint') === 'sprint', '?mode=sprint selects sprint');
  ok(parseModeParam('') === 'sprint', 'missing mode defaults to sprint');
  ok(parseModeParam('?mode=unknown') === 'sprint', 'invalid mode defaults to sprint');
  ok(parseModeParam('?foo=1&mode=shoot') === 'shoot', 'mode found among other params');
}

/* ============ パスワードゲート ============ */
console.log('[gate] password gate');
{
  const H = 'a'.repeat(64);
  ok(hashMatches(H, H) === true, 'matching hash opens');
  ok(hashMatches('b'.repeat(64), H) === false, 'different hash rejected');
  ok(hashMatches(H, 'SET_BEFORE_DEPLOY') === false, 'placeholder hash fails closed');
  ok(hashMatches(H, '') === false, 'empty hash fails closed');
  ok(gateConfigured(H) === true, '64-hex hash is configured');
  ok(gateConfigured('SET_BEFORE_DEPLOY') === false, 'placeholder is not configured');
  ok(gateConfigured('') === false && gateConfigured(undefined) === false, 'missing hash is not configured');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
