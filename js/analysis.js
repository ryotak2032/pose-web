/* =====================================================================
 * analysis.js — 動作区間・イベント検出・代表選別・コメント生成・集計
 *
 * pose-app/scripts/common.py（moving_segments）、
 * sprint_analysis.py、shoot_analysis.py を移植。
 * しきい値・目安・文言の調整は config.js 側で行う。
 *
 * fps の扱い:
 *   fpsSample … サンプリングレート（通常30）。検出ウィンドウ等の
 *               「フレーム数」換算に使う。
 *   fpsReal   … 撮影fps（スローモーション補正）。ピッチ・足部速度など
 *               実時間に依存する量の換算に使う。
 *   通常撮影（30fps）では両者は一致し、Python版と同等になる。
 * ===================================================================== */
import { SPRINT, KICK, APP } from './config.js';
import {
  fnum, col, finiteVals, median, mean, percentile, smoothArr, medAt,
  strictPeaks, interp, movingAvg, gradient,
} from './metrics.js';

const TOL = APP.judgeToleranceDeg;
const fmt0 = (v) => (v === null || v === undefined ? '—' : Math.round(v) + '°');
const fmtSigned = (v) => (v === null || v === undefined ? '—' : (v >= 0 ? '+' : '') + v.toFixed(2));

/* ---------- 動作区間（分析範囲） ----------
 * アップロードされた動画のうち「動いている部分」だけを分析範囲にする。
 * 立っている部分・はっきりした減速・歩き戻しは除く（PoseToolと同じ規則）。
 * 動きの信号は腰の移動速度（脚長/秒に正規化、平滑化済み）。
 * 開始/終了はヒステリシス（開始しきい値 > 終了しきい値）で決める。
 * 動いている部分が見つからなければ空配列を返す。
 */
export function motionSignal(rows, fps) {
  const hx = col(rows, 'hip_full_x');
  const hy = col(rows, 'hip_full_y');
  const legMed = median(col(rows, 'leg_full_px')) || 0;
  if (finiteVals(hx).length < 2 || legMed <= 0) return rows.map(() => NaN);
  const k = Math.max(1, Math.round(fps * 0.25));
  const xs = movingAvg(interp(hx), k);
  const ys = movingAvg(interp(hy), k);
  const gx = gradient(xs), gy = gradient(ys);
  return rows.map((_, i) => (isFinite(hx[i]) && isFinite(hy[i])
    ? Math.hypot(gx[i], gy[i]) * fps / legMed
    : NaN));
}

export function movingSegments(rows, fps) {
  const n = rows.length;
  const M = APP.motion;
  const sp = motionSignal(rows, fps);
  const spOk = finiteVals(sp);
  let cand = [];
  if (spOk.length >= 2) {
    const hi = Math.max(M.hiAbsLegPerSec, percentile(spOk, 95) * M.hiRatio);
    const lo = hi * M.loRatio;
    const confirm = Math.max(1, M.confirmFrames);
    // ヒステリシス: hi超えが confirm フレーム続いたら開始、lo未満が続いたら終了
    const segs = [];
    let on = false, start = 0, runHi = 0, runLo = 0, hiStart = 0, loStart = 0;
    for (let i = 0; i < n; i++) {
      const v = isFinite(sp[i]) ? sp[i] : 0;
      if (!on) {
        if (v >= hi) { if (runHi === 0) hiStart = i; runHi++; } else runHi = 0;
        if (runHi >= confirm) { on = true; start = hiStart; runLo = 0; }
      } else {
        if (v < lo) { if (runLo === 0) loStart = i; runLo++; } else runLo = 0;
        if (runLo >= confirm) { segs.push([start, loStart]); on = false; runHi = 0; }
      }
    }
    if (on) segs.push([start, n]);
    // 短い途切れを繋ぎ、短すぎる区間を捨てる
    const merged = [];
    for (const sg of segs) {
      if (merged.length && sg[0] - merged[merged.length - 1][1] < fps * M.mergeGapSec) {
        merged[merged.length - 1][1] = sg[1];
      } else merged.push([sg[0], sg[1]]);
    }
    cand = merged.filter((sg) => sg[1] - sg[0] >= fps * M.minSegSec);
    // 歩き戻し等の遅い区間は分析しない（最速区間との速度比で判定）
    if (cand.length) {
      const meds = cand.map((sg) => median(sp.slice(sg[0], sg[1])) ?? 0);
      const fastest = Math.max(...meds);
      const kept = cand.filter((sg, i) => meds[i] >= fastest * M.keepRatio);
      if (kept.length) cand = kept;
    }
  }
  // 腿上げピークの集まりで区間を絞る（減速の尾を切り、脚が動いている範囲に寄せる）。
  // 腰の移動が小さい動き（その場のAマーチ等）でも、腿上げがあれば拾える。
  const th = rows.map((r) => Math.max(fnum(r, 'left_thigh_lift_deg') || 0, fnum(r, 'right_thigh_lift_deg') || 0));
  if (finiteVals(th).length >= 10 && Math.max(...th) >= 40) {
    const w = Math.max(2, Math.round(fps * 0.08));
    const peaks = [];
    for (let i = 0; i < n; i++) {
      if (th[i] < 40) continue;
      let mx = -Infinity;
      for (let j = Math.max(0, i - w); j < Math.min(n, i + w + 1); j++) if (th[j] > mx) mx = th[j];
      if (th[i] >= mx && (!peaks.length || i - peaks[peaks.length - 1] > fps * 0.25)) peaks.push(i);
    }
    const margin = Math.round(fps * 0.6);
    const groupPeaks = (inside) => {
      const groups = [[inside[0]]];
      for (let q = 1; q < inside.length; q++) {
        const p = inside[q];
        const last = groups[groups.length - 1];
        if (p - last[last.length - 1] > fps * 2.5) groups.push([p]);
        else last.push(p);
      }
      return groups.filter((g) => g.length >= 3)
        .map((g) => [Math.max(0, g[0] - margin), Math.min(n, g[g.length - 1] + margin)]);
    };
    if (cand.length) {
      const kept = [];
      for (const [a, b] of cand) {
        const inside = peaks.filter((p) => p >= a && p < b);
        if (inside.length >= 3) kept.push(...groupPeaks(inside));
      }
      if (kept.length) return kept;
    } else if (peaks.length >= 3) {
      const kept = groupPeaks(peaks);
      if (kept.length) return kept;
    }
  }
  const pad = Math.round(fps * APP.motion.padSec);
  return cand.map(([a, b]) => [Math.max(0, a - pad), Math.min(n, b + pad)]);
}

/* 分析範囲を秒で返す（画面表示用） */
export function segmentTimes(rows, segments) {
  return (segments || []).map(([a, b]) => [
    rows[Math.max(0, a)] ? rows[Math.max(0, a)].time_s : 0,
    rows[Math.min(rows.length - 1, b - 1)] ? rows[Math.min(rows.length - 1, b - 1)].time_s : 0,
  ]);
}

/* =====================================================================
 * スプリント
 * ===================================================================== */
/* 接地フレーム（イベント検出と集計で共通）。
 * 元動画座標の足首yの局所最大を接地とし、プラトーの先頭（初期接地）まで戻す。
 * クロップ追従で平坦化するクロップ内座標は使わない。
 */
export function contactFrames(rows, side, inSeg, fps) {
  const MC = SPRINT.metricContacts;
  const ys = [];
  rows.forEach((r, i) => {
    if (!inSeg[i]) return;
    const y = fnum(r, side + '_foot_full_y');
    if (y !== null) ys.push([i, y]);
  });
  if (ys.length < 5) return [];
  const floor = percentile(ys.map(([, y]) => y), 65);
  const legMed = median(col(rows, 'leg_full_px')) || 0;
  const band = Math.max(2, legMed * 0.02);
  const cs = [];
  const minGap = Math.max(MC.minGapFrames, Math.round(fps * MC.minGapSec));
  for (let k = 2; k < ys.length - 2; k++) {
    const [fr, y] = ys[k];
    if (y < floor) continue;
    if (!(y >= ys[k - 1][1] && y >= ys[k + 1][1] && y >= ys[k - 2][1] && y >= ys[k + 2][1])) continue;
    // プラトーの先頭まで戻す（初期接地に寄せる）
    let j = k;
    while (j > 0 && ys[j - 1][1] >= y - band && ys[j - 1][0] === ys[j][0] - 1) j--;
    const cfr = ys[j][0];
    if (!cs.length || cfr - cs[cs.length - 1] >= minGap) cs.push(cfr);
  }
  return cs;
}

/* 接地と接地の間（＋区間の端）の腿上げ最大フレーム */
export function thighPeakFrames(rows, side, contacts, segments) {
  const peaks = [];
  const bounds = [];
  for (const [a, b] of segments || []) {
    const cs = contacts.filter((c) => c >= a && c < b);
    const pts = [a, ...cs, b];
    for (let q = 0; q + 1 < pts.length; q++) bounds.push([pts[q], pts[q + 1]]);
  }
  // 位置は軽く平滑化した信号で決め（単発ノイズ回避）、値は生値で取る
  const raw = col(rows, side + '_thigh_lift_deg');
  const th = smoothArr(raw, 1);
  for (const [a, b] of bounds) {
    let best = -1, bestV = -Infinity;
    for (let i = a; i < b; i++) {
      const v = th[i];
      if (isFinite(v) && v > bestV) { bestV = v; best = i; }
    }
    if (best < 0 || bestV < SPRINT.detect.thighFloor) continue;
    let val = -Infinity;
    for (let i = Math.max(a, best - 1); i <= Math.min(b - 1, best + 1); i++) {
      if (isFinite(raw[i]) && raw[i] > val) val = raw[i];
    }
    if (val >= SPRINT.detect.thighFloor) peaks.push({ index: best, value: val });
  }
  return peaks;
}

/* 腕振り出し（手首が肩に対して最も前に出た瞬間）のフレーム。
 * イベント検出と連動のずれの計算で共通に使う。分析範囲の外は対象にしない。 */
export function armForwardPeakFrames(rows, side, direction, segments, fps) {
  const D = SPRINT.detect;
  const inSeg = new Array(rows.length).fill(false);
  for (const [a, b] of segments || []) for (let i = Math.max(0, a); i < Math.min(rows.length, b); i++) inSeg[i] = true;
  const win = Math.max(3, Math.round(fps * D.winFactor));
  const wx = smoothArr(col(rows, side + '_wrist_x_rel_shoulder_norm'))
    .map((v, i) => (inSeg[i] ? v * direction : NaN));
  if (finiteVals(wx).length < 10) return [];
  const floor = percentile(wx, D.wristPct);
  return strictPeaks(wx, win, D.wristProm, floor);
}

/* 腕と脚の連動ペアリング（純粋関数）。
 * thighTimesMs: 腿上げピーク時刻（ms、昇順）, armTimesMs: 反対腕の振り出しピーク時刻（ms、昇順）
 * cycleMs: 同側の歩行サイクル（ms）。許容幅は ±0.5サイクル。
 *   サイクルが推定できない（null）場合は ±fallbackWindowMs。
 * 各腿上げピークに最も近い未使用の腕ピークを対応付け、ずれ = 腕 − 腿（ms）を返す。
 * 正 = 腕が遅れている、負 = 腕が早い。対応付かないピークは捨てる。
 */
export function pairSyncLags(thighTimesMs, armTimesMs, cycleMs, fallbackWindowMs = SPRINT.sync.fallbackWindowMs) {
  const win = (cycleMs && cycleMs > 0) ? cycleMs / 2 : fallbackWindowMs;
  const used = new Array(armTimesMs.length).fill(false);
  const pairs = [];
  for (const t of thighTimesMs) {
    let best = -1, bestAbs = Infinity;
    for (let j = 0; j < armTimesMs.length; j++) {
      if (used[j]) continue;
      const d = armTimesMs[j] - t;
      if (Math.abs(d) <= win && Math.abs(d) < bestAbs) { best = j; bestAbs = Math.abs(d); }
    }
    if (best >= 0) {
      used[best] = true;
      pairs.push({ thighMs: t, armMs: armTimesMs[best], lagMs: armTimesMs[best] - t });
    }
  }
  return pairs;
}

/* 連動のずれの表示文（場面カード・イベント動画パネルで共用） */
export function syncLagLine(lagMs) {
  const guide = SPRINT.sync.guideMs;
  const v = Math.round(lagMs);
  const signed = (v >= 0 ? '+' : '') + v + 'ms';
  if (Math.abs(v) <= guide) return `反対の腕との連動：ずれ ${signed}（ほぼ同時）`;
  if (v > guide) return `反対の腕との連動：ずれ ${signed}（腕が遅れている）。腕と反対の脚を一緒に前へ`;
  return `反対の腕との連動：ずれ ${signed}（腕が早い）。腕と反対の脚を一緒に前へ`;
}

