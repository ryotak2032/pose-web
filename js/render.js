/* =====================================================================
 * render.js — 結果描画（集計表・イベントカード・骨格再生・CSV）
 * ===================================================================== */
import { COLORS, APP } from './config.js';
import { fullLandmarks, firstDetectedIndex, interp, LM_NAMES, median, movingAvg } from './metrics.js';

const TOL = APP.judgeToleranceDeg;

export const BONES = [
  ['l_sh', 'r_sh', 'torso'], ['l_hip', 'r_hip', 'torso'],
  ['l_sh', 'l_hip', 'torso'], ['r_sh', 'r_hip', 'torso'],
  ['l_sh', 'l_el', 'left'], ['l_el', 'l_wr', 'left'],
  ['r_sh', 'r_el', 'right'], ['r_el', 'r_wr', 'right'],
  ['l_hip', 'l_knee', 'left'], ['l_knee', 'l_ank', 'left'],
  ['l_ank', 'l_heel', 'left'], ['l_ank', 'l_foot', 'left'],
  ['r_hip', 'r_knee', 'right'], ['r_knee', 'r_ank', 'right'],
  ['r_ank', 'r_heel', 'right'], ['r_ank', 'r_foot', 'right'],
];

function line(ctx, a, b, color, w) {
  ctx.strokeStyle = color; ctx.lineWidth = w; ctx.lineCap = 'round';
  ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
}

