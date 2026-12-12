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
import { SPRINT, SHOOT, APP } from './config.js';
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
  const lines = [];
  if (label.startsWith('腿上げ')) {
    const th = m(side + '_thigh_lift_deg');
    if (th !== null) {
      if (th < R.thigh[0] - TOL) lines.push(`${sj}腿上げ${fmt0(th)}、目安${R.thigh[0]}°に${Math.round(R.thigh[0] - th)}°不足。膝を前へ引き上げる`);
      else if (th > R.thigh[1] + TOL) lines.push(`${sj}腿上げ${fmt0(th)}、上がりすぎ。真下に置く準備を`);
      else lines.push(`${sj}腿上げ${fmt0(th)}、目安内。この高さを速い走りでも再現する`);
    }
    const sh = m(side + '_shin_angle_deg');
    if (sh !== null) {
      if (sh < C.shinBack) lines.push(`${sj}脛${fmt0(sh)}、後ろに寝ている。膝の下に足を落とす意識で脛を立てる`);
      else if (sh > C.shinForward) lines.push(`${sj}脛${fmt0(sh)}、前に倒れすぎ`);
      else lines.push(`${sj}脛${fmt0(sh)}、立っている`);
    }
    const kn = m(side + '_knee_angle_deg');
    if (kn !== null) {
      if (kn < C.kneeAtThighLow) lines.push(`${sj}膝${fmt0(kn)}、畳みすぎ。腿を上げた位置で脛を立ててから置く`);
      else if (kn > C.kneeAtThighHigh) lines.push(`${sj}膝${fmt0(kn)}、伸びすぎ。膝を畳んで引き上げる`);
    }
  } else if (label.startsWith('接地')) {
    const kn = m(side + '_knee_angle_deg');
    if (kn !== null) {
      if (kn < C.kneeContactLow) lines.push(`${sj}膝${fmt0(kn)}、曲がりすぎ。軽く曲げて真下に置き、反発を使う`);
      else if (kn > C.kneeContactHigh) lines.push(`${sj}膝${fmt0(kn)}、伸びすぎ。衝撃が大きくなる`);
      else lines.push(`${sj}膝${fmt0(kn)}、目安内。この接地を繰り返す`);
    }
    const pos = m(side + '_foot_x_rel_hip_norm');
    if (pos !== null) {
      if (pos > R.contactPos[1]) lines.push(`${sj}接地が体の前（${fmtSigned(pos)}）。真下に置く`);
      else if (pos < R.contactPos[0]) lines.push(`${sj}接地が体の後ろ（${fmtSigned(pos)}）`);
      else lines.push(`${sj}接地位置は真下付近（${fmtSigned(pos)}）`);
    }
    const an = m(side + '_ankle_angle_deg');
    if (an !== null) {
      if (an < C.ankleLow) lines.push(`${sj}足首${fmt0(an)}、つま先が下がりすぎ。足首を固めて接地する`);
      else if (an > C.ankleHigh) lines.push(`${sj}足首${fmt0(an)}、つま先が上がりすぎ`);
    }
  } else if (label.startsWith('離地')) {
    const hp = m(side + '_hip_angle_deg');
    if (hp !== null) {
      if (hp < C.hipToeOffLow) lines.push(`${sj}股関節${fmt0(hp)}、伸展不足。脚を後ろに残して押し切る`);
      else if (hp > C.hipToeOffHigh) lines.push(`${sj}股関節${fmt0(hp)}、反りすぎ`);
      else lines.push(`${sj}股関節${fmt0(hp)}、伸展できている`);
    }
    const kn = m(side + '_knee_angle_deg');
    if (kn !== null) {
      if (kn < C.kneeToeOffLow) lines.push(`${sj}膝${fmt0(kn)}、離地で膝が曲がりすぎ。蹴り切ってから畳む`);
      else lines.push(`${sj}膝${fmt0(kn)}、蹴り切れている`);
    }
    const oth = m(oside + '_thigh_lift_deg');
    if (oth !== null) {
      lines.push(oth >= R.thigh[0]
        ? `反対の${oj}腿上げ${fmt0(oth)}、シザースが効いている`
        : `反対の${oj}腿上げ${fmt0(oth)}、シザースが弱い`);
    }
  } else if (label.startsWith('腕振り')) {
    const el = m(side + '_elbow_angle_deg');
    if (el !== null) {
      if (el > C.elbowHigh) lines.push(`${sj}肘${fmt0(el)}、伸びている。90°前後に曲げて前後に振る`);
      else if (el < C.elbowLow) lines.push(`${sj}肘${fmt0(el)}、曲がりすぎ。少し開いて振る`);
      else lines.push(`${sj}肘${fmt0(el)}、目安内。この曲げ方で振り続ける`);
    }
    const oth = m(oside + '_thigh_lift_deg');
    if (oth !== null) {
      lines.push(oth >= R.thigh[0]
        ? `反対の${oj}腿上げ${fmt0(oth)}、腕と脚の連動あり`
        : `反対の${oj}腿上げ${fmt0(oth)}、連動が弱い。腕と対側脚を合わせて前へ`);
    }
  }
  const trunk = m('trunk_lean_deg');
  if (trunk !== null) {
    if (trunk < C.trunkLow) lines.push(`体幹${fmt0(trunk)}、立ちすぎ。軽い前傾を保つ`);
    else if (trunk > C.trunkHigh) lines.push(`体幹${fmt0(trunk)}、前傾が強い。腰を立てて胸を開く`);
    else lines.push(`体幹${fmt0(trunk)}、前傾は適正`);
  }
  return lines.length ? lines.slice(0, 4) : ['判定材料が不足しています'];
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

  // 代表イベント: 種類×左右ごとに良い例1つと悪い例1つ
  const groups = new Map();
  for (const [i, lb] of raw) {
    if (!groups.has(lb)) groups.set(lb, []);
    groups.get(lb).push(i);
  }
  const keep = new Set();
  for (const [lb, idxs] of groups) {
    if (idxs.length <= 2) idxs.forEach((i) => keep.add(i));
    else {
      const scored = idxs.slice().sort((a, b) => sprintEvDev(rows, a, lb) - sprintEvDev(rows, b, lb));
      keep.add(scored[0]); keep.add(scored[scored.length - 1]);
    }
  }
  const events = [...keep].sort((a, b) => a - b).map((i) => {
    const lb = raw.get(i);
    const hl = sprintHighlight(lb);
    const lines = sprintEvLines(rows, i, lb);
    // 腿上げピークには反対腕との連動のずれを添える（ペアが取れた場面のみ）
    if (lb.startsWith('腿上げ') && lagByThighIndex.has(i)) {
      lines.push(syncLagLine(lagByThighIndex.get(i)));
    }
    return {
      index: i, label: lb, lines,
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
  const issues = hold.lowDetection ? [] : found.slice(0, 2);
  const top = issues.length ? issues[0] : (hold.lowDetection ? null : { ...SPRINT.maintain, valueText: '主要な数値は目安内' });
  const guidance = { issues: top && !issues.length ? [top] : issues, top, provisional: false, hold: hold.lowDetection };

  const notes = hold.lowDetection
    ? [{ chip: '判定保留', text: '検出が少なく判定できません。人物が大きく写る距離で撮り直してください' }]
    : [
      { chip: 'いい点', text: good.length ? good.join('。') : '接地位置と体幹を確認' },
      { chip: '悪い点', text: bad.length ? bad.join('。') : '大きな逸脱なし' },
    ];
  const cue = hold.lowDetection
    ? '判定保留：検出が少なく判定できません'
    : '意識ポイント：' + top.point;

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
  return { segments, segmentTimes: segmentTimes(rows, segments), direction, events, summaryRows, extraRows, notes, guidance, detection, hold, cue, metricFn, sync: syncBySide };
}

/* =====================================================================
 * シュート
 * ===================================================================== */
const SIDE_J = { left: '左', right: '右' };
const SIDE_S = { left: 'l', right: 'r' };

function footSpeed(rows, side, fpsReal) {
  const s = SIDE_S[side];
  const fx = col(rows, 'lm_' + s + '_foot_x').map((v) => v * 960);
  const fy = col(rows, 'lm_' + s + '_foot_y').map((v) => v * 960);
  const leg = col(rows, 'leg_len_px');
  const sp = new Array(rows.length).fill(NaN);
  for (let i = 1; i < rows.length; i++) {
    if (isFinite(fx[i]) && isFinite(fx[i - 1]) && isFinite(leg[i]) && leg[i] > 0) {
      sp[i] = Math.hypot(fx[i] - fx[i - 1], fy[i] - fy[i - 1]) * fpsReal / leg[i];
    }
  }
  return smoothArr(sp, 2);
}

function supportContact(rows, support, backswingI, fps) {
  const D = SHOOT.detect;
  // 軸足接地も元動画座標の足首yで判定する（クロップ追従の影響を受けない）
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
  let best = lo, bestV = -Infinity;
  window.forEach((v, q) => { if (isFinite(v) && v > bestV) { bestV = v; best = lo + q; } });
  return best;
}

function findShootTrials(rows, fpsSample, fpsReal) {
  const D = SHOOT.detect;
  const speeds = { left: footSpeed(rows, 'left', fpsReal), right: footSpeed(rows, 'right', fpsReal) };
  const both = rows.map((_, i) => {
    const a = speeds.left[i], b = speeds.right[i];
    if (isFinite(a) && isFinite(b)) return Math.max(a, b);
    return isFinite(a) ? a : b;
  });
  const win = Math.max(3, Math.round(fpsSample * D.winFactor));
  const cands = strictPeaks(both, win, D.footSpeedProm, D.footSpeedMin);
  const impacts = [];
  for (const i of cands) {
    if (impacts.length && i - impacts[impacts.length - 1] < fpsSample * D.impactMergeSec) {
      if (both[i] > both[impacts[impacts.length - 1]]) impacts[impacts.length - 1] = i;
    } else impacts.push(i);
  }
  const trials = [];
  for (const imp of impacts) {
    const kick = (speeds.left[imp] || 0) >= (speeds.right[imp] || 0) ? 'left' : 'right';
    const support = kick === 'left' ? 'right' : 'left';
    const th = col(rows, kick + '_thigh_lift_deg');
    const lo = Math.max(0, imp - Math.round(fpsSample * D.backswingWindowSec));
    const hi = Math.max(lo + 1, imp - Math.round(fpsSample * D.backswingEndSec));
    const seg = th.slice(lo, hi);
    if (finiteVals(seg).length < 3) continue;
    let back = lo, backV = Infinity;
    seg.forEach((v, q) => { if (isFinite(v) && v < backV) { backV = v; back = lo + q; } });
    const contact = supportContact(rows, support, back, fpsSample);
    const fhi = Math.min(rows.length, imp + Math.round(fpsSample * D.followWindowSec));
    const fseg = th.slice(imp, fhi);
    let follow = imp;
    if (finiteVals(fseg).length >= 3) {
      let fv = -Infinity;
      fseg.forEach((v, q) => { if (isFinite(v) && v > fv) { fv = v; follow = imp + q; } });
    }
    if (!(contact < back && back < imp && imp <= follow)) continue;
    trials.push({
      kick, support, contact, backswing: back, impact: imp, follow,
      footSpeedPeak: Math.round(both[imp] * 100) / 100,
    });
  }
  return trials;
}

function shootTrialMetrics(rows, t, fps) {
  const D = SHOOT.detect;
  const { kick, support, contact: c, backswing: b, impact: imp, follow: fol } = t;
  const m = (i, key) => medAt(rows, i, key);
  const supKneeC = m(c, support + '_knee_angle_deg');
  const knees = [];
  for (let i = c; i <= imp; i++) { const v = fnum(rows[i], support + '_knee_angle_deg'); if (v !== null) knees.push(v); }
  const sink = (supKneeC !== null && knees.length) ? Math.round((supKneeC - Math.min(...knees)) * 10) / 10 : null;
  const kickKneesBack = [];
  for (let i = Math.max(0, b - Math.round(fps * D.kneeBackWindowSec)); i <= b; i++) {
    const v = fnum(rows[i], kick + '_knee_angle_deg');
    if (v !== null) kickKneesBack.push(v);
  }
  const ss = m(imp, 'shoulder_separation_norm'), hs = m(imp, 'hip_separation_norm');
  return {
    supportKneeContact: supKneeC,
    supportSink: sink,
    supportFootXRel: m(c, support + '_foot_x_rel_hip_norm'),
    backswingHip: m(b, kick + '_hip_angle_deg'),
    backswingThigh: m(b, kick + '_thigh_lift_deg'),
    backswingKneeMin: kickKneesBack.length ? Math.round(Math.min(...kickKneesBack) * 10) / 10 : null,
    footSpeedPeak: t.footSpeedPeak,
    impactKnee: m(imp, kick + '_knee_angle_deg'),
    impactAnkle: m(imp, kick + '_ankle_angle_deg'),
    impactHip: m(imp, kick + '_hip_angle_deg'),
    trunkImpact: m(imp, 'trunk_lean_deg'),
    followThigh: m(fol, kick + '_thigh_lift_deg'),
    shoulderHipSep: (ss !== null && hs !== null) ? Math.round((ss - hs) * 1000) / 1000 : null,
  };
}

function judge(v, range, okText, lowText, highText) {
  if (v === null || v === undefined) return null;
  const [lo, hi] = range;
  const fill = (txt) => txt.replace('{v}', Math.round(v));
  if (v < lo - TOL) return fill(lowText);
  if (v > hi + TOL) return fill(highText);
  return fill(okText);
}

function shootEventLines(kind, t, tm) {
  const R = SHOOT.ranges;
  const kj = SIDE_J[t.kick], sj = SIDE_J[t.support];
  const lines = [];
  if (kind === 'contact') {
    lines.push(judge(tm.supportKneeContact, R.supportKneeContact,
      `${sj}軸足膝{v}°、目安内。この土台で振る`,
      `${sj}軸足膝{v}°、伸びすぎ。軽く曲げて沈み込みを使える形に`,
      `${sj}軸足膝{v}°、曲がりすぎ。軸足でしっかり立つ`));
    if (tm.supportFootXRel !== null) {
      lines.push(`軸足位置（股関節比）${fmtSigned(tm.supportFootXRel)}。ボールの横に置けているか映像で確認`);
    }
  } else if (kind === 'backswing') {
    lines.push(judge(tm.backswingHip, R.backswingHip,
      `${kj}股関節{v}°、引きが作れている`,
      `${kj}股関節{v}°、引きすぎ。軸足の安定を優先する`,
      `${kj}股関節{v}°、引きが小さい。脚を後ろに引いて振り幅を作る`));
    lines.push(judge(tm.backswingKneeMin, R.backswingKneeMin,
      `${kj}膝の畳み{v}°、目安内`,
      `${kj}膝{v}°、畳みすぎ。膝下の振り出しを速くする準備を`,
      `${kj}膝{v}°、畳みが浅い。膝を畳んでムチのように振る`));
  } else if (kind === 'impact') {
    lines.push(`足部速度ピーク ${tm.footSpeedPeak.toFixed(1)} 脚長/秒（インパクト推定）`);
    lines.push(judge(tm.impactKnee, R.impactKnee,
      `${kj}膝{v}°、伸び切る手前で当たっている`,
      `${kj}膝{v}°、曲がったまま当たっている。膝の伸展をインパクトに合わせる`,
      `${kj}膝{v}°、伸び切り。インパクト直前で伸展を完了させる`));
    lines.push(judge(tm.impactAnkle, R.impactAnkle,
      `${kj}足首{v}°、固定できている`,
      `${kj}足首{v}°、足首が負けている。足首を固めて当てる`,
      `${kj}足首{v}°、つま先が下がりすぎ`));
    lines.push(judge(tm.trunkImpact, R.trunk,
      '体幹{v}°、前傾は適正',
      '体幹{v}°、後傾。体をボールに被せる',
      '体幹{v}°、前傾が強い。胸を開いて振る'));
    lines.push(judge(tm.supportSink, R.supportSink,
      '軸足の沈み込み{v}°、安定している',
      '軸足の沈み込み{v}°',
      '軸足の沈み込み{v}°、潰れている。軸足で踏ん張る'));
  } else if (kind === 'follow') {
    lines.push(judge(tm.followThigh, R.followThigh,
      `${kj}腿上げ{v}°、振り抜けている`,
      `${kj}腿上げ{v}°、振り抜き不足。ゴール方向へ脚を運ぶ`,
      `${kj}腿上げ{v}°、振り抜きが大きい。着地バランスを確認`));
  }
  const out = lines.filter(Boolean);
  return out.length ? out.slice(0, 4) : ['判定材料が不足しています'];
}

export function analyzeShoot(rows, fpsSample, fpsReal, motionSegs = null) {
  const R = SHOOT.ranges;
  let trials = findShootTrials(rows, fpsSample, fpsReal);
  // 分析範囲（動いている部分）の外の試行は対象にしない
  if (motionSegs && motionSegs.length) {
    const slack = Math.round(fpsSample * 0.5);
    trials = trials.filter((t) => motionSegs.some(([a, b]) => t.impact >= a - slack && t.impact <= b + slack));
  }
  if (!trials.length) {
    throw new Error('シュート動作（足部速度のピーク）を検出できませんでした。助走からフォロースルーまでが収まる映像で試してください。');
  }
  for (const t of trials) t.metrics = shootTrialMetrics(rows, t, fpsSample);
  const shown = trials.slice(0, SHOOT.detect.maxTrialsShown);
  const segments = (motionSegs && motionSegs.length) ? motionSegs : (() => {
    const segs = [];
    for (const t of shown) {
      const a = Math.max(0, t.contact - Math.round(fpsSample * 0.5));
      const b = Math.min(rows.length, t.follow + Math.round(fpsSample * 0.5));
      if (segs.length && a <= segs[segs.length - 1][1]) {
        segs[segs.length - 1][1] = Math.max(segs[segs.length - 1][1], b);
      } else segs.push([a, b]);
    }
    return segs;
  })();
  const events = [];
  for (const t of shown) {
    const tm = t.metrics;
    const sj = SIDE_S[t.support], kj = SIDE_S[t.kick];
    const spec = [
      ['contact', t.contact, `軸足接地（${SIDE_J[t.support]}軸）`,
        [[sj + '_hip', sj + '_knee'], [sj + '_knee', sj + '_ank']], sj + '_ank', ['軸足膝']],
      ['backswing', t.backswing, `バックスイング最大（${SIDE_J[t.kick]}蹴り）`,
        [[kj + '_hip', kj + '_knee'], [kj + '_knee', kj + '_ank']], kj + '_hip', ['股関節']],
      ['impact', t.impact, `インパクト（推定・${SIDE_J[t.kick]}蹴り）`,
        [[kj + '_hip', kj + '_knee'], [kj + '_knee', kj + '_ank']], kj + '_ank', ['蹴り膝', '足首', '体幹']],
      ['follow', t.follow, `フォロースルー（${SIDE_J[t.kick]}蹴り）`,
        [[kj + '_hip', kj + '_knee']], kj + '_knee', []],
    ];
    for (const [kind, idx, label, hl, focus, red] of spec) {
      events.push({
        index: idx, label, lines: shootEventLines(kind, t, tm),
        red: red.map((r) => (r === '体幹' ? r : [r, (r === '軸足膝' ? t.support : t.kick) === 'left' ? 'L' : 'R'])),
        highlight: hl, focus, timeS: rows[idx].time_s,
      });
    }
  }
  events.sort((a, b) => a.index - b.index);

  const med = (vals) => { const m2 = median(vals); return m2 === null ? null : Math.round(m2 * 10) / 10; };
  const std = (vals) => {
    const v = finiteVals(vals);
    if (v.length < 2) return null;
    const mu = mean(v);
    return Math.round(Math.sqrt(v.reduce((s, x) => s + (x - mu) ** 2, 0) / v.length) * 10) / 10;
  };
  const summaryRows = [];
  for (const side of ['right', 'left']) {
    const ts = trials.filter((t) => t.kick === side);
    if (!ts.length) continue;
    const sj = SIDE_J[side];
    const g = (k) => ts.map((t) => t.metrics[k]);
    const rowsForSide = [
      [`${sj}足シュート 試行数`, ts.length, '回', null],
      [`${sj}足 軸足膝（接地時）`, med(g('supportKneeContact')), '°', R.supportKneeContact],
      [`${sj}足 軸足の沈み込み量`, med(g('supportSink')), '°', R.supportSink],
      [`${sj}足 バックスイング股関節`, med(g('backswingHip')), '°', R.backswingHip],
      [`${sj}足 バックスイング膝の畳み`, med(g('backswingKneeMin')), '°', R.backswingKneeMin],
      [`${sj}足 足部速度ピーク`, med(g('footSpeedPeak')), ' 脚長/秒', null],
      [`${sj}足 インパクト時膝角度`, med(g('impactKnee')), '°', R.impactKnee],
      [`${sj}足 インパクト時足首角度`, med(g('impactAnkle')), '°', R.impactAnkle],
      [`${sj}足 体幹前傾（インパクト時）`, med(g('trunkImpact')), '°', R.trunk],
      [`${sj}足 フォロースルー腿上げ`, med(g('followThigh')), '°', R.followThigh],
      [`${sj}足 インパクト時膝角度のばらつき`, std(g('impactKnee')), '°', null],
    ];
    for (const [label, value, unit, range] of rowsForSide) {
      summaryRows.push({ label, value, unit, range, provisional: !!range });
    }
  }
  const inSegArr = new Array(rows.length).fill(false);
  for (const [a, b] of segments) for (let i = Math.max(0, a); i < Math.min(rows.length, b); i++) inSegArr[i] = true;
  const detection = detectionOf(rows, inSegArr);
  const lowDetection = (detection.segFrames > 0
    ? detection.detectedInSeg / detection.segFrames
    : detection.rate) < 0.3;

  // 課題3層提示（暫定）: 試行中央値が暫定目安から外れた課題を上位2件
  const byId = (id) => SHOOT.issues.find((x) => x.id === id);
  const medOf = (k) => med(trials.map((t) => t.metrics[k]));
  const found = [];
  const supKnee = medOf('supportKneeContact'), sink = medOf('supportSink');
  if ((supKnee !== null && (supKnee < R.supportKneeContact[0] - TOL || supKnee > R.supportKneeContact[1] + TOL))
    || (sink !== null && sink > R.supportSink[1] + TOL)) {
    found.push({ ...byId('shoot_support_position'), dev: 10, valueText: `軸足膝 ${fmt0(supKnee)} / 沈み込み ${fmt0(sink)}（暫定目安 130–160° / 0–15°）` });
  }
  const backHip = medOf('backswingHip');
  if (backHip !== null && backHip > R.backswingHip[1] + TOL) {
    found.push({ ...byId('shoot_backswing_small'), dev: backHip - (R.backswingHip[1] + TOL), valueText: `バックスイング股関節 ${fmt0(backHip)}（暫定目安 140–175°）` });
  }
  const impKnee = medOf('impactKnee');
  if (impKnee !== null && impKnee < R.impactKnee[0] - TOL) {
    found.push({ ...byId('shoot_impact_knee_bent'), dev: (R.impactKnee[0] - TOL) - impKnee, valueText: `インパクト時膝 ${fmt0(impKnee)}（暫定目安 150–175°）` });
  }
  found.sort((a, b) => b.dev - a.dev);
  const issues = lowDetection ? [] : found.slice(0, 2);
  const top = issues.length ? issues[0] : (lowDetection ? null : { ...SHOOT.maintain, valueText: '主要な数値は暫定目安内' });
  const guidance = { issues: top && !issues.length ? [top] : issues, top, provisional: true, hold: lowDetection };

  const notes = lowDetection
    ? [{ chip: '判定保留', text: '検出が少なく判定できません。人物が大きく写る距離で撮り直してください' }]
    : [
      { chip: 'いい点', text: '場面ごとのチェックで軸足と振り抜きの形を確認' },
      { chip: '悪い点', text: '暫定レンジ外の項目を場面ごとに確認' },
    ];
  const cue = lowDetection ? '判定保留：検出が少なく判定できません' : '意識ポイント：' + top.point;

  // イベント別の目安: その場面で判定する指標だけに目安を付ける
  function metricFn(i, label = '') {
    let t = shown[0], best = Infinity;
    for (const x of shown) {
      const d = Math.min(...['contact', 'backswing', 'impact', 'follow'].map((k) => Math.abs(x[k] - i)));
      if (d < best) { best = d; t = x; }
    }
    const kind = label.startsWith('軸足接地') ? 'contact'
      : label.startsWith('バックスイング') ? 'backswing'
        : label.startsWith('インパクト') ? 'impact'
          : label.startsWith('フォロー') ? 'follow' : '';
    const put = (side, v) => (side === 'left' ? [v, null] : [null, v]);
    const rng = (k) => {
      if (k === 'supportKnee') return kind === 'contact' ? R.supportKneeContact : null;
      if (k === 'kickKnee') return kind === 'impact' ? R.impactKnee : null;
      if (k === 'hip') return kind === 'backswing' ? R.backswingHip : null;
      if (k === 'ankle') return kind === 'impact' ? R.impactAnkle : null;
      if (k === 'trunk') return kind === 'impact' ? R.trunk : null;
      return null;
    };
    const row = (name, key, side, lk) => {
      const r = rng(key);
      const vals = side ? put(side, medAt(rows, i, lk)) : [medAt(rows, i, lk), null];
      return [name, ...vals, r ? r[0] : null, r ? r[1] : null];
    };
    return [
      row('軸足膝', 'supportKnee', t.support, t.support + '_knee_angle_deg'),
      row('蹴り膝', 'kickKnee', t.kick, t.kick + '_knee_angle_deg'),
      row('股関節', 'hip', t.kick, t.kick + '_hip_angle_deg'),
      row('足首', 'ankle', t.kick, t.kick + '_ankle_angle_deg'),
      row('体幹', 'trunk', null, 'trunk_lean_deg'),
    ];
  }
  return { segments, segmentTimes: segmentTimes(rows, segments), events, trials, summaryRows, notes, guidance, detection, cue, metricFn, provisional: true };
}