function detectSprintEvents(rows, fps, direction, segments) {
  const D = SPRINT.detect;
  const events = new Map();
  // 分析範囲の外は検出対象にしない（ピーク判定の基準も範囲内で取る）
  const inSeg = new Array(rows.length).fill(false);
  for (const [a, b] of segments || []) for (let i = Math.max(0, a); i < Math.min(rows.length, b); i++) inSeg[i] = true;
  const legMed = median(col(rows, 'leg_full_px')) || 0;
  const drop = legMed > 0 ? legMed * D.toeOffDropFullRatio : 8;
  for (const [side, s] of [['left', 'l'], ['right', 'r']]) {
    const sj = s === 'l' ? '左' : '右';
    const ay = smoothArr(col(rows, side + '_ankle_full_y'));
    const contacts = contactFrames(rows, side, inSeg, fps);
    for (const i of contacts) {
      events.set(i, '接地（' + sj + '）');
      // 離地: 接地後の足首y最大から drop 以上下がった最初のフレーム
      const peakEnd = Math.min(ay.length, i + Math.round(fps * 0.3));
      let yPeak = -Infinity;
      for (let j = i; j < peakEnd; j++) if (isFinite(ay[j]) && ay[j] > yPeak) yPeak = ay[j];
      for (let j = i + 2; j < Math.min(ay.length, i + Math.round(fps * D.toeOffWindowSec)); j++) {
        if (isFinite(ay[j]) && ay[j] < yPeak - drop) {
          let ok = true;
          for (const k2 of events.keys()) if (Math.abs(j - k2) <= D.dedupeFrames) { ok = false; break; }
          if (ok) events.set(j, '離地（' + sj + '）');
          break;
        }
      }
    }
    // 腿上げピーク: 接地間隔ごとの最大（集計と同じ取り方）
    for (const p of thighPeakFrames(rows, side, contacts, segments)) {
      if (!events.has(p.index)) events.set(p.index, '腿上げピーク（' + sj + '）');
    }
  }
  for (const [side, s] of [['left', 'l'], ['right', 'r']]) {
    const sj = s === 'l' ? '左' : '右';
    for (const i of armForwardPeakFrames(rows, side, direction, segments, fps)) {
      // 腕は脚のイベントと近い時刻に来やすいので、同一フレームだけ避ける
      if (!events.has(i)) events.set(i, '腕振り出し（' + sj + '）');
    }
  }
  return events;
}

function sprintEvLines(rows, i, label) {
  const C = SPRINT.comment;
  const R = SPRINT.ranges;
  const side = label.includes('（左）') ? 'left' : 'right';
  const sj = side === 'left' ? '左' : '右';
  const oj = side === 'left' ? '右' : '左';
  const oside = side === 'left' ? 'right' : 'left';
  const m = (key) => medAt(rows, i, key);
  // tone: 'good'（緑）/ 'bad'（赤）/ 'neutral'（通常色）。ぱっと見で
  // いい指摘か悪い指摘か分かるよう、生成時点で極性を付ける。
  const lines = [], tones = [];
  const push = (tone, text) => { lines.push(text); tones.push(tone); };
  if (label.startsWith('腿上げ')) {
    const th = m(side + '_thigh_lift_deg');
    if (th !== null) {
      if (th < R.thigh[0] - TOL) push('bad', `${sj}腿上げ${fmt0(th)}、目安${R.thigh[0]}°に${Math.round(R.thigh[0] - th)}°不足。膝を前へ引き上げる`);
      else if (th > R.thigh[1] + TOL) push('bad', `${sj}腿上げ${fmt0(th)}、上がりすぎ。真下に置く準備を`);
      else push('good', `${sj}腿上げ${fmt0(th)}、目安内。この高さを速い走りでも再現する`);
    }
    const sh = m(side + '_shin_angle_deg');
    if (sh !== null) {
      if (sh < C.shinBack) push('bad', `${sj}脛${fmt0(sh)}、後ろに寝ている。膝の下に足を落とす意識で脛を立てる`);
      else if (sh > C.shinForward) push('bad', `${sj}脛${fmt0(sh)}、前に倒れすぎ`);
      else push('good', `${sj}脛${fmt0(sh)}、立っている`);
    }
    const kn = m(side + '_knee_angle_deg');
    if (kn !== null) {
      if (kn < C.kneeAtThighLow) push('bad', `${sj}膝${fmt0(kn)}、畳みすぎ。腿を上げた位置で脛を立ててから置く`);
      else if (kn > C.kneeAtThighHigh) push('bad', `${sj}膝${fmt0(kn)}、伸びすぎ。膝を畳んで引き上げる`);
    }
  } else if (label.startsWith('接地')) {
    const kn = m(side + '_knee_angle_deg');
    if (kn !== null) {
      if (kn < C.kneeContactLow) push('bad', `${sj}膝${fmt0(kn)}、曲がりすぎ。軽く曲げて真下に置き、反発を使う`);
      else if (kn > C.kneeContactHigh) push('bad', `${sj}膝${fmt0(kn)}、伸びすぎ。衝撃が大きくなる`);
      else push('good', `${sj}膝${fmt0(kn)}、目安内。この接地を繰り返す`);
    }
    const pos = m(side + '_foot_x_rel_hip_norm');
    if (pos !== null) {
      if (pos > R.contactPos[1]) push('bad', `${sj}接地が体の前（${fmtSigned(pos)}）。真下に置く`);
      else if (pos < R.contactPos[0]) push('bad', `${sj}接地が体の後ろ（${fmtSigned(pos)}）`);
      else push('good', `${sj}接地位置は真下付近（${fmtSigned(pos)}）`);
    }
    const an = m(side + '_ankle_angle_deg');
    if (an !== null) {
      if (an < C.ankleLow) push('bad', `${sj}足首${fmt0(an)}、つま先が下がりすぎ。足首を固めて接地する`);
      else if (an > C.ankleHigh) push('bad', `${sj}足首${fmt0(an)}、つま先が上がりすぎ`);
    }
  } else if (label.startsWith('離地')) {
    const hp = m(side + '_hip_angle_deg');
    if (hp !== null) {
      if (hp < C.hipToeOffLow) push('bad', `${sj}股関節${fmt0(hp)}、伸展不足。脚を後ろに残して押し切る`);
      else if (hp > C.hipToeOffHigh) push('bad', `${sj}股関節${fmt0(hp)}、反りすぎ`);
      else push('good', `${sj}股関節${fmt0(hp)}、伸展できている`);
    }
    const kn = m(side + '_knee_angle_deg');
    if (kn !== null) {
      if (kn < C.kneeToeOffLow) push('bad', `${sj}膝${fmt0(kn)}、離地で膝が曲がりすぎ。蹴り切ってから畳む`);
      else push('good', `${sj}膝${fmt0(kn)}、蹴り切れている`);
    }
    const oth = m(oside + '_thigh_lift_deg');
    if (oth !== null) {
      if (oth >= R.thigh[0]) push('good', `反対の${oj}腿上げ${fmt0(oth)}、シザースが効いている`);
      else push('bad', `反対の${oj}腿上げ${fmt0(oth)}、シザースが弱い`);
    }
  } else if (label.startsWith('腕振り')) {
    const el = m(side + '_elbow_angle_deg');
    if (el !== null) {
      if (el > C.elbowHigh) push('bad', `${sj}肘${fmt0(el)}、伸びている。90°前後に曲げて前後に振る`);
      else if (el < C.elbowLow) push('bad', `${sj}肘${fmt0(el)}、曲がりすぎ。少し開いて振る`);
      else push('good', `${sj}肘${fmt0(el)}、目安内。この曲げ方で振り続ける`);
    }
    const oth = m(oside + '_thigh_lift_deg');
    if (oth !== null) {
      if (oth >= R.thigh[0]) push('good', `反対の${oj}腿上げ${fmt0(oth)}、腕と脚の連動あり`);
      else push('bad', `反対の${oj}腿上げ${fmt0(oth)}、連動が弱い。腕と対側脚を合わせて前へ`);
    }
  }
  const trunk = m('trunk_lean_deg');
  if (trunk !== null) {
    if (trunk < C.trunkLow) push('bad', `体幹${fmt0(trunk)}、立ちすぎ。軽い前傾を保つ`);
    else if (trunk > C.trunkHigh) push('bad', `体幹${fmt0(trunk)}、前傾が強い。腰を立てて胸を開く`);
    else push('good', `体幹${fmt0(trunk)}、前傾は適正`);
  }
  if (!lines.length) return { lines: ['判定材料が不足しています'], tones: ['neutral'] };
  return { lines: lines.slice(0, 4), tones: tones.slice(0, 4) };
}

function sprintEvDev(rows, i, label) {
  const side = label.includes('（左）') ? 'left' : 'right';
  const dev = (v, lo, hi) => (v === null ? 0 : Math.max(lo - v, v - hi, 0));
  if (label.startsWith('腿上げ')) {
    return dev(fnum(rows[i], side + '_thigh_lift_deg'), ...SPRINT.ranges.thigh)
      + dev(fnum(rows[i], side + '_shin_angle_deg'), ...SPRINT.ranges.shin);
  }
  if (label.startsWith('接地')) return dev(fnum(rows[i], side + '_knee_angle_deg'), ...SPRINT.ranges.kneeContact);
  if (label.startsWith('離地')) return dev(fnum(rows[i], side + '_hip_angle_deg'), 150, 180);
  return dev(fnum(rows[i], side + '_elbow_angle_deg'), ...SPRINT.ranges.elbow);
}

/* 代表場面の選別（2026-12-12 ユーザー決定: 14件→代表6件）。
 * 枠は 接地（左）/接地（右）/腿上げピーク（左）/腿上げピーク（右）/
 * 離地（左右のうち逸脱が大きい方）/腕振り出し（同）の6つで、
 * 各枠は判定指標の目安からの逸脱が最も大きい場面（直すべき例）を選ぶ。
 * 枠が埋まらない場合は、残りから逸脱の大きい順に補う。
 * groups: Map<label, index[]>、devFn(index, label) -> 逸脱量。
 * 戻り値: 選ばれたフレーム番号の配列（時刻順）。 */
export function selectRepresentativeEvents(groups, devFn, maxScenes = 6) {
  const worstOf = (labels) => {
    let best = null;
    for (const lb of labels) {
      for (const i of groups.get(lb) || []) {
        const d = devFn(i, lb);
        if (!best || d > best.dev) best = { index: i, label: lb, dev: d };
      }
    }
    return best;
  };
  const slots = [
    ['接地（左）'], ['接地（右）'],
    ['腿上げピーク（左）'], ['腿上げピーク（右）'],
    ['離地（左）', '離地（右）'],
    ['腕振り出し（左）', '腕振り出し（右）'],
  ];
  const keep = new Set();
  for (const labels of slots) {
    if (keep.size >= maxScenes) break;
    const w = worstOf(labels);
    if (w) keep.add(w.index);
  }
  if (keep.size < maxScenes) {
    const rest = [];
    for (const [lb, idxs] of groups) {
      for (const i of idxs) if (!keep.has(i)) rest.push({ index: i, dev: devFn(i, lb) });
    }
    rest.sort((a, b) => b.dev - a.dev);
    for (const r of rest) {
      if (keep.size >= maxScenes) break;
      keep.add(r.index);
    }
  }
  return [...keep].sort((a, b) => a - b);
}

function sprintHighlight(label) {
  const s = label.includes('（左）') ? 'l' : 'r';
  const J = { hip: s + '_hip', knee: s + '_knee', ank: s + '_ank', sh: s + '_sh', el: s + '_el', wr: s + '_wr' };
  if (label.startsWith('腿上げ')) return { bones: [[J.hip, J.knee], [J.knee, J.ank]], focus: J.knee };
  if (label.startsWith('接地')) return { bones: [[J.hip, J.knee], [J.knee, J.ank]], focus: J.ank };
  if (label.startsWith('離地')) return { bones: [[J.hip, J.knee]], focus: J.hip };
  return { bones: [[J.sh, J.el], [J.el, J.wr]], focus: J.el };
}

function sprintRedLabels(label) {
  const sd = label.includes('（左）') ? 'L' : 'R';
  // 赤はその場面で判定する指標だけに付ける
  const mapping = { '腿上げ': ['腿上げ', '脛'], '接地': ['膝', '脛'], '離地': ['股関節'], '腕振り': ['肘'] };
  for (const [k, v] of Object.entries(mapping)) {
    if (label.startsWith(k)) return v.map((x) => (x === '体幹' ? x : [x, sd]));
  }
  return [];
}

/* 判定保留の決定（純粋関数）。
 * 動作区間の検出率が30%未満なら全体を保留、接地が左右どちらか3回未満なら
 * その側の接地由来の指標（腿上げ・接地時膝・接地位置）を保留する。
 */