/* pts: {name:[x,y]} ピクセル座標。highlight: [[a,b]...], focus: name */
export function drawSkeleton(ctx, pts, opts = {}) {
  const scale = opts.scale || 1;
  const hl = opts.highlight || [];
  const hlKey = new Set(hl.map(([a, b]) => a + '|' + b));
  for (const [a, b] of BONES) {
    if (pts[a] && pts[b]) line(ctx, pts[a], pts[b], COLORS.outline, 7 * scale);
  }
  for (const [a, b, side] of BONES) {
    if (pts[a] && pts[b]) line(ctx, pts[a], pts[b], COLORS[side], 4 * scale);
  }
  for (const [a, b] of hl) {
    if (pts[a] && pts[b]) line(ctx, pts[a], pts[b], COLORS.highlight, 6 * scale);
  }
  for (const name of LM_NAMES) {
    if (name === 'nose' || !pts[name]) continue;
    ctx.fillStyle = COLORS.outline;
    ctx.beginPath(); ctx.arc(pts[name][0], pts[name][1], 5 * scale, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = COLORS.joint;
    ctx.beginPath(); ctx.arc(pts[name][0], pts[name][1], 3.4 * scale, 0, Math.PI * 2); ctx.fill();
  }
  if (opts.focus && pts[opts.focus]) {
    ctx.strokeStyle = COLORS.highlight; ctx.lineWidth = 3 * scale;
    ctx.beginPath(); ctx.arc(pts[opts.focus][0], pts[opts.focus][1], 14 * scale, 0, Math.PI * 2); ctx.stroke();
  }
  // 頭: 肩中点から体幹方向に円を置く
  if (pts.l_sh && pts.r_sh && pts.l_hip && pts.r_hip) {
    const shMid = [(pts.l_sh[0] + pts.r_sh[0]) / 2, (pts.l_sh[1] + pts.r_sh[1]) / 2];
    const hipMid = [(pts.l_hip[0] + pts.r_hip[0]) / 2, (pts.l_hip[1] + pts.r_hip[1]) / 2];
    const tv = [shMid[0] - hipMid[0], shMid[1] - hipMid[1]];
    const tl = Math.hypot(tv[0], tv[1]) || 1;
    const center = [shMid[0] + tv[0] / tl * tl * 0.30, shMid[1] + tv[1] / tl * tl * 0.30];
    const r = Math.max(10 * scale, Math.min(22 * scale, tl * 0.16));
    ctx.fillStyle = COLORS.outline;
    ctx.beginPath(); ctx.arc(center[0], center[1], r, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = COLORS.torso;
    ctx.beginPath(); ctx.arc(center[0], center[1], r - 2 * scale, 0, Math.PI * 2); ctx.fill();
  }
}

/* ---------- 集計表 ---------- */
function isOut(v, range) {
  if (v === null || v === undefined || !range) return false;
  return v < range[0] - TOL || v > range[1] + TOL;
}
function rangeText(range, unit) {
  if (!range) return '—';
  return `${range[0]}–${range[1]}${unit || ''}`;
}
function fmtVal(v, unit, signed) {
  if (v === null || v === undefined) return '—';
  const s = signed ? (v >= 0 ? '+' : '') + v.toFixed(2) : (Number.isInteger(v) ? String(v) : v.toFixed(1));
  return s + (unit || '');
}

export function renderSummary(el, result, modeId) {
  let html = '';
  // 数値は「次に試すことの根拠」。検出率とあわせて最初に示す。
  html += '<p class="pos-line">数値は次に試すことの根拠です。前回との変化で効き目を確かめてください。</p>';
  if (result.segmentTimes && result.segmentTimes.length) {
    const ranges = result.segmentTimes.map(([a, b]) => `${a.toFixed(1)}〜${b.toFixed(1)}秒`).join('、');
    html += `<p class="detect-line">分析範囲：${ranges}（動いている部分）</p>`;
  }
  if (result.detection) {
    const d = result.detection;
    if (d.segFrames > 0) {
      html += `<p class="detect-line">人物検出（分析範囲内）${d.detectedInSeg}/${d.segFrames}フレーム（${Math.round(d.detectedInSeg / d.segFrames * 100)}%）／全体 ${d.detected}/${d.total}フレーム</p>`;
    } else {
      html += `<p class="detect-line">人物検出 ${d.detected}/${d.total}フレーム（${Math.round(d.rate * 100)}%）</p>`;
    }
  }
  const cell = (v, range, unit, signed, hold) => hold
    ? '<td class="hold">判定保留</td>'
    : `<td class="${isOut(v, range) ? 'out' : ''}">${fmtVal(v, unit, signed)}</td>`;
  if (modeId === 'sprint') {
    html += '<table class="stats"><thead><tr><th>項目</th>'
      + '<th><span class="dot l"></span>L</th><th><span class="dot r"></span>R</th><th>目安</th></tr></thead><tbody>';
    for (const r of result.summaryRows) {
      html += `<tr><td>${r.label}</td>`
        + cell(r.L, r.range, r.unit, r.signed, r.holdL)
        + (r.single ? '<td>—</td>' : cell(r.R, r.range, r.unit, r.signed, r.holdR))
        + `<td>${rangeText(r.range, r.unit)}</td></tr>`;
    }
    for (const r of result.extraRows) {
      html += `<tr><td>${r.label}</td>`
        + (r.hold ? '<td colspan="2" class="hold">判定保留</td>'
          : `<td colspan="2" class="${isOut(r.value, r.range) ? 'out' : ''}">${fmtVal(r.value, r.unit)}</td>`)
        + `<td>${rangeText(r.range, r.unit)}</td></tr>`;
    }
    html += '</tbody></table>';
    if (result.hold && (result.hold.holdL || result.hold.holdR)) {
      html += '<p class="detect-line">判定保留（検出が少なく判定できません）の項目は、人物が大きく写る距離で撮り直すと判定できます。</p>';
    }
  } else {
    html += '<table class="stats"><thead><tr><th>項目</th><th>値（中央値）</th><th>目安</th></tr></thead><tbody>';
    for (const r of result.summaryRows) {
      html += `<tr><td>${r.label}</td>`
        + `<td class="${isOut(r.value, r.range) ? 'out' : ''}">${fmtVal(r.value, r.unit)}</td>`
        + `<td>${r.range ? rangeText(r.range, r.unit) + '（暫定）' : '—'}</td></tr>`;
    }
    html += '</tbody></table>';
  }
  el.innerHTML = html;
}

export function renderNotes(el, notes, guidance) {
  let html = notes.map((n) => `<div><span class="chip">${n.chip}</span>${n.text}</div>`).join('');
  // 試すドリルと、次回チェックする数値（課題→ドリル→意識ポイント→次回チェック）
  if (guidance && guidance.issues && guidance.issues.length) {
    html += '<div class="guidance"><span class="chip">試すドリルと、次回チェックする数値</span>';
    for (const g of guidance.issues) {
      html += '<div class="issue">'
        + `<div class="issue-head">課題：${g.label}${g.valueText ? `（${g.valueText}）` : ''}</div>`
        + `<div>おすすめドリル：${g.drill}</div>`
        + `<div>意識ポイント：${g.point}</div>`
        + `<div>次回チェックする数値：${g.checkText}</div>`
        + `<div class="issue-guide">動きの目安：${g.guide}</div>`
        + '</div>';
    }
    if (guidance.provisional) html += '<div class="issue-guide">シュートの課題と目安は暫定です。</div>';
    html += '</div>';
  }
  el.innerHTML = html;
}

/* ---------- イベントカード ---------- */
function redSet(red) {
  const s = new Set();
  for (const r of red || []) {
    if (Array.isArray(r)) s.add(r[0] + '|' + r[1]);
    else s.add(r);
  }
  return s;
}

export async function renderEvents(el, events, metricFn, getKeyframe) {
  el.innerHTML = '';
  for (const ev of events) {
    const card = document.createElement('div');
    card.className = 'ev';
    const canvas = document.createElement('canvas');
    canvas.width = 640; canvas.height = 480;
    card.appendChild(canvas);
    const body = document.createElement('div');
    body.className = 'body';
    const rows = metricFn(ev.index, ev.label);
    const reds = redSet(ev.red);
    let table = '<table><thead><tr><th>項目</th><th>L</th><th>R</th><th>目安</th></tr></thead><tbody>';
    for (const [label, L, R, lo, hi] of rows) {
      const range = (lo === null || lo === undefined) ? null : [lo, hi];
      const redL = reds.has(label + '|L') && isOut(L, range);
      const redR = reds.has(label + '|R') && isOut(R, range);
      const redSingle = reds.has(label) && isOut(L, range);
      table += `<tr><td>${label}</td>`
        + `<td class="${redL || redSingle ? 'out' : ''}">${fmtVal(L, '°')}</td>`
        + `<td class="${redR ? 'out' : ''}">${fmtVal(R, '°')}</td>`
        + `<td>${range ? lo + '–' + hi + '°' : '—'}</td></tr>`;
    }
    table += '</tbody></table>';
    body.innerHTML = `<h3>${ev.label} <span style="color:var(--muted);font-size:12px">${ev.timeS.toFixed(1)}秒</span></h3>`
      + '<ul>' + ev.lines.map((l) => `<li>${l}</li>`).join('') + '</ul>' + table;
    card.appendChild(body);
    el.appendChild(card);
    // キーフレーム描画（人物周辺クロップ + 骨格）
    try {
      const kf = await getKeyframe(ev.index);
      if (kf) drawKeyframe(canvas, kf.img, kf.lmFull, ev);
    } catch (e) { /* 画像が取れなくてもカードは残す */ }
  }
}

function drawKeyframe(canvas, img, lmFull, ev) {
  const ctx = canvas.getContext('2d');
  const W = img.width, H = img.height;
  const pts = {};
  let minX = 1, minY = 1, maxX = 0, maxY = 0;
  for (const k of LM_NAMES) {
    if (!lmFull || !lmFull[k]) continue;
    pts[k] = lmFull[k];
    minX = Math.min(minX, lmFull[k][0]); maxX = Math.max(maxX, lmFull[k][0]);
    minY = Math.min(minY, lmFull[k][1]); maxY = Math.max(maxY, lmFull[k][1]);
  }
  if (!Object.keys(pts).length) { ctx.drawImage(img, 0, 0, canvas.width, canvas.height); return; }
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  const bw = Math.max(maxX - minX, (maxY - minY) * (W / H)) * 1.7;
  const bh = bw * (H / W) * (canvas.height / canvas.width) * (W / H);
  const x0 = Math.max(0, Math.min(1 - bw, cx - bw / 2)) * W;
  const y0 = Math.max(0, Math.min(1 - bh, cy - bh / 2)) * H;
  const sw = bw * W, sh = bh * H;
  ctx.fillStyle = '#111';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, x0, y0, sw, sh, 0, 0, canvas.width, canvas.height);
  const mapped = {};
  for (const k of Object.keys(pts)) {
    mapped[k] = [(pts[k][0] * W - x0) / sw * canvas.width, (pts[k][1] * H - y0) / sh * canvas.height];
  }
  drawSkeleton(ctx, mapped, { highlight: ev.highlight, focus: ev.focus, scale: canvas.width / 640 });
}

/* ---------- 骨格だけの再生 ---------- */
export class SkeletonPlayer {
  constructor(canvas, frames, direction, videoW, videoH) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.W = canvas.width; this.H = canvas.height;
    this.playing = false;
    this.speed = 0.5;
    // 初期表示は最初に検出できたフレームから（先頭が未検出でも空にならない）
    this.firstDetected = firstDetectedIndex(frames);
    this.pos = this.firstDetected;
    this.build(frames, direction, videoW, videoH);
  }
  build(frames, direction, videoW, videoH) {
    const raw = frames.map((fr) => fullLandmarks(fr, videoW, videoH));
    // 欠測の補間（短い欠測は線形、長い欠測は直前を保持）
    const names = LM_NAMES;
    const filled = raw.map((p) => (p ? { ...p } : null));
    for (const name of names) {
      let last = null, gapStart = -1;
      for (let i = 0; i < filled.length; i++) {
        const has = filled[i] && filled[i][name];
        if (has) {
          if (gapStart >= 0 && last !== null) {
            const gap = i - gapStart;
            for (let j = gapStart; j < i; j++) {
              if (!filled[j]) filled[j] = {};
              filled[j][name] = gap <= 15
                ? [last[0] + (filled[i][name][0] - last[0]) * (j - gapStart + 1) / (gap + 1),
                   last[1] + (filled[i][name][1] - last[1]) * (j - gapStart + 1) / (gap + 1)]
                : last;
            }
          }
          last = filled[i][name];
          gapStart = -1;
        } else if (gapStart < 0) gapStart = i;
      }
      if (gapStart >= 0 && last !== null) {
        for (let j = gapStart; j < filled.length; j++) {
          if (!filled[j]) filled[j] = {};
          filled[j][name] = last;
        }
      }
    }
    // 身長（鼻→足首下端）でスケールを正規化
    const heights = filled.map((p) => {
      if (!p || !p.nose || !p.l_ank || !p.r_ank) return NaN;
      return (Math.max(p.l_ank[1], p.r_ank[1]) - p.nose[1]) * videoH;
    });
    const hMed = median(heights) || videoH * 0.5;
    const targetH = this.H * 0.55;
    const scaleArr = movingAvg(heights.map((h) => {
      const hh = (isFinite(h) && h > 0.5 * hMed && h < 1.6 * hMed) ? h : hMed;
      return targetH / hh;
    }), 31);
    const hipX = filled.map((p) => (p && p.l_hip && p.r_hip ? (p.l_hip[0] + p.r_hip[0]) / 2 * videoW : NaN));
    const hipY = filled.map((p) => (p && p.l_hip && p.r_hip ? (p.l_hip[1] + p.r_hip[1]) / 2 * videoH : NaN));
    // 欠測区間は補間する（画面中央で埋めると骨格が端に寄って切れるため）
    const cxArr = movingAvg(interp(hipX), 31);
    const hipYI = interp(hipY);
    const footOff = filled.map((p, i) => {
      if (!p || !isFinite(hipYI[i])) return NaN;
      const ys = ['l_foot', 'r_foot', 'l_ank', 'r_ank'].filter((k) => p[k]).map((k) => p[k][1] * videoH);
      return ys.length ? (Math.max(...ys) - hipYI[i]) * scaleArr[i] : NaN;
    }).filter(isFinite).sort((a, b) => a - b);
    const gOff = footOff.length ? footOff[Math.floor(footOff.length * 0.97)] : targetH * 0.55;
    this.groundY = this.H * 0.85;
    this.flip = direction < 0;
    this.framesPts = filled.map((p, i) => {
      if (!p) return null;
      const s = scaleArr[i];
      const out = {};
      for (const k of names) {
        if (!p[k]) continue;
        let x = (p[k][0] * videoW - cxArr[i]) * s;
        if (this.flip) x = -x;
        const y = (p[k][1] * videoH - hipYI[i]) * s + (this.groundY - gOff);
        out[k] = [this.W / 2 + x, y];
      }
      return out;
    });
    this.total = this.framesPts.length;
  }
  draw(i) {
    const ctx = this.ctx;
    ctx.fillStyle = COLORS.bg;
    ctx.fillRect(0, 0, this.W, this.H);
    ctx.strokeStyle = COLORS.ground; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(0, this.groundY); ctx.lineTo(this.W, this.groundY); ctx.stroke();
    const pts = this.framesPts[Math.max(0, Math.min(this.total - 1, Math.round(i)))];
    if (pts) drawSkeleton(ctx, pts, { scale: this.W / 960 });
  }
  play(onTick) {
    this.playing = true;
    this.lastTs = performance.now();
    const step = (ts) => {
      if (!this.playing) return;
      const dt = (ts - this.lastTs) / 1000;
      this.lastTs = ts;
      this.pos += dt * 30 * this.speed;
      if (this.pos >= this.total - 1) { this.pos = this.total - 1; this.playing = false; }
      this.draw(this.pos);
      if (onTick) onTick(this.pos / Math.max(1, this.total - 1), this.playing);
      if (this.playing) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
  pause() { this.playing = false; }
  seek(frac) {
    this.pos = frac * Math.max(0, this.total - 1);
    this.draw(this.pos);
  }
}

/* ---------- CSV ---------- */
export function rowsToCsv(rows) {
  const keys = new Set();
  for (const r of rows) for (const k of Object.keys(r)) keys.add(k);
  const head = [...keys].sort((a, b) => {
    const pri = (k) => (k === 'frame' ? 0 : k === 'time_s' ? 1 : 2);
    return pri(a) - pri(b) || a.localeCompare(b);
  });
  const esc = (v) => (v === undefined || v === null ? '' : String(v));
  return [head.join(','), ...rows.map((r) => head.map((k) => esc(r[k])).join(','))].join('\n');
}