export function holdJudgment({ detectedInSeg = 0, segFrames = 0, contactsL = 0, contactsR = 0 } = {}) {
  const rate = segFrames > 0 ? detectedInSeg / segFrames : 0;
  const lowDetection = rate < 0.3;
  return {
    rate,
    lowDetection,
    holdL: lowDetection || contactsL < 3,
    holdR: lowDetection || contactsR < 3,
    holdRatio: lowDetection || contactsL < 3 || contactsR < 3,
  };
}

function detectionOf(rows, inSeg) {
  let detected = 0, segFrames = 0, detectedInSeg = 0;
  rows.forEach((r, i) => {
    const has = fnum(r, 'lm_l_hip_x') !== null;
    if (has) detected++;
    if (inSeg && inSeg[i]) { segFrames++; if (has) detectedInSeg++; }
  });
  return {
    detected, total: rows.length,
    rate: rows.length ? detected / rows.length : 0,
    detectedInSeg, segFrames,
  };
}

export function analyzeSprint(rows, segments, direction, fpsSample, fpsReal) {
  const R = SPRINT.ranges;
  const MC = SPRINT.metricContacts;
  let raw = detectSprintEvents(rows, fpsSample, direction, segments);
  const legMed = median(col(rows, 'leg_full_px'));
  raw = new Map([...raw].filter(([i]) => {
    if (fnum(rows[i], 'lm_l_hip_x') === null) return false;
    if (!segments.some(([a, b]) => i >= a - 3 && i <= b + 3)) return false;
    const lp = fnum(rows[i], 'leg_full_px');
    if (lp !== null && legMed && lp < 0.5 * legMed) return false;
    return true;
  }));
  const inSeg = new Array(rows.length).fill(false);
  for (const [a, b] of segments) for (let i = Math.max(0, a); i < Math.min(rows.length, b); i++) inSeg[i] = true;

  // 連動のずれ: 腿上げピーク（左右）と反対腕の振り出しピークの時間差。
  // 時刻は実時間（ms）に換算する（スローモーション撮影でも実時間で比べる）。
  const frameToMs = (i) => i / fpsReal * 1000;
  // 接地の二重検出などで近接したピークは、200ms以内のものを1つに統合する
  // （腿上げは値の大きい方、腕は先の方を残す）
  const dedupeGap = Math.max(1, Math.round(fpsReal * 0.2));
  const dedupeThigh = (peaks) => {
    const out = [];
    for (const p of peaks) {
      const last = out[out.length - 1];
      if (last && p.index - last.index <= dedupeGap) {
        // 統合されたフレーム番号も残す（代表カードがそちらでも連動行を出すため）
        const merged = [...(last.merged || [last.index]), p.index];
        if (p.value > last.value) out[out.length - 1] = { ...p, merged };
        else last.merged = merged;
      } else out.push({ ...p, merged: [p.index] });
    }
    return out;
  };
  const dedupeIdx = (idxs) => idxs.filter((v, q) => q === 0 || v - idxs[q - 1] > dedupeGap);
  const syncBySide = {};
  const lagByThighIndex = new Map();
  for (const side of ['left', 'right']) {
    const oside = side === 'left' ? 'right' : 'left';
    const thighPeaks = dedupeThigh(
      thighPeakFrames(rows, side, contactFrames(rows, side, inSeg, fpsSample), segments),
    );
    const thighIdx = thighPeaks.map((p) => p.index);
    const armIdx = dedupeIdx(armForwardPeakFrames(rows, oside, direction, segments, fpsSample));
    const intervals = [];
    for (let q = 0; q + 1 < thighIdx.length; q++) intervals.push(frameToMs(thighIdx[q + 1] - thighIdx[q]));
    const cycleRaw = intervals.length ? median(intervals) : null;
    // 歩行サイクルとして妥当な範囲（300–2000ms）でなければ推定なしとして扱う
    const cycleMs = (cycleRaw !== null && cycleRaw >= 300 && cycleRaw <= 2000) ? cycleRaw : null;
    const pairs = pairSyncLags(thighIdx.map(frameToMs), armIdx.map(frameToMs), cycleMs);
    for (const p of pairs) {
      const peak = thighPeaks.find((tp) => tp.index === Math.round(p.thighMs / 1000 * fpsReal));
      for (const idx of (peak ? peak.merged : [Math.round(p.thighMs / 1000 * fpsReal)])) {
        lagByThighIndex.set(idx, p.lagMs);
      }
    }
    const lagMed = pairs.length ? median(pairs.map((p) => p.lagMs)) : null;
    syncBySide[side] = {
      pairs: pairs.length,
      lagMs: lagMed === null ? null : Math.round(lagMed),
      absLagMs: pairs.length ? Math.round(median(pairs.map((p) => Math.abs(p.lagMs)))) : null,
      cycleMs: cycleMs === null ? null : Math.round(cycleMs),
      cyclePct: (lagMed !== null && cycleMs) ? Math.round(lagMed / cycleMs * 100) : null,
    };
  }

  // 代表イベント: 6件だけ（接地左右・腿上げ左右・離地・腕振り出し。
  // 各枠は目安からの逸脱が最も大きい場面。2026-12-12 ユーザー決定）
  const groups = new Map();
  for (const [i, lb] of raw) {
    if (!groups.has(lb)) groups.set(lb, []);
    groups.get(lb).push(i);
  }
  const keep = selectRepresentativeEvents(groups, (i, lb) => sprintEvDev(rows, i, lb));
  const events = keep.map((i) => {
    const lb = raw.get(i);
    const hl = sprintHighlight(lb);
    const { lines, tones } = sprintEvLines(rows, i, lb);
    // 腿上げピークには反対腕との連動のずれを添える（ペアが取れた場面のみ）
    if (lb.startsWith('腿上げ') && lagByThighIndex.has(i)) {
      const lag = lagByThighIndex.get(i);
      lines.push(syncLagLine(lag));
      tones.push(Math.abs(Math.round(lag)) <= SPRINT.sync.guideMs ? 'good' : 'bad');
    }
    return {
      index: i, label: lb, lines, lineTones: tones,
      red: sprintRedLabels(lb), highlight: hl.bones, focus: hl.focus,
      timeS: rows[i].time_s,
    };
  });

  // 集計
  const segVals = (key) => rows.filter((r, i) => inSeg[i]).map((r) => fnum(r, key)).filter((v) => v !== null);

  function metricContacts(side) {
    return contactFrames(rows, side, inSeg, fpsSample);
  }
  function thighPeaks(side) {
    return thighPeakFrames(rows, side, metricContacts(side), segments).map((p) => p.value);
  }
  const med = (vals) => { const m2 = median(vals); return m2 === null ? null : Math.round(m2 * 10) / 10; };
  const avg = (vals) => { const m2 = mean(vals); return m2 === null ? null : Math.round(m2 * 10) / 10; };

  const tl = med(thighPeaks('left')), tr = med(thighPeaks('right'));
  const kl = avg(metricContacts('left').map((i) => fnum(rows[i], 'left_knee_angle_deg')));
  const kr = avg(metricContacts('right').map((i) => fnum(rows[i], 'right_knee_angle_deg')));
  const contactPos = (side) => avg(metricContacts(side).map((i) => fnum(rows[i], side + '_foot_x_rel_hip_norm')));
  const pl = contactPos('left'), pr = contactPos('right');

  let allC = [
    ...metricContacts('left').map((i) => [i, 'left']),
    ...metricContacts('right').map((i) => [i, 'right']),
  ].sort((a, b) => a[0] - b[0]);
  const mergeGap = Math.max(MC.mergeGapFrames, Math.round(fpsSample * MC.mergeGapSec));
  const mergedC = [];
  for (const c of allC) {
    if (mergedC.length && c[0] - mergedC[mergedC.length - 1][0] < mergeGap) continue;
    mergedC.push(c);
  }
  allC = mergedC;
  let cadence = null, ratio = null;
  if (allC.length >= 3) {
    const iv = [];
    for (let q = 0; q + 1 < allC.length; q++) iv.push(allC[q + 1][0] - allC[q][0]);
    cadence = Math.round(60 * fpsReal / median(iv) * 10) / 10;
    const ivLR = [], ivRL = [];
    for (let q = 0; q + 1 < allC.length; q++) {
      (allC[q][1] === 'left' ? ivLR : ivRL).push(allC[q + 1][0] - allC[q][0]);
    }
    if (ivLR.length && ivRL.length) ratio = Math.round(median(ivLR) / median(ivRL) * 100) / 100;
  }
  const trunk = avg(segVals('trunk_lean_deg'));
  const elL = med(segVals('left_elbow_angle_deg')), elR = med(segVals('right_elbow_angle_deg'));
  const shinAt = (side) => med(thighPeakFrames(rows, side, metricContacts(side), segments)
    .map((p) => fnum(rows[p.index], side + '_shin_angle_deg')));
  const shinL = shinAt('left'), shinR = shinAt('right');

  // 判定保留: 検出が少ない指標は良い/悪いを言わない
  const detection = detectionOf(rows, inSeg);
  const hold = holdJudgment({
    detectedInSeg: detection.detectedInSeg, segFrames: detection.segFrames,
    contactsL: metricContacts('left').length, contactsR: metricContacts('right').length,
  });

  const summaryRows = [
    { label: '腿上げピーク中央値', L: tl, R: tr, range: R.thigh, unit: '°', holdL: hold.holdL, holdR: hold.holdR },
    { label: '脛（腿上げピーク時）', L: shinL, R: shinR, range: R.shin, unit: '°', holdL: hold.holdL, holdR: hold.holdR },
    { label: '接地時膝角度', L: kl, R: kr, range: R.kneeContact, unit: '°', holdL: hold.holdL, holdR: hold.holdR },
    { label: '接地位置（股関節比）', L: pl, R: pr, range: R.contactPos, unit: '', signed: true, holdL: hold.holdL, holdR: hold.holdR },
    { label: '肘角度中央値', L: elL, R: elR, range: R.elbow, unit: '°', holdL: hold.lowDetection, holdR: hold.lowDetection },
    {
      // 連動のずれ: 腿上げピークと反対腕ピークの差（正=腕が遅い）。目安は暫定。
      label: '連動のずれ', L: syncBySide.left.lagMs, R: syncBySide.right.lagMs,
      range: R.syncLag, unit: 'ms', fmt: 'ms', provisional: SPRINT.sync.provisional,
      rangeText: `±${SPRINT.sync.guideMs}ms（暫定）`,
      pctL: syncBySide.left.cyclePct, pctR: syncBySide.right.cyclePct,
      holdL: hold.lowDetection || syncBySide.left.pairs < SPRINT.sync.minPairs,
      holdR: hold.lowDetection || syncBySide.right.pairs < SPRINT.sync.minPairs,
    },
    { label: '体幹前傾', L: trunk, R: null, range: R.trunk, unit: '°', single: true, holdL: hold.lowDetection },
  ];
  const extraRows = [
    { label: 'ピッチ推定', value: cadence, unit: ' spm', range: R.cadence, hold: hold.holdRatio },
    { label: '接地間隔の左右比', value: ratio, unit: '', range: R.lrRatio, hold: hold.holdRatio },
  ];

  const N = SPRINT.notes;
  const good = [], bad = [];
  if (!hold.holdL && !hold.holdR && tl !== null && tr !== null && Math.abs(tl - tr) <= N.thighDiffGood) good.push(`腿上げの左右差${Math.round(Math.abs(tl - tr))}°と小さい`);
  if (!hold.holdL && kl !== null && kl >= R.kneeContact[0] && kl <= R.kneeContact[1]) good.push(`左接地膝${fmt0(kl)}で目安内`);
  if (!hold.holdL && shinL !== null && shinL < N.shinBad) bad.push(`左の脛が寝る（${fmt0(shinL)}）`);
  if (!hold.holdR && shinR !== null && shinR < N.shinBad) bad.push(`右の脛が寝る（${fmt0(shinR)}）`);
  if (!hold.lowDetection && elL !== null && elL > N.elbowBad) bad.push(`左肘が伸びている（${fmt0(elL)}）`);
  if (!hold.lowDetection && elR !== null && elR > N.elbowBad) bad.push(`右肘が伸びている（${fmt0(elR)}）`);
  if (!hold.holdL && tl !== null && tl < N.thighBad) bad.push(`左腿上げ${fmt0(tl)}で目安を下回る`);
  if (!hold.holdR && tr !== null && tr < N.thighBad) bad.push(`右腿上げ${fmt0(tr)}で目安を下回る`);

  // 課題3層提示: 数値が目安から外れた課題を、逸脱の大きさ順に上位2件
  const byId = (id) => SPRINT.issues.find((x) => x.id === id);
  const found = [];
  const shinMin = [hold.holdL ? null : shinL, hold.holdR ? null : shinR].filter((v) => v !== null);
  if (shinMin.length && Math.min(...shinMin) < N.shinBad) {
    found.push({ ...byId('sprint_shin_back'), dev: N.shinBad - Math.min(...shinMin), valueText: `脛 左${fmt0(shinL)} / 右${fmt0(shinR)}（目安 −10〜+10°）` });
  }
  const thighMin = [hold.holdL ? null : tl, hold.holdR ? null : tr].filter((v) => v !== null);
  if (thighMin.length && Math.min(...thighMin) < R.thigh[0] - TOL) {
    found.push({ ...byId('sprint_thigh_low'), dev: (R.thigh[0] - TOL) - Math.min(...thighMin), valueText: `腿上げ 左${fmt0(tl)} / 右${fmt0(tr)}（目安 55–65°）` });
  }
  const elbowMax = [elL, elR].filter((v) => v !== null);
  if (!hold.lowDetection && elbowMax.length && Math.max(...elbowMax) > N.elbowBad) {
    found.push({ ...byId('sprint_elbow_straight'), dev: Math.max(...elbowMax) - N.elbowBad, valueText: `肘 左${fmt0(elL)} / 右${fmt0(elR)}（目安 90–120°）` });
  }
  if (!hold.holdRatio && ratio !== null && (ratio < R.lrRatio[0] || ratio > R.lrRatio[1])) {
    found.push({ ...byId('sprint_lr_asymmetry'), dev: Math.abs(ratio - 1) * 100, valueText: `接地間隔の左右比 ${ratio}（目安 0.95–1.05）` });
  }
  const kneeMax = [hold.holdL ? null : kl, hold.holdR ? null : kr].filter((v) => v !== null);
  if (kneeMax.length && Math.max(...kneeMax) > R.kneeContact[1] + TOL) {
    found.push({ ...byId('sprint_knee_stiff'), dev: Math.max(...kneeMax) - (R.kneeContact[1] + TOL), valueText: `接地時膝 左${fmt0(kl)} / 右${fmt0(kr)}（目安 150–170°）` });
  }
  // 連動のずれ: 優先度は脛・肘などの課題より下（prio=1）。
  // それらが目安内のときにだけ最優先課題として浮上する。
  const syncSides = ['left', 'right'].filter((sd) => syncBySide[sd].pairs >= SPRINT.sync.minPairs);
  const syncAbsMax = syncSides.length ? Math.max(...syncSides.map((sd) => syncBySide[sd].absLagMs)) : null;
  if (!hold.lowDetection && syncAbsMax !== null && syncAbsMax > SPRINT.sync.issueMs) {
    const fmtMs = (v) => (v === null ? '—' : (v >= 0 ? '+' : '') + v + 'ms');
    found.push({
      ...byId('sprint_arm_leg_sync'), prio: 1, dev: (syncAbsMax - SPRINT.sync.issueMs) / 10,
      valueText: `連動のずれ 左${fmtMs(syncBySide.left.lagMs)} / 右${fmtMs(syncBySide.right.lagMs)}（目安 ±${SPRINT.sync.guideMs}ms・暫定）`,
    });
    bad.push('腕と脚の連動がずれている');
  }
  found.sort((a, b) => ((a.prio || 0) - (b.prio || 0)) || (b.dev - a.dev));
  const issues = hold.lowDetection ? [] : found.slice(0, 4);
  issues.forEach((g, i) => { g.rank = i + 1; });
  const top = issues.length ? issues[0] : (hold.lowDetection ? null : { ...SPRINT.maintain, valueText: '主要な数値は目安内' });
  const guidance = { issues, top, maintain: !issues.length && !!top, provisional: false, hold: hold.lowDetection };

  const notes = hold.lowDetection
    ? [{ chip: '判定保留', text: '検出が少なく判定できません。人物が大きく写る距離で撮り直してください' }]
    : [
      { chip: 'いい点', text: good.length ? good.join('。') : '接地位置と体幹を確認' },
      ...(issues.length
        ? [{ chip: '悪い点', text: bad.length ? bad.join('。') : '大きな逸脱なし' }]
        : [{ chip: 'いい点', text: '大きな課題は見つかりませんでした。今の形を維持しながら、再現性を高めましょう' }]),
    ];
  const cue = hold.lowDetection
    ? '判定保留：検出が少なく判定できません'
    : top.point;
  const cueDesc = hold.lowDetection ? '' : (top.pointDesc || '');

  // イベント別の目安: その場面で判定する指標だけに目安を付ける。
  // 膝の接地目安（150–170°）は接地イベントでのみ使う。
  function metricFn(i, label = '') {
    const kind = label.startsWith('腿上げ') ? 'thigh'
      : label.startsWith('接地') ? 'contact'
        : label.startsWith('離地') ? 'toeoff'
          : label.startsWith('腕振り') ? 'arm' : '';
    const rng = (k) => {
      if (k === 'thigh') return kind === 'thigh' || kind === 'arm' ? R.thigh : null;
      if (k === 'shin') return kind === 'thigh' || kind === 'contact' ? R.shin : null;
      if (k === 'knee') return kind === 'contact' ? R.kneeContact : null;
      if (k === 'hip') return kind === 'toeoff' ? [150, 180] : null;
      if (k === 'elbow') return kind === 'arm' ? R.elbow : null;
      if (k === 'trunk') return R.trunk;
      return null;
    };
    const row = (name, key, lk, rk) => {
      const r = rng(key);
      return [name, medAt(rows, i, lk), rk ? medAt(rows, i, rk) : null, r ? r[0] : null, r ? r[1] : null];
    };
    return [
      row('腿上げ', 'thigh', 'left_thigh_lift_deg', 'right_thigh_lift_deg'),
      row('脛', 'shin', 'left_shin_angle_deg', 'right_shin_angle_deg'),
      row('膝', 'knee', 'left_knee_angle_deg', 'right_knee_angle_deg'),
      row('股関節', 'hip', 'left_hip_angle_deg', 'right_hip_angle_deg'),
      row('肘', 'elbow', 'left_elbow_angle_deg', 'right_elbow_angle_deg'),
      row('体幹', 'trunk', 'trunk_lean_deg', null),
    ];
  }
  return { segments, segmentTimes: segmentTimes(rows, segments), direction, events, summaryRows, extraRows, notes, guidance, detection, hold, cue, cueDesc, metricFn, sync: syncBySide };
}

/* =====================================================================
 * キック（v0.2.0〜。基本のインステップ・静止ボール）
 * 仕様: キック分析仕様案_20261211.md v2.1
 * イベント: 最後の一歩（踏み出し）→軸足接地→バックスイング最大（参考）
 * →インパクト。フォロースルーはイベントにしない。
 * 主指標: 最後の一歩の速さ、軸足のすね角度（後ろ倒れ＝ブレーキ）。
 * 目安は原則出さず、前回との変化を主役にする。
 * ===================================================================== */
const SIDE_J = {
  left: '左',
  right: '右'
};
const SIDE_S = {
  left: 'l',
  right: 'r'
};

/* 足（つま先）の速さ（脚長/秒）。元動画座標で測る（クロップ追従に影響されない）。
 * 実時間換算は fpsReal（スローモーション撮影でも実時間の速さになる）。 */
function footSpeed(rows, side, fpsReal, direction = 1, forwardOnly = false, fpsSample = 30) {
  // つま先座標を軽く平滑化してから微分する（小さい人物では
  // ランドマークの揺れがそのまま速度の跳ね上がりになるため）
  const rawX = interp(col(rows, side + '_toe_full_x'));
  const rawY = interp(col(rows, side + '_toe_full_y'));
  const smX = movingAvg(rawX, 3), smY = movingAvg(rawY, 3);
  const fx = rawX.map((v, i) => (v + smX[i]) / 2);
  const fy = rawY.map((v, i) => (v + smY[i]) / 2);
  const leg = col(rows, 'leg_full_px');
  const tAct = col(rows, 'time_actual_s');
  const sp = new Array(rows.length).fill(NaN);
  for (let i = 1; i < rows.length; i++) {
    // 2サンプル分の変位で測る。人物が小さい映像では1サンプル変位が
    // ランドマークの揺れに埋もれて速度が跳ね上がるため。
    const j = i - 1;
    if (isFinite(fx[i]) && isFinite(fx[j]) && isFinite(leg[i]) && leg[i] > 0) {
      const vx = direction * (fx[i] - fx[j]);
      const vy = fy[i] - fy[j];
      // 実提示時刻の間隔で割る。iOS Safariのシーク方式では提示フレームが
      // 名目時刻からずれて「重複→跳び」になりやすく、名目dtで割ると
      // 跳びのフレームで速度が跳ね上がる（実機で95km/h表示の原因）。
      const nominal = (i - j) / fpsSample;
      let dt = (isFinite(tAct[i]) && isFinite(tAct[j])) ? tAct[i] - tAct[j] : nominal;
      if (dt < 0.25 * nominal) continue; // 重複フレームは欠測扱い
      dt = Math.max(0.85 * nominal, Math.min(1.6 * nominal, dt));
      // 真横では前方成分を主信号にする（バックスイングの後方への速さをインパクトと誤認しないため）
      sp[i] = (forwardOnly ? Math.hypot(Math.max(0, vx), 0.5 * vy) : Math.hypot(vx, vy))
        * fpsReal / (leg[i] * dt * fpsSample);
    }
  }
  return smoothArr(sp, 2);
}

/* インパクト時刻の精密化。足速度ピークはボール接触の少し前に来るため、
 * ピークそのままだと「ボールに触れる前」の場面になることがある
 * （2026-12-12 iPhone実機指摘）。ボール位置が分かればつま先が最も
 * 近づくフレームを、なければ速度がピークから落ち始める直前を選ぶ。
 * 逆算検出の動き出し時刻がある場合は、インパクト表示フレーム =
 * 「ボールが動く前の最後のフレーム」（2026-12-12 ユーザー決定）。
 * motionIdx はそのフレームのサンプル位置。 */
export function refineImpact(rows, kick, imp, back, fpsSample, ball, videoW, videoH, kickSpeed, motionIdx = null) {
  const hi = Math.min(rows.length - 1, imp + Math.round(fpsSample * 0.13));
  // ボールが動き出す前の最後のフレームが分かれば、インパクト表示は
  // そこに固定する（ボール静止・足が接触した場面）。
  if (motionIdx !== null && isFinite(motionIdx)
    && motionIdx > back && Math.abs(motionIdx - imp) <= fpsSample * 0.35) {
    return Math.max(back + 1, Math.min(hi, Math.round(motionIdx)));
  }
  if (ball && videoW && videoH) {
    const fx = col(rows, kick + '_toe_full_x');
    const fy = col(rows, kick + '_toe_full_y');
    const legPx = median(col(rows, 'leg_full_px')) || 0;
    const bx = ball.x * videoW, by = ball.y * videoH;
    let best = -1, bestD = Infinity;
    for (let i = Math.max(back + 1, imp - 1); i <= hi; i++) {
      if (!isFinite(fx[i]) || !isFinite(fy[i])) continue;
      const d = Math.hypot(fx[i] - bx, fy[i] - by);
      if (d < bestD) { bestD = d; best = i; }
    }
    // ボールらしい近さまで寄っている場合だけ採用（誤タップ・誤検出対策）
    if (best >= 0 && legPx > 0 && bestD < legPx * 0.8) return best;
  }
  if (kickSpeed && isFinite(kickSpeed[imp]) && kickSpeed[imp] > 0) {
    for (let i = imp + 1; i <= hi; i++) {
      if (isFinite(kickSpeed[i]) && kickSpeed[i] < kickSpeed[imp] * 0.65) {
        return Math.max(imp, i - 1);
      }
    }
  }
  return imp;
}

function supportContact(rows, support, backswingI, fps) {
  const D = KICK.detect;
  const ay = col(rows, support + '_ankle_full_y');
  const legMed = median(col(rows, 'leg_full_px')) || 400;
  const band = Math.max(6, legMed * D.groundBand * 2.5);
  const band2 = Math.max(10, legMed * D.groundBand2 * 2.5);
  const lo = Math.max(0, backswingI - Math.round(fps * D.supportWindowSec));
  const window = ay.slice(lo, backswingI + 1);
  if (finiteVals(window).length < 3) return Math.max(0, backswingI - 1);
  const ground = Math.max(...finiteVals(window));
  for (let i = lo; i <= backswingI; i++) {
    if (!isFinite(ay[i]) || ay[i] < ground - band) continue;
    const seg = finiteVals(ay.slice(i, backswingI + 1));
    if (seg.length && seg.filter((v) => v >= ground - band2).length / seg.length >= D.groundRatio) return i;
  }
  let best = lo,
    bestV = -Infinity;
  window.forEach((v, q) => {
    if (isFinite(v) && v > bestV) {
      bestV = v;
      best = lo + q;
    }
  });
  return best;
}

/* 最後の一歩（踏み出し）の開始: 軸足接地の直前、軸足が地面へ降り始めた時点。
 * 接地から遡って足首yが下がり続けている（地面に近づいている）区間の先頭。
 * すでに接地していた場合（静止からのキック）は接地の少し前を返す。 */
export function lastStepStart(rows, support, contact, fps) {
  const ay = col(rows, support + '_ankle_full_y');
  const lo = Math.max(0, contact - Math.round(fps * KICK.detect.stepWindowSec));
  let i = contact;
  while (i > lo) {
    const a = ay[i],
      b = ay[i - 1];
    if (!isFinite(a) || !isFinite(b)) break;
    if (b > a + 1) break; // 前の方が地面に近い＝降下はここから
    i--;
  }
  if (contact - i < 2) return Math.max(lo, contact - Math.round(fps * 0.3));
  return i;
}

function findKickTrials(rows, fpsSample, fpsReal, sideOverride = null, direction = 1, angle = 'side', ballInfo = null, relax = 0) {
  const D = KICK.detect;
  const speeds = {
    left: footSpeed(rows, 'left', fpsReal, direction, false, fpsSample),
    right: footSpeed(rows, 'right', fpsReal, direction, false, fpsSample)
  };
  const both = rows.map((_, i) => {
    if (sideOverride) return speeds[sideOverride][i];
    const a = speeds.left[i],
      b = speeds.right[i];
    if (isFinite(a) && isFinite(b)) return Math.max(a, b);
    return isFinite(a) ? a : b;
  });
  const win = Math.max(3, Math.round(fpsSample * D.winFactor));
  let cands = strictPeaks(both, win, D.footSpeedProm * (relax ? 0.45 : 1), D.footSpeedMin * (relax ? 0.6 : 1));
  if (relax >= 2 && !cands.length) {
    let bi = -1, bv = -Infinity;
    both.forEach((v, i) => { if (isFinite(v) && v > bv) { bv = v; bi = i; } });
    if (bi >= 0 && bv >= D.footSpeedMin * 0.6) cands = [bi];
  }
  const impacts = [];
  for (const i of cands) {
    if (impacts.length && i - impacts[impacts.length - 1] < fpsSample * D.impactMergeSec) {
      if (both[i] > both[impacts[impacts.length - 1]]) impacts[impacts.length - 1] = i;
    } else impacts.push(i);
  }
  // ボール動き出し時刻（逆算検出）から、インパクト表示フレーム =
  // 「ボールが動く前の最後のフレーム」のサンプル位置を求める
  // （2026-12-12 ユーザー決定。動き出しフレーム自体はボールが
  // すでに離れているため使わない）。
  let cueIdx = null;
  if (ballInfo && typeof ballInfo.motionTime === 'number' && isFinite(ballInfo.motionTime)) {
    let lastBefore = null;
    rows.forEach((r, i) => {
      const t = typeof r.time_actual_s === 'number' ? r.time_actual_s : i / fpsSample;
      if (t < ballInfo.motionTime - 1e-6) lastBefore = i;
    });
    if (lastBefore !== null) {
      const t = typeof rows[lastBefore].time_actual_s === 'number'
        ? rows[lastBefore].time_actual_s : lastBefore / fpsSample;
      if (ballInfo.motionTime - t <= 0.35) cueIdx = lastBefore;
    }
  }
  // 動き出しに近いインパクト候補があれば、それだけを対象にする
  let impactList = impacts;
  if (cueIdx !== null) {
    const near = impacts.filter((i) => Math.abs(i - cueIdx) <= fpsSample * 0.35);
    if (near.length) impactList = near;
  }
  const trials = [];
  for (const imp of impactList) {
    // 蹴り足は「インパクト付近でボールに最も近い足」で決める。
    // 速度だけで決めると軸足の踏み込みを蹴り足と誤認することがある。
    let kick = sideOverride;
    if (!kick && ballInfo && ballInfo.ball && ballInfo.videoW && ballInfo.videoH) {
      const at = cueIdx !== null ? cueIdx : imp;
      const bx = ballInfo.ball.x * ballInfo.videoW;
      const by = ballInfo.ball.y * ballInfo.videoH;
      const dist = (side) => {
        let best = Infinity;
        for (let i = Math.max(0, at - 2); i <= Math.min(rows.length - 1, at + 2); i++) {
          const fx = col(rows, side + '_toe_full_x')[i];
          const fy = col(rows, side + '_toe_full_y')[i];
          if (isFinite(fx) && isFinite(fy)) best = Math.min(best, Math.hypot(fx - bx, fy - by));
        }
        return best;
      };
      const dl = dist('left'), dr = dist('right');
      if (isFinite(dl) && isFinite(dr)) {
        // 軸足はボールの横に置かれるため、距離だけでは軸足を選んでしまう。
        // 「ボールに近く、かつ速く動いている足」を蹴り足とする。
        const spAt = (side) => Math.max(...[at - 2, at - 1, at, at + 1, at + 2]
          .map((i) => speeds[side][i] || 0));
        const legPx = median(col(rows, 'leg_full_px')) || 400;
        const scoreL = spAt('left') / (1 + dl / legPx);
        const scoreR = spAt('right') / (1 + dr / legPx);
        kick = scoreL >= scoreR ? 'left' : 'right';
      }
    }
    if (!kick) kick = (speeds.left[imp] || 0) >= (speeds.right[imp] || 0) ? 'left' : 'right';
    const support = kick === 'left' ? 'right' : 'left';
    const th = col(rows, kick + '_thigh_lift_deg');
    // 真横では、腿が後ろにある間の足の速さピークはバックスイング側の動きなので
    // インパクト候補から外す（腿が前へ振れてきているピークだけを残す）
    if (angle === 'side' && isFinite(th[imp]) && th[imp] < (relax ? -35 : -20)) continue;
    const lo = Math.max(0, imp - Math.round(fpsSample * D.backswingWindowSec));
    const hi = Math.max(lo + 1, imp - Math.round(fpsSample * D.backswingEndSec));
    const seg = th.slice(lo, hi);
    if (finiteVals(seg).length < 3) continue;
    let back = lo,
      backV = Infinity;
    seg.forEach((v, q) => {
      if (isFinite(v) && v < backV) {
        backV = v;
        back = lo + q;
      }
    });
    const contact = supportContact(rows, support, back, fpsSample);
    const step = lastStepStart(rows, support, contact, fpsSample);
    if (!(step <= contact && contact <= back && back < imp)) continue;
    // 軸足の踏み込み（助走の一歩）をインパクトと誤認しないための条件
    // （2026-12-12 実映像で発覚）:
    // - バックスイング最大からインパクトまで最低2サンプルある
    // - 腿がバックスイング位置から25°以上前へ振れている
    // - インパクト時のつま先が軸足の足首と大きく離れた高さにない
    if (imp - back < (relax ? 1 : 2)) continue;
    if (isFinite(th[imp]) && isFinite(th[back]) && th[imp] - th[back] < (relax ? 12 : 25)) continue;
    {
      const toeY = col(rows, kick + '_toe_full_y')[imp];
      const supY = col(rows, support + '_ankle_full_y')[imp];
      const legPx = median(col(rows, 'leg_full_px')) || 0;
      if (isFinite(toeY) && isFinite(supY) && legPx > 0
        && Math.abs(toeY - supY) > legPx * (relax ? 0.65 : 0.45)) continue;
    }
    const impact = refineImpact(rows, kick, imp, back, fpsSample,
      ballInfo ? ballInfo.ball : null,
      ballInfo ? ballInfo.videoW : null,
      ballInfo ? ballInfo.videoH : null,
      speeds[kick], cueIdx);
    trials.push({
      kick,
      support,
      step,
      contact,
      backswing: back,
      impact,
      footSpeedPeak: Math.round(both[imp] * 100) / 100,
    });
  }
  return trials;
}

/* 実寸換算: 脚長（股関節〜足首）≒ 身長×0.48 として cm/px を出す */
export function cmPerPx(rows, heightCm) {
  const legPx = median(col(rows, 'leg_full_px'));
  if (!legPx || legPx <= 0) return null;
  return (heightCm * KICK.speed.legRatioOfHeight) / legPx;
}

/* 推定キック速度（幅つき）。足の速さ（m/s）×換算係数 1.25–1.40（中心1.3、暫定） */
export function estimateBallSpeed(footSpeedMs) {
  if (footSpeedMs === null || footSpeedMs === undefined || !isFinite(footSpeedMs)) return null;
  // 人の足の速さとしてあり得ない値は出さない（判定保留）。
  // トップ選手でも足速度は30m/s前後が上限の目安。
  if (footSpeedMs > 35 || footSpeedMs < 2) return null;
  const S = KICK.speed;
  const kmh = (coef) => Math.round(footSpeedMs * coef * 3.6);
  return {
    center: kmh(S.coefCenter),
    low: kmh(S.coefLow),
    high: kmh(S.coefHigh)
  };
}

/* 速度の複合推定（2026-12-12 ユーザー決定）:
 * 主=ボール直接追跡（ボール径22cmをスケール基準）、副=足速度×係数。
 * 両方あって一致すれば幅を狭め、食い違えば幅を広げ、
 * 極端に食い違えば判定保留（null）にする。 */
export function combineBallSpeed(footEst, ballDirectMs, opts = {}) {
  const ballKmh = (ballDirectMs && isFinite(ballDirectMs) && ballDirectMs >= 3 && ballDirectMs <= 45)
    ? ballDirectMs * 3.6 : null;
  // 奥行き成分・魚眼が疑われる場合は幅を広げて参考値として出す
  const widen = (est) => opts.depthSuspected ? {
    ...est,
    low: Math.round(est.low * 0.85), high: Math.round(est.high * 1.15),
    note: '奥行き成分があるため参考値',
  } : est;
  if (!footEst && !ballKmh) return null;
  if (!ballKmh) return { ...footEst, method: 'foot' };
  if (!footEst) {
    return widen({
      center: Math.round(ballKmh),
      low: Math.round(ballKmh * 0.9), high: Math.round(ballKmh * 1.1),
      method: 'ball', ballKmh: Math.round(ballKmh),
    });
  }
  const diff = Math.abs(ballKmh - footEst.center) / footEst.center;
  if (diff > 0.45) return null; // 極端な食い違いは判定保留
  if (diff <= 0.2) {
    const center = Math.round(ballKmh * 0.6 + footEst.center * 0.4);
    return widen({
      center,
      low: Math.round(Math.min(ballKmh, footEst.center) * 0.95),
      high: Math.round(Math.max(ballKmh, footEst.center) * 1.05),
      method: 'both-agree', ballKmh: Math.round(ballKmh), footKmh: footEst.center,
    });
  }
  return widen({
    center: Math.round(ballKmh * 0.5 + footEst.center * 0.5),
    low: Math.round(Math.min(footEst.low, ballKmh * 0.9)),
    high: Math.round(Math.max(footEst.high, ballKmh * 1.1)),
    method: 'both-disagree', ballKmh: Math.round(ballKmh), footKmh: footEst.center,
  });
}


/* 撮影角度の自動判定: 肩・腰の左右の広がり（胴体長比）から分類する。
 * 真横では左右が重なって小さく、真後ろでは肩幅ぶん広い。
 * 注意（2026-12-12 実映像で真横を真後ろと誤判定）:
 *  - 長い動画では、助走前後にカメラを向いて立っている局面が大半を
 *    占め、全フレームの下位四分位でも肩が広いままになる。
 *    そのため腰が横方向に速く動いている局面（助走・キック動作中）
 *    だけに絞って判定する。
 *  - 真横が標準の撮り方なので、真後ろは強い証拠があるときだけ出す。
 *    迷ったら null（判定できません）にして手動選択に回す。
 * 戻り値: { angle, ratio, diag: {...} } | { angle: null, diag } | null
 * diag は確認画面の小さい診断表示用。 */
export function classifyCameraAngle(rows) {
  if (!rows || !rows.length) return null;
  const pts = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || typeof r.shoulder_width_ratio !== 'number'
      || !isFinite(r.shoulder_width_ratio)) continue;
    // 腰の横方向速度（画面幅/秒に近い量。hip_full_x は元動画px）
    let hipVx = null;
    const prev = rows[i - 1], next = rows[i + 1];
    if (prev && next
      && typeof prev.hip_full_x === 'number' && typeof next.hip_full_x === 'number'
      && typeof prev.time_actual_s === 'number' && typeof next.time_actual_s === 'number'
      && next.time_actual_s > prev.time_actual_s
      && typeof r.leg_full_px === 'number' && r.leg_full_px > 0) {
      hipVx = Math.abs(next.hip_full_x - prev.hip_full_x)
        / (next.time_actual_s - prev.time_actual_s) / r.leg_full_px; // 脚長/秒
    }
    pts.push({
      sh: r.shoulder_width_ratio,
      hip: typeof r.hip_width_ratio === 'number' && isFinite(r.hip_width_ratio)
        ? r.hip_width_ratio : null,
      hipVx,
    });
  }
  if (pts.length < 8) return null;
  // 動作中の局面に絞る: 腰が横に動いている上位フレーム。
  // 真後ろ撮影では腰の横移動が小さいので、その場合は全フレームで見る
  // （ただし真後ろ判定には下の強い条件を課す）。
  const moving = pts.filter((p) => p.hipVx !== null && p.hipVx > 0.35);
  const active = moving.length >= 8 ? moving : pts;
  const sorted = (arr) => arr.slice().sort((a, b) => a - b);
  const q = (arr, f) => arr.length
    ? arr[Math.min(arr.length - 1, Math.floor(arr.length * f))] : null;
  const shVals = sorted(active.map((p) => p.sh));
  const hipVals = sorted(active.map((p) => p.hip).filter((v) => v !== null));
  const p15 = q(shVals, 0.15);
  const med = q(shVals, 0.5);
  const hipP15 = q(hipVals, 0.15);
  const hipMed = q(hipVals, 0.5);
  const diag = {
    n: pts.length, activeN: active.length,
    shP15: Math.round(p15 * 100) / 100,
    shMed: Math.round(med * 100) / 100,
    hipP15: hipP15 === null ? null : Math.round(hipP15 * 100) / 100,
    hipMed: hipMed === null ? null : Math.round(hipMed * 100) / 100,
    moving: moving.length >= 8,
  };
  // 真横: 最も横向きの局面で肩が十分重なる。腰も重なっていれば確実。
  if (p15 < 0.42 && (hipP15 === null || hipP15 < 0.30)) {
    return { angle: 'side', ratio: diag.shP15, diag };
  }
  // 真後ろ: 動作中でも肩が広いまま＋腰も広い＋中央値も広い、の全部。
  // 肩だけ広い（助走で体が開く等）では真後ろと言わない。
  if (p15 > 0.68 && med > 0.78
    && hipP15 !== null && hipP15 > 0.26 && hipMed > 0.32) {
    return { angle: 'rear', ratio: diag.shP15, diag };
  }
  // 斜め後ろ: 中間域で安定している場合のみ
  if (p15 >= 0.45 && p15 <= 0.62 && med < 0.80
    && (hipP15 === null || hipP15 >= 0.16)) {
    return { angle: 'diag', ratio: diag.shP15, diag };
  }
  return { angle: null, ratio: diag.shP15, diag };
}

/* 解析前チェック用の蹴る足の事前推定。粗いサンプリングの計測行から、
 * 「ボールに近く、かつ速く動いている足」を蹴り足とする
 * （findKickTrials の判定と同じ考え方。軸足はボールの横に置かれるため
 * 距離だけでは軸足を選んでしまう）。
 * ballMotionTime（ボール動き出し時刻）があればその近傍だけを見る。
 * 判定できなければ null（確認画面では「自動で判定」のままにする）。
 * 戻り値: { side: 'left'|'right', scoreL, scoreR } | null */
export function estimateKickingFoot(rows, opts = {}) {
  const { fpsSample = 10, ball = null, ballMotionTime = null, videoW = 0, videoH = 0 } = opts;
  if (!rows || rows.length < 4) return null;
  // 粗いサンプリング向けに、つま先の変位から直接速さ（脚長/秒）を測る。
  // 本解析用の footSpeed は平滑化が強く、10fpsではピークが潰れるため使わない。
  const legPx = median(col(rows, 'leg_full_px')) || 400;
  const toeSpeed = (side) => {
    const fx = interp(col(rows, side + '_toe_full_x'));
    const fy = interp(col(rows, side + '_toe_full_y'));
    const sp = new Array(rows.length).fill(NaN);
    for (let i = 1; i < rows.length; i++) {
      if (!isFinite(fx[i]) || !isFinite(fx[i - 1])) continue;
      const t0 = typeof rows[i - 1].time_actual_s === 'number' ? rows[i - 1].time_actual_s : (i - 1) / fpsSample;
      const t1 = typeof rows[i].time_actual_s === 'number' ? rows[i].time_actual_s : i / fpsSample;
      const dt = Math.max(0.5 / fpsSample, Math.min(2 / fpsSample, t1 - t0));
      sp[i] = Math.hypot(fx[i] - fx[i - 1], fy[i] - fy[i - 1]) / dt / legPx;
    }
    return sp;
  };
  const speeds = { left: toeSpeed('left'), right: toeSpeed('right') };
  // 見る範囲: ボール動き出しの前後0.4秒。なければ全体
  let lo = 0, hi = rows.length - 1;
  if (typeof ballMotionTime === 'number' && isFinite(ballMotionTime)) {
    let ci = -1, bd = Infinity;
    rows.forEach((r, i) => {
      const t = typeof r.time_actual_s === 'number' ? r.time_actual_s : i / fpsSample;
      const d = Math.abs(t - ballMotionTime);
      if (d < bd) { bd = d; ci = i; }
    });
    if (ci >= 0 && bd <= 0.5) {
      const w = Math.max(2, Math.round(fpsSample * 0.4));
      lo = Math.max(0, ci - w);
      hi = Math.min(rows.length - 1, ci + w);
    }
  }
  const score = (side) => {
    let best = 0;
    const fx = col(rows, side + '_toe_full_x');
    const fy = col(rows, side + '_toe_full_y');
    for (let i = lo; i <= hi; i++) {
      const sp = speeds[side][i];
      if (!isFinite(sp) || sp <= 0) continue;
      let sc = sp;
      if (ball && videoW && videoH && isFinite(fx[i]) && isFinite(fy[i])) {
        const d = Math.hypot(fx[i] - ball.x * videoW, fy[i] - ball.y * videoH);
        sc = sp / (1 + d / legPx);
      }
      if (sc > best) best = sc;
    }
    return best;
  };
  const scoreL = score('left');
  const scoreR = score('right');
  const hiScore = Math.max(scoreL, scoreR);
  const loScore = Math.min(scoreL, scoreR);
  // 速さが小さすぎる・左右差が小さい場合は自信がないので判定しない
  if (hiScore < 1.0 || hiScore < loScore * 1.3) return null;
  return {
    side: scoreL >= scoreR ? 'left' : 'right',
    scoreL: Math.round(scoreL * 100) / 100,
    scoreR: Math.round(scoreR * 100) / 100,
  };
}

/* 力の伝わり: 大腿→すね→足 の角速度ピークの順序と時刻。
 * 大腿=腿上げ角度の変化、すね=すね角度の変化、足=つま先の速さ。
 * ピーク間隔の標準値は文献にほぼないため、順序と相対タイミングのみ見る。 */
export function chainAnalysis(rows, t, fpsSample, fpsReal, direction = 1, angle = 'side') {
  const from = Math.max(0, t.backswing - Math.round(fpsSample * 0.15), t.impact - Math.round(fpsSample * 0.6));
  const to = Math.min(rows.length - 1, t.impact + Math.round(fpsSample * 0.05));
  const deriv = (key) => {
    const v = interp(col(rows, key));
    const sm = movingAvg(v, 3);
    return gradient(sm).map((g) => g * fpsReal); // °/秒（実時間）
  };
  const thighW = deriv(t.kick + '_thigh_lift_deg');
  const shankW = deriv(t.kick + '_shin_angle_deg');
  const footSp = footSpeed(rows, t.kick, fpsReal, direction, angle === 'side', fpsSample);
  const peakIn = (arr) => {
    let bi = from,
      bv = -Infinity;
    for (let i = from; i <= to; i++) {
      if (isFinite(arr[i]) && arr[i] > bv) {
        bv = arr[i];
        bi = i;
      }
    }
    return {
      index: bi,
      value: bv
    };
  };
  const thigh = peakIn(thighW),
    shank = peakIn(shankW),
    foot = peakIn(footSp);
  const ms = (i) => Math.round((i - t.impact) / fpsReal * 1000);
  const orderOk = thigh.index <= shank.index && shank.index <= foot.index;
  let judgment;
  if (orderOk) judgment = '順序は綺麗です（股関節→膝→足）';
  else if (shank.index < thigh.index) judgment = '膝が先に伸びています';
  else if (foot.index < shank.index) judgment = '足先が先に動いています';
  else judgment = '力の伝わり方が途切れています';
  // チャート用系列（最大値=1に正規化、インパクト=0ms）
  const series = (arr, peak) => {
    const pts = [];
    for (let i = from; i <= to; i++) {
      pts.push([ms(i), peak.value > 0 && isFinite(arr[i]) ? Math.max(0, arr[i] / peak.value) : 0]);
    }
    return pts;
  };
  return {
    orderOk,
    judgment,
    peaks: [{
      key: 'thigh',
      label: '股関節',
      ms: ms(thigh.index),
      value: Math.round(thigh.value)
    }, {
      key: 'shank',
      label: '膝（すね）',
      ms: ms(shank.index),
      value: Math.round(shank.value)
    }, {
      key: 'foot',
      label: '足',
      ms: ms(foot.index),
      value: Math.round(foot.value * 10) / 10
    }, ],
    series: [{
      key: 'thigh',
      label: '股関節',
      pts: series(thighW, thigh)
    }, {
      key: 'shank',
      label: '膝（すね）',
      pts: series(shankW, shank)
    }, {
      key: 'foot',
      label: '足',
      pts: series(footSp, foot)
    }, ],
  };
}

function kickTrialMetrics(rows, t, fpsSample, fpsReal, opts) {
  const D = KICK.detect;
  const {
    kick,
    support,
    step,
    contact: c,
    backswing: b,
    impact: imp
  } = t;
  const m = (i, key) => medAt(rows, i, key);
  const scale = cmPerPx(rows, opts.heightCm); // cm/px
  const legRealM = opts.heightCm * KICK.speed.legRatioOfHeight / 100;

  // 最後の一歩の速さ: 軸足接地直前の腰の移動速度（進行方向成分、m/s）
  let lastStepSpeed = null;
  {
    const hx = interp(col(rows, 'hip_full_x'));
    const sm = movingAvg(hx, 3);
    const vals = [];
    for (let i = Math.max(step, c - Math.round(fpsSample * 0.4)); i <= c; i++) {
      if (i > 0) vals.push(opts.direction * (sm[i] - sm[i - 1]) * fpsReal);
    }
    const v = vals.length ? Math.max(...vals) : null;
    if (v !== null && scale) lastStepSpeed = Math.round(Math.max(0, v) * scale) / 100;
    if (lastStepSpeed !== null && lastStepSpeed > 12) lastStepSpeed = null; // あり得ない値は判定保留
  }
  // 軸足のすね角度（接地時。正=すねが後ろに倒れている＝ブレーキ）
  const supportShin = m(c, support + '_shin_angle_deg');
  const supportKneePlant = m(c, support + '_knee_angle_deg');
  const supportKneeImpact = m(imp, support + '_knee_angle_deg');
  const knees = [];
  for (let i = c; i <= imp; i++) {
    const v = fnum(rows[i], support + '_knee_angle_deg');
    if (v !== null) knees.push(v);
  }
  const supportSink = (supportKneePlant !== null && knees.length) ?
    Math.round((supportKneePlant - Math.min(...knees)) * 10) / 10 : null;

  // 軸足位置（ボールとの距離）。定義は画面の脚注に明記する:
  // 前後 = 軸足の足首とボール中心の差（正=ボールより奥、負=手前）
  // 横 = 軸足の外側（足首の外側を目安）からボール中心まで
  let supportAP = null,
    supportLat = null;
  if (opts.ball && scale && opts.videoW && opts.videoH) {
    const ax = m(c, support + '_ankle_full_x'),
      ay = m(c, support + '_ankle_full_y');
    if (ax !== null && ay !== null) {
      const bx = opts.ball.x * opts.videoW;
      const by = opts.ball.y * opts.videoH;
      supportAP = Math.round(opts.direction * (ax - bx) * scale);
      supportLat = Math.round(Math.abs(ax - bx) * scale + 4);
      // 妥当性チェック: 軸足から1m以上離れた「ボール」は誤検出とみなす
      // （真っ黒な確認画面等でボール位置がずれた場合に -135cm のような
      //  あり得ない値を出さないため）。判定保留にする。
      if (Math.abs(supportAP) > 60 || supportLat > 80
        || Math.abs(by - ay) * scale > 80) {
        supportAP = null;
        supportLat = null;
      }
    }
  }

  const kickKneesBack = [];
  for (let i = Math.max(0, b - Math.round(fpsSample * D.kneeBackWindowSec)); i <= b; i++) {
    const v = fnum(rows[i], kick + '_knee_angle_deg');
    if (v !== null) kickKneesBack.push(v);
  }
  // 骨盤の傾き（インパクト時。正=軸足側が高い）
  let pelvisTilt = null;
  {
    const supY = m(imp, support + '_hip_full_y'),
      kickY = m(imp, kick + '_hip_full_y');
    const supX = m(imp, support + '_hip_full_x'),
      kickX = m(imp, kick + '_hip_full_x');
    if (supY !== null && kickY !== null && supX !== null && kickX !== null) {
      const w = Math.abs(supX - kickX);
      if (w > 5) pelvisTilt = Math.round(Math.atan2(kickY - supY, w) * 180 / Math.PI * 10) / 10;
    }
  }
  // 振り抜き方向（インパクト直後のつま先の向き、参考値）
  let swingThrough = null;
  {
    const fx = col(rows, kick + '_toe_full_x'),
      fy = col(rows, kick + '_toe_full_y');
    const i2 = Math.min(rows.length - 1, imp + 2);
    if (isFinite(fx[imp]) && isFinite(fx[i2])) {
      swingThrough = Math.round(Math.atan2(-(fy[i2] - fy[imp]), opts.direction * (fx[i2] - fx[imp])) * 180 / Math.PI);
    }
  }
  let swingSpeedMs = Math.round(t.footSpeedPeak * legRealM * 10) / 10;
  if (!(swingSpeedMs >= 2 && swingSpeedMs <= 35)) swingSpeedMs = null; // あり得ない値は判定保留
  const chain = chainAnalysis(rows, t, fpsSample, fpsReal, opts.direction, opts.angle);
  return {
    lastStepSpeed,
    supportShin: supportShin === null ? null : Math.round(supportShin * 10) / 10,
    supportKneePlant,
    supportKneeImpact,
    supportSink,
    supportAP,
    supportLat,
    backswingHip: m(b, kick + '_hip_angle_deg'),
    backswingThigh: m(b, kick + '_thigh_lift_deg'),
    backswingKneeMin: kickKneesBack.length ? Math.round(Math.min(...kickKneesBack) * 10) / 10 : null,
    impactKnee: m(imp, kick + '_knee_angle_deg'),
    impactAnkle: m(imp, kick + '_ankle_angle_deg'),
    trunkImpact: m(imp, 'trunk_lean_deg'),
    pelvisTilt,
    swingThrough,
    footSpeedPeak: t.footSpeedPeak,
    swingSpeedMs,
    estBall: estimateBallSpeed(swingSpeedMs),
    chainOrderOk: chain.orderOk ? 1 : 0,
    chain,
  };
}

/* 撮影角度ごとの判定レベル（2=判定 / 1=参考 / 0=表示のみ / -1=出さない） */
export function kickGate(metricKey, angle) {
  const g = KICK.gating[metricKey];
  if (!g) return 2;
  return g[angle] ?? 2;
}

function kickEventLines(kind, t, tm, angle) {
  const kj = SIDE_J[t.kick],
    sj = SIDE_J[t.support];
  const lines = [], tones = [];
  const push = (tone, text) => { lines.push(text); tones.push(tone); };
  const gate = (k) => kickGate(k, angle);
  if (kind === 'step') {
    if (gate('lastStepSpeed') >= 1 && tm.lastStepSpeed !== null) {
      if (tm.lastStepSpeed >= KICK.issue.lastStepSlowMs) {
        push('good', `最後の一歩の速さ ${tm.lastStepSpeed.toFixed(1)}m/s。加速して踏み込めている`);
      } else {
        push('bad', `最後の一歩の速さ ${tm.lastStepSpeed.toFixed(1)}m/s。踏み込みが遅い。最後の一歩で加速する`);
      }
    } else {
      push('neutral', 'この角度では最後の一歩の速さは判定できません');
    }
  } else if (kind === 'contact') {
    if (gate('supportShin') >= 1 && tm.supportShin !== null) {
      if (tm.supportShin >= KICK.issue.shinForwardDeg) {
        push('good', `軸足のすね${Math.round(tm.supportShin)}°、後ろに倒れてブレーキが効いている`);
      } else {
        push('bad', `軸足のすね${Math.round(tm.supportShin)}°、前に倒れている。すねを後ろに倒してブレーキをかける`);
      }
    } else if (gate('supportShin') < 0) {
      push('neutral', 'この角度では軸足のすねは判定できません');
    }
    // 軸足距離は参考表示のみ（誤差が大きく、良し悪しは弾道の意図で変わるため判定しない）
    if (tm.supportAP !== null && gate('supportAP') >= 1) {
      push('neutral', `軸足の前後位置 ${tm.supportAP >= 0 ? '+' : ''}${tm.supportAP}cm（参考・正=奥）`);
    }
    if (tm.supportLat !== null && gate('supportLat') >= 1) {
      push('neutral', `軸足の横距離 ${tm.supportLat}cm（参考）`);
    }
    if (tm.supportKneePlant !== null) {
      push('neutral', `軸足膝${Math.round(tm.supportKneePlant)}°（接地時）。接地直前に膝を伸ばしてブレーキをかける`);
    }
  } else if (kind === 'backswing') {
    push('neutral', 'バックスイング最大（参考）。引きの大きさ自体は目標にしない');
    if (tm.backswingThigh !== null) push('neutral', `${kj}腿の後方への引き ${Math.round(Math.abs(tm.backswingThigh))}°`);
    if (tm.backswingKneeMin !== null) push('neutral', `${kj}膝の畳み ${Math.round(tm.backswingKneeMin)}°`);
  } else if (kind === 'impact') {
    if (gate('estSpeed') >= 2 && tm.estBall) {
      push('neutral', `推定キック速度 約${tm.estBall.center}km/h（${tm.estBall.low}〜${tm.estBall.high}km/h）`);
    }
    if (tm.swingSpeedMs !== null) {
      push('neutral', `足の速さ ${tm.swingSpeedMs.toFixed(1)}m/s（インパクト推定）`);
    } else {
      push('neutral', '足の速さは判定保留（撮影fpsの設定を確認してください）');
    }
    if (tm.impactKnee !== null && gate('impactKnee') >= 0) {
      if (tm.impactKnee >= KICK.issue.impactKneeBentDeg) {
        push('good', `${kj}膝${Math.round(tm.impactKnee)}°、伸びて当たっている`);
      } else {
        push('bad', `${kj}膝${Math.round(tm.impactKnee)}°、曲がったまま当たっている。膝が伸びた位置で当てる`);
      }
    }
    if (tm.impactAnkle !== null) {
      if (tm.impactAnkle >= KICK.issue.impactAnkleSoftDeg) {
        push('good', `${kj}足首${Math.round(tm.impactAnkle)}°、固めて当たっていて蹴り足が重い`);
      } else {
        push('bad', `${kj}足首${Math.round(tm.impactAnkle)}°、足首が負けている。足首を固めて当てる`);
      }
    }
    if (tm.swingThrough !== null) {
      push('neutral', `振り抜き方向 ${tm.swingThrough}°（参考。フォロースルーは作らない）`);
    }
  }
  const pairs = lines.map((text, i) => [text, tones[i]]).filter(([text]) => Boolean(text));
  if (!pairs.length) return { lines: ['判定材料が不足しています'], tones: ['neutral'] };
  const kept = pairs.slice(0, 4);
  return { lines: kept.map(([text]) => text), tones: kept.map(([, tone]) => tone) };
}

/* ---------- 履歴（前回との変化） ---------- */
export function appendHistory(list, entry, cap = 50) {
  const arr = (list || []).filter((e) => !(entry.fileKey && e.fileKey === entry.fileKey));
  arr.push(entry);
  return arr.slice(-cap);
}
export function previousSameSide(list, side, fileKey = null) {
  const arr = (list || []).filter((e) => e.side === side && (!fileKey || e.fileKey !== fileKey));
  return arr.length ? arr[arr.length - 1] : null;
}
export function historyDiff(current, prev) {
  if (!current || !prev) return {};
  const out = {};
  for (const k of Object.keys(current)) {
    const a = current[k],
      b = prev[k];
    if (typeof a === 'number' && typeof b === 'number' && isFinite(a) && isFinite(b)) {
      out[k] = Math.round((a - b) * 10) / 10;
    }
  }
  return out;
}

/* インパクトの膝・足首課題の文面。片方だけが基準外のときは、その部位
 * だけを名指しする（足首が良いのに両方直すよう言うと、
 * 場面カードのいい点と矛盾するため。2026-12-12 ユーザー指摘）。 */
export function impactSoftWording(kneeBad, ankleBad) {
  if (kneeBad && ankleBad) {
    return {
      label: 'インパクトで膝・足首が曲がる（蹴り足が「軽い」）',
      drill: '壁当てで膝・足首を伸ばして当てる反復',
      point: '膝が伸びた位置で、足首を固めて当てる',
      pointDesc: '当たる瞬間に膝が曲がっていると力が逃げ、足首が負けると蹴り足が軽くなります。膝が伸び切る手前でボールに当て、足首を固めたまま足全体でボールを捉えてください。',
      guide: '膝が伸びた位置で、足首を固めて当てる',
      checkCriterion: 'インパクト時膝・足首角度が前回より伸びる',
      checkText: 'インパクト時膝角度・足首角度が前回より伸びているか',
    };
  }
  if (kneeBad) {
    return {
      label: 'インパクトで膝が曲がる（蹴り足が「軽い」）',
      drill: '壁当てで膝が伸びた位置で当てる反復',
      point: '膝が伸びた位置で当てる',
      pointDesc: '当たる瞬間に膝が曲がっていると、力が逃げて蹴り足が軽くなります。膝が伸び切る手前でボールに当てるイメージで、足全体でボールを捉えてください。足首の固さは保てているので、そのままにしましょう。',
      guide: '膝が伸びた位置で当てる',
      checkCriterion: 'インパクト時膝角度が前回より伸びる',
      checkText: 'インパクト時膝角度が前回より伸びているか',
    };
  }
  return {
    label: 'インパクトで足首が曲がる（蹴り足が「軽い」）',
    drill: '壁当てで足首固定の反復',
    point: '足首を固めて当てる',
    pointDesc: '当たる瞬間に足首が負けると、蹴り足が軽くなってボールに力が伝わりません。膝の伸びは保てているので、足首を固めたまま、足全体でボールを捉えてください。',
    guide: '足首を固めて当てる',
    checkCriterion: 'インパクト時足首角度が前回より伸びる',
    checkText: 'インパクト時足首角度が前回より伸びているか',
  };
}

export function analyzeKick(rows, fpsSample, fpsReal, opts = {}) {
  const angle = opts.angle || 'side';
  const heightCm = opts.heightCm || KICK.speed.defaultHeightCm;
  const direction = opts.direction || 1;
  const ballInfo = { ball: opts.ball || null, videoW: opts.videoW, videoH: opts.videoH, motionTime: opts.ballMotionTime ?? null };
  let trials = findKickTrials(rows, fpsSample, fpsReal, opts.sideOverride || null, direction, angle, ballInfo);
  if (!trials.length) {
    // 人物が小さい映像等で検出が不安定な場合の緩和リトライ
    // （通常条件で見つかればこちらは使わない）
    trials = findKickTrials(rows, fpsSample, fpsReal, opts.sideOverride || null, direction, angle, ballInfo, 1);
    if (!trials.length) {
      trials = findKickTrials(rows, fpsSample, fpsReal, opts.sideOverride || null, direction, angle, ballInfo, 2);
    }
  }
  // 助走中の脚の振りをキックと誤認しないよう、最も速いピークの6割未満の候補は除く
  if (trials.length > 1) {
    const maxPeak = Math.max(...trials.map((t) => t.footSpeedPeak));
    trials = trials.filter((t) => t.footSpeedPeak >= maxPeak * 0.6);
  }
  if (opts.segments && opts.segments.length) {
    const slack = Math.round(fpsSample * 1.0);
    const filtered = trials.filter((t) => opts.segments.some(([a, b]) => t.impact >= a - slack && t.impact <= b + slack));
    if (filtered.length) trials = filtered;
  }
  if (!trials.length) {
    throw new Error('キック動作（足の速さのピーク）を検出できませんでした。助走の最後の一歩からインパクトまでが収まる映像で試してください。');
  }
  const mOpts = {
    heightCm,
    direction,
    ball: opts.ball || null,
    videoW: opts.videoW,
    videoH: opts.videoH
  };
  for (const t of trials) t.metrics = kickTrialMetrics(rows, t, fpsSample, fpsReal, mOpts);
  const shown = trials.slice(0, KICK.detect.maxTrialsShown);
  // 分析範囲: 最後の一歩の少し前〜インパクトの少し後（助走→インパクト→振り抜き）
  const segments = (() => {
    const segs = [];
    for (const t of shown) {
      const a = Math.max(0, t.step - Math.round(fpsSample * 0.3));
      const b = Math.min(rows.length, t.impact + Math.round(fpsSample * 0.5));
      if (segs.length && a <= segs[segs.length - 1][1]) {
        segs[segs.length - 1][1] = Math.max(segs[segs.length - 1][1], b);
      } else segs.push([a, b]);
    }
    return segs;
  })();

  const events = [];
  for (const t of shown) {
    const tm = t.metrics;
    const sj = SIDE_S[t.support],
      kj = SIDE_S[t.kick];
    const spec = [
      ['step', t.step, `最後の一歩（踏み出し）`,
        [
          [sj + '_hip', sj + '_knee'],
          [sj + '_knee', sj + '_ank']
        ], sj + '_ank'
      ],
      ['contact', t.contact, `軸足接地（${SIDE_J[t.support]}軸）`,
        [
          [sj + '_knee', sj + '_ank']
        ], sj + '_ank'
      ],
      ['backswing', t.backswing, `バックスイング最大（参考・${SIDE_J[t.kick]}蹴り）`,
        [
          [kj + '_hip', kj + '_knee'],
          [kj + '_knee', kj + '_ank']
        ], kj + '_hip'
      ],
      ['impact', t.impact, `インパクト（推定・${SIDE_J[t.kick]}蹴り）`,
        [
          [kj + '_hip', kj + '_knee'],
          [kj + '_knee', kj + '_ank']
        ], kj + '_ank'
      ],
    ];
    for (const [kind, idx, label, hl, focus] of spec) {
      const evLines = kickEventLines(kind, t, tm, angle);
      events.push({
        index: idx,
        label,
        lines: evLines.lines,
        lineTones: evLines.tones,
        red: [],
        highlight: hl,
        focus,
        timeS: rows[idx].time_s,
      });
    }
  }
  events.sort((a, b) => a.index - b.index);

  const med = (vals) => {
    const v = median(vals);
    return v === null ? null : Math.round(v * 10) / 10;
  };
  const std = (vals) => {
    const v = finiteVals(vals);
    if (v.length < 2) return null;
    const mu = mean(v);
    return Math.round(Math.sqrt(v.reduce((s, x) => s + (x - mu) ** 2, 0) / v.length) * 10) / 10;
  };
  const g = (k) => trials.map((t) => t.metrics[k]);
  const side = trials[0].kick;
  const current = {
    lastStepSpeed: med(g('lastStepSpeed')),
    supportShin: med(g('supportShin')),
    supportAP: med(g('supportAP')),
    supportLat: med(g('supportLat')),
    supportKneePlant: med(g('supportKneePlant')),
    supportKneeImpact: med(g('supportKneeImpact')),
    supportSink: med(g('supportSink')),
    backswingThigh: med(g('backswingThigh')),
    impactKnee: med(g('impactKnee')),
    impactAnkle: med(g('impactAnkle')),
    trunkImpact: med(g('trunkImpact')),
    pelvisTilt: med(g('pelvisTilt')),
    swingSpeedMs: med(g('swingSpeedMs')),
    estBallCenter: med(trials.map((t) => (t.metrics.estBall ? t.metrics.estBall.center : null))),
  };
  const prev = opts.prevEntry || null;
  const diff = historyDiff(current, prev ? prev.metrics : null);

  const ballKnown = !!opts.ball;
  const rowDef = [
    // [key, label, unit, gateKey, note]
    ['lastStepSpeed', '最後の一歩の速さ（主指標）', 'm/s', 'lastStepSpeed', '変化で見る'],
    ['supportShin', '軸足のすね角度（接地時・主指標）', '°', 'supportShin', '正=後ろ倒れ（ブレーキ）'],
    ['supportAP', '軸足の前後位置（参考）', 'cm', 'supportAP', '参考：正=奥。弾道の意図で良し悪しが変わるため判定しません'],
    ['supportLat', '軸足の横距離（参考）', 'cm', 'supportLat', '参考：弾道の意図で良し悪しが変わるため判定しません'],
    ['supportKneePlant', '軸足膝（接地時）', '°', 'supportKnee', '変化で見る'],
    ['supportKneeImpact', '軸足膝（インパクト時）', '°', 'supportKnee', '接地時より曲がる方向が参考（暫定）'],
    ['supportSink', '軸足の沈み込み量（補助）', '°', 'supportSink', '変化で見る'],
    ['backswingThigh', 'バックスイングの腿の引き（参考）', '°', 'backswing', '大きさは目標にしない'],
    ['impactKnee', 'インパクト時 膝角度', '°', 'impactKnee', '変化で見る'],
    ['impactAnkle', 'インパクト時 足首角度（重さの代理）', '°', 'impactAnkle', '変化で見る'],
    ['pelvisTilt', '骨盤の傾き（重さの代理）', '°', 'pelvisTilt', '正=軸足側が高い'],
    ['trunkImpact', '体幹前傾（インパクト時）', '°', 'trunk', '変化で見る'],
    ['swingSpeedMs', '足の速さ（スイング速度）', 'm/s', 'estSpeed', '変化で見る'],
  ];
  const summaryRows = rowDef.map(([key, label, unit, gateKey, note]) => {
    const level = kickGate(gateKey, angle);
    let holdText = null;
    if (level < 0) holdText = 'この角度では判定できません';
    else if ((key === 'supportAP' || key === 'supportLat') && !ballKnown) holdText = '判定保留（ボール位置不明）';
    else if (current[key] === null) holdText = '判定保留';
    return {
      key,
      label,
      value: current[key],
      unit,
      level,
      note,
      holdText,
      diff: (key in diff) ? diff[key] : null,
      reference: level === 0 || level === 1 || key === 'supportAP' || key === 'supportLat',
    };
  });

  const inSegArr = new Array(rows.length).fill(false);
  for (const [a, b] of segments)
    for (let i = Math.max(0, a); i < Math.min(rows.length, b); i++) inSegArr[i] = true;
  const detection = detectionOf(rows, inSegArr);
  const lowDetection = (detection.segFrames > 0 ?
    detection.detectedInSeg / detection.segFrames :
    detection.rate) < 0.3;

  // 課題提示（NG集＋暫定表）。その角度で測れた課題だけを出す。
  const byId = (id) => KICK.issues.find((x) => x.id === id);
  const I = KICK.issue;
  const found = [];
  if (kickGate('supportShin', angle) >= 1 && current.supportShin !== null &&
    current.supportShin < I.shinForwardDeg) {
    found.push({
      ...byId('kick_support_shin_forward'),
      prio: 1,
      valueText: `軸足のすね ${Math.round(current.supportShin)}°（前に倒れている）`
    });
  }
  const chainTrial = shown[0];
  if (kickGate('chain', angle) >= 1 && chainTrial && !chainTrial.metrics.chain.orderOk) {
    found.push({
      ...byId('kick_chain_broken'),
      prio: 2,
      valueText: chainTrial.metrics.chain.judgment
    });
  }
  const kneeBad = kickGate('impactKnee', angle) >= 1
    && current.impactKnee !== null && current.impactKnee < I.impactKneeBentDeg;
  const ankleBad = kickGate('impactAnkle', angle) >= 1
    && current.impactAnkle !== null && current.impactAnkle < I.impactAnkleSoftDeg;
  if (kneeBad || ankleBad) {
    const parts = [];
    if (kneeBad) parts.push(`膝 ${Math.round(current.impactKnee)}°`);
    if (ankleBad) parts.push(`足首 ${Math.round(current.impactAnkle)}°`);
    found.push({
      ...byId('kick_impact_soft'),
      ...impactSoftWording(kneeBad, ankleBad),
      prio: 3,
      valueText: `インパクト時 ${parts.join(' / ')}`
    });
  }
  if (kickGate('lastStepSpeed', angle) >= 1 && current.lastStepSpeed !== null &&
    current.lastStepSpeed < I.lastStepSlowMs) {
    found.push({
      ...byId('kick_last_step_slow'),
      prio: 4,
      valueText: `最後の一歩の速さ ${current.lastStepSpeed.toFixed(1)}m/s`
    });
  }
  found.sort((a, b) => a.prio - b.prio);
  const issues = lowDetection ? [] : found.slice(0, 4);
  issues.forEach((g, i) => { g.rank = i + 1; });
  const top = issues.length ? issues[0] :
    (lowDetection ? null : {
      ...KICK.maintain,
      valueText: '主指標に大きな崩れなし'
    });
  const guidance = {
    issues,
    top,
    maintain: !issues.length && !!top,
    provisional: true,
    hold: lowDetection,
    dontList: KICK.dontList,
    provisionalText: 'キックの課題・おすすめドリル・意識ポイントは暫定です。目安は出さず、前回との変化で確かめてください。',
  };

  const notes = lowDetection ?
    [{
      chip: '判定保留',
      text: '検出が少なく判定できません。人物が大きく写る距離で撮り直してください'
    }] :
    [{
      chip: 'いい点',
      text: !issues.length ?
        '大きな課題は見つかりませんでした。今の形を維持しながら、再現性を高めましょう' :
        chainTrial && chainTrial.metrics.chain.orderOk ?
        '力の伝わる順序（股関節→膝→足）がそろっている' :
        '場面ごとのチェックで軸足とブレーキの形を確認'
    }, {
      chip: '次に試すこと',
      text: top ? `${top.drill}（意識ポイント：${top.point}）` : '場面ごとのチェックを確認'
    }, ];
  const cue = lowDetection ? '判定保留：検出が少なく判定できません' : top.point;
  const cueDesc = lowDetection ? '' : (top.pointDesc || '');

  const estBall = combineBallSpeed(estimateBallSpeed(current.swingSpeedMs), opts.ballDirectMs ?? null, { depthSuspected: !!opts.ballDepthSuspected });
  const kickSummary = {
    side,
    sideLabel: SIDE_J[side] + '足',
    angle,
    angleLabel: (KICK.angles.find((a) => a.id === angle) || {}).label || angle,
    trials: trials.length,
    heightCm,
    heightAssumed: !opts.heightProvided,
    ballKnown,
    ballSource: opts.ballSource || null,
    estBall: kickGate('estSpeed', angle) >= 2 ? estBall : null,
    swingSpeedMs: current.swingSpeedMs,
    lastStepSpeed: current.lastStepSpeed,
    supportShin: current.supportShin,
    impactAnkle: current.impactAnkle,
    pelvisTilt: current.pelvisTilt,
    chain: chainTrial ? chainTrial.metrics.chain : null,
    hasPrev: !!prev,
    prevDate: prev ? prev.date : null,
    variability: {
      supportAP: std(g('supportAP')),
      swingSpeedMs: std(g('swingSpeedMs')),
    },
  };

  // イベント別の指標表（カードとイベント動画パネルで共用）。
  // キックは目安を出さない。赤は「前に倒れている」など方向性が明確なものだけ。
  function metricFn(i, label = '') {
    let t = shown[0],
      best = Infinity;
    for (const x of shown) {
      const d = Math.min(...['step', 'contact', 'backswing', 'impact'].map((k) => Math.abs(x[k] - i)));
      if (d < best) {
        best = d;
        t = x;
      }
    }
    const tm = t.metrics;
    const put = (sideName, v) => (sideName === 'left' ? [v, null] : [null, v]);
    const fmtDeg = (v) => (v === null || v === undefined ? '—' : Math.round(v) + '°');
    const rowObj = (name, sideName, v, red = false, good = false) => {
      const [L, R] = sideName ? put(sideName, v) : [v, null];
      const toneOf = (x) => (x === null || x === undefined) ? '' : red ? 'bad' : good ? 'good' : '';
      return {
        label: name,
        lText: fmtDeg(L),
        rText: fmtDeg(R),
        rangeText: '変化で見る',
        toneL: toneOf(L),
        toneR: toneOf(R),
        redL: red && L !== null,
        redR: red && R !== null,
      };
    };
    const shinV = medAt(rows, i, t.support + '_shin_angle_deg');
    return [
      rowObj('軸足のすね', t.support, shinV,
        label.startsWith('軸足接地') && shinV !== null && shinV < KICK.issue.shinForwardDeg,
        label.startsWith('軸足接地') && shinV !== null && shinV >= KICK.issue.shinForwardDeg),
      rowObj('軸足膝', t.support, medAt(rows, i, t.support + '_knee_angle_deg')),
      rowObj('蹴り膝', t.kick, medAt(rows, i, t.kick + '_knee_angle_deg')),
      rowObj('股関節', t.kick, medAt(rows, i, t.kick + '_hip_angle_deg')),
      rowObj('足首', t.kick, medAt(rows, i, t.kick + '_ankle_angle_deg')),
      rowObj('体幹', null, medAt(rows, i, 'trunk_lean_deg')),
    ];
  }
  return {
    segments,
    segmentTimes: segmentTimes(rows, segments),
    direction,
    events,
    trials,
    summaryRows,
    notes,
    guidance,
    detection,
    cue,
    cueDesc,
    metricFn,
    provisional: true,
    modeLabel: 'キック',
    kick: kickSummary,
    historyEntry: {
      side,
      angle,
      metrics: current
    },
  };
}
