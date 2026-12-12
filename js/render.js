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

/* pts: {name:[x,y]} ピクセル座標。highlight: [[a,b]...], focus: name
 * thin: 動画オーバーレイ用の細い線（720pで芯3px前後＋暗い縁取り） */
export function drawSkeleton(ctx, pts, opts = {}) {
  const scale = opts.scale || 1;
  const thin = !!opts.thin;
  // widthMul: 場面カードの静止画は約2倍の太さ（ユーザー指摘 2026-12-12）。
  // 等速動画のオーバーレイ（thin）は従来の細さのまま。
  const wm = opts.widthMul || 1;
  const colors = { ...COLORS, ...(opts.colors || {}) };
  const hl = opts.highlight || [];
  const hlKey = new Set(hl.map(([a, b]) => a + '|' + b));
  for (const [a, b] of BONES) {
    if (pts[a] && pts[b]) line(ctx, pts[a], pts[b], colors.outline, (thin ? 4.6 : 7) * scale * wm);
  }
  for (const [a, b, side] of BONES) {
    if (pts[a] && pts[b]) line(ctx, pts[a], pts[b], colors[side], (thin ? 2.6 : 4) * scale * wm);
  }
  for (const [a, b] of hl) {
    if (pts[a] && pts[b]) line(ctx, pts[a], pts[b], colors.highlight, (thin ? 4.2 : 6) * scale * wm);
  }
  for (const name of LM_NAMES) {
    if (name === 'nose' || !pts[name]) continue;
    ctx.fillStyle = colors.outline;
    ctx.beginPath(); ctx.arc(pts[name][0], pts[name][1], (thin ? 3.6 : 5) * scale * wm, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = colors.joint;
    ctx.beginPath(); ctx.arc(pts[name][0], pts[name][1], (thin ? 2.4 : 3.4) * scale * wm, 0, Math.PI * 2); ctx.fill();
  }
  if (opts.focus && pts[opts.focus]) {
    ctx.strokeStyle = colors.highlight; ctx.lineWidth = 3 * scale * wm;
    ctx.beginPath(); ctx.arc(pts[opts.focus][0], pts[opts.focus][1], (thin ? 17 : 14) * scale, 0, Math.PI * 2); ctx.stroke();
  }
  // 頭: 肩中点から体幹方向に円を置く
  if (pts.l_sh && pts.r_sh && pts.l_hip && pts.r_hip) {
    const shMid = [(pts.l_sh[0] + pts.r_sh[0]) / 2, (pts.l_sh[1] + pts.r_sh[1]) / 2];
    const hipMid = [(pts.l_hip[0] + pts.r_hip[0]) / 2, (pts.l_hip[1] + pts.r_hip[1]) / 2];
    const tv = [shMid[0] - hipMid[0], shMid[1] - hipMid[1]];
    const tl = Math.hypot(tv[0], tv[1]) || 1;
    const center = [shMid[0] + tv[0] / tl * tl * 0.30, shMid[1] + tv[1] / tl * tl * 0.30];
    const r = Math.max(10 * scale, Math.min(22 * scale, tl * 0.16));
    ctx.fillStyle = colors.outline;
    ctx.beginPath(); ctx.arc(center[0], center[1], r, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = colors.torso;
    ctx.beginPath(); ctx.arc(center[0], center[1], Math.max(2 * scale, r - 2 * scale * wm), 0, Math.PI * 2); ctx.fill();
  }
}

/* ---------- 集計表 ---------- */
export function isOut(v, range) {
  if (v === null || v === undefined || !range) return false;
  return v < range[0] - TOL || v > range[1] + TOL;
}
export function rangeText(range, unit) {
  if (!range) return '—';
  return `${range[0]}–${range[1]}${unit || ''}`;
}
export function fmtVal(v, unit, signed) {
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
  const cell = (v, range, unit, signed, hold, fmt, pct) => {
    if (hold) return '<td class="hold">判定保留</td>';
    let text = fmtVal(v, unit, signed);
    if (fmt === 'ms' && v !== null && v !== undefined) {
      // 連動のずれ: 符号つき整数ms＋歩行サイクル比
      text = (v >= 0 ? '+' : '') + Math.round(v) + 'ms';
      if (pct !== null && pct !== undefined) {
        text += ` <span class="cell-sub">(${(pct >= 0 ? '+' : '') + Math.round(pct)}%)</span>`;
      }
    }
    const tone = (range && v !== null && v !== undefined)
      ? (isOut(v, range) ? 'out' : 'in') : '';
    return `<td class="${tone}">${text}</td>`;
  };
  if (modeId === 'sprint') {
    html += '<div class="table-scroll"><table class="stats"><thead><tr><th>項目</th>'
      + '<th><span class="dot l"></span>L</th><th><span class="dot r"></span>R</th><th>目安</th></tr></thead><tbody>';
    for (const r of result.summaryRows) {
      html += `<tr><td>${r.label}</td>`
        + cell(r.L, r.range, r.unit, r.signed, r.holdL, r.fmt, r.pctL)
        + (r.single ? '<td>—</td>' : cell(r.R, r.range, r.unit, r.signed, r.holdR, r.fmt, r.pctR))
        + `<td>${r.rangeText || rangeText(r.range, r.unit)}</td></tr>`;
    }
    for (const r of result.extraRows) {
      html += `<tr><td>${r.label}</td>`
        + (r.hold ? '<td colspan="2" class="hold">判定保留</td>'
          : `<td colspan="2" class="${r.range && r.value !== null && r.value !== undefined ? (isOut(r.value, r.range) ? 'out' : 'in') : ''}">${fmtVal(r.value, r.unit)}</td>`)
        + `<td>${rangeText(r.range, r.unit)}</td></tr>`;
    }
    html += '</tbody></table></div>';
    if (result.hold && (result.hold.holdL || result.hold.holdR)) {
      html += '<p class="detect-line">判定保留（検出が少なく判定できません）の項目は、人物が大きく写る距離で撮り直すと判定できます。</p>';
    }
  } else if (result.kick) {
    html += renderKickSummary(result);
  } else {
    html += '<div class="table-scroll"><table class="stats"><thead><tr><th>項目</th><th>値（中央値）</th><th>目安</th></tr></thead><tbody>';
    for (const r of result.summaryRows) {
      html += `<tr><td>${r.label}</td>`
        + `<td class="${isOut(r.value, r.range) ? 'out' : ''}">${fmtVal(r.value, r.unit)}</td>`
        + `<td>${r.range ? rangeText(r.range, r.unit) + '（暫定）' : '—'}</td></tr>`;
    }
    html += '</tbody></table></div>';
  }
  el.innerHTML = html;
}


/* ---------- キック集計（変化を主役に、目安は原則出さない） ---------- */
function diffText(diff, unit) {
  if (diff === null || diff === undefined) return '—';
  const sign = diff > 0 ? '+' : '';
  const v = Number.isInteger(diff) ? String(diff) : diff.toFixed(1);
  return `${sign}${v}${unit || ''}`;
}

export function chainChartSvg(chain) {
  if (!chain || !chain.series || !chain.series.length) return '';
  const W = 640, H = 190, padL = 8, padR = 8, padT = 30, padB = 26;
  const allMs = chain.series.flatMap((s) => s.pts.map((p) => p[0]));
  const minMs = Math.min(...allMs, -50), maxMs = Math.max(...allMs, 10);
  const x = (ms) => padL + (ms - minMs) / (maxMs - minMs) * (W - padL - padR);
  const y = (v) => padT + (1 - v) * (H - padT - padB);
  const colors = { thigh: '#1F2A44', shank: '#0B57D0', foot: '#E67E22' };
  let svg = `<svg class="chain-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="力の伝わりチャート">`;
  svg += `<line x1="${x(0)}" y1="${padT}" x2="${x(0)}" y2="${H - padB}" stroke="#C4C7C5" stroke-dasharray="4 4"/>`;
  svg += `<text x="${x(0)}" y="${H - 8}" text-anchor="middle" font-size="12" fill="#444746">インパクト</text>`;
  for (const s of chain.series) {
    const pts = s.pts.map(([ms, v]) => `${x(ms).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
    svg += `<polyline points="${pts}" fill="none" stroke="${colors[s.key]}" stroke-width="3" stroke-linejoin="round"/>`;
  }
  // ピーク位置の点とラベル
  for (const p of chain.peaks) {
    svg += `<circle cx="${x(p.ms)}" cy="${y(1)}" r="5" fill="${colors[p.key]}"/>`;
    svg += `<text x="${x(p.ms)}" y="${y(1) - 10}" text-anchor="middle" font-size="13" font-weight="600" fill="${colors[p.key]}">${p.label}</text>`;
  }
  svg += '</svg>';
  return svg;
}

function renderKickSummary(result) {
  const k = result.kick;
  let html = '';
  html += `<p class="detect-line">${k.sideLabel}のキック ${k.trials}回／撮影角度：${k.angleLabel}`
    + (k.ballKnown ? `／ボール位置：${k.ballSource === 'tap' ? 'タップ指定' : '自動検出'}` : '／ボール位置：不明')
    + '</p>';
  // 主役: 推定キック速度（真横のみ）＋主指標
  html += '<div class="kick-headline">';
  if (k.estBall) {
    html += `<div class="kick-speed"><div class="kick-speed-label">推定キック速度（暫定換算）</div>`
      + `<div class="kick-speed-value">約${k.estBall.center}<span class="kick-speed-unit">km/h</span></div>`
      + `<div class="kick-speed-sub">${k.estBall.low}〜${k.estBall.high}km/h ／ 足の速さ ${k.swingSpeedMs !== null ? k.swingSpeedMs.toFixed(1) : '—'}m/s${k.estBall.note ? ' ／ ' + k.estBall.note : ''}</div>`
      + '</div>';
  } else {
    html += `<div class="kick-speed"><div class="kick-speed-label">推定キック速度</div>`
      + '<div class="kick-speed-sub">この角度では判定できません（真横で撮ると出ます）</div></div>';
  }
  html += '<div class="kick-main">'
    + `<div><span class="kick-main-label">最後の一歩の速さ</span><span class="kick-main-value">${k.lastStepSpeed !== null ? k.lastStepSpeed.toFixed(1) + 'm/s' : '—'}</span></div>`
    + `<div><span class="kick-main-label">軸足のすね角度</span><span class="kick-main-value">${k.supportShin !== null ? Math.round(k.supportShin) + '°' : '—'}</span></div>`
    + `<div class="kick-main-sub">蹴り足の「重さ」の代理：足首 ${k.impactAnkle !== null ? Math.round(k.impactAnkle) + '°' : '—'}／骨盤の傾き ${k.pelvisTilt !== null ? Math.round(k.pelvisTilt) + '°' : '—'}</div>`
    + '</div></div>';
  if (!k.hasPrev) {
    html += '<p class="detect-line">前回の記録がありません。次回から変化が見られます。</p>';
  } else {
    html += `<p class="detect-line">前回比は同じ側（${k.sideLabel}）の前回記録との差です。</p>`;
  }
  html += '<div class="table-scroll"><table class="stats"><thead><tr><th>項目</th><th>値（中央値）</th><th>前回比</th><th>見方</th></tr></thead><tbody>';
  for (const r of result.summaryRows) {
    const val = r.holdText
      ? `<td class="hold">${r.holdText}</td>`
      : `<td>${fmtVal(r.value, r.unit)}${r.reference ? ' <span class="cell-sub">（参考）</span>' : ''}</td>`;
    html += `<tr><td>${r.label}</td>${val}`
      + `<td>${r.holdText ? '—' : diffText(r.diff, r.unit)}</td>`
      + `<td class="cell-note">${r.note}</td></tr>`;
  }
  html += '</tbody></table></div>';
  html += '<p class="privacy">軸足位置の測り方：前後は軸足の足首とボール中心の差（正=ボールより奥、負=手前）、'
    + '横は軸足の外側からボール中心までです。軸足距離は誤差が大きく、良し悪しは弾道の意図で変わるため、参考表示のみで判定しません。'
    + `実寸は身長${k.heightCm}cm${k.heightAssumed ? '（未入力のため170cm換算）' : ''}で換算しています。`
    + '推定キック速度は足の速さ×1.25〜1.40（中心1.3）の暫定換算です。</p>';
  // 力の伝わり: チャート＋一言判定（数値は詳細として下に）
  if (k.chain) {
    html += '<div class="chain-block"><h3 class="dl-title">力の伝わり</h3>'
      + `<p class="chain-judgment">${k.chain.judgment}</p>`
      + chainChartSvg(k.chain)
      + '<p class="privacy">股関節→膝→足の順にピークが来ると、力の伝わりが綺麗です。'
      + 'ピークの時刻（インパクト比）：'
      + k.chain.peaks.map((p) => `${p.label} ${p.ms}ms`).join('／')
      + '</p></div>';
  }
  return html;
}

export function renderNotes(el, notes, guidance) {
  let html = notes.map((n) => {
    const tone = n.chip === 'いい点' ? ' tone-good' : n.chip === '悪い点' ? ' tone-bad' : '';
    const icon = n.chip === 'いい点' ? '👍 ' : n.chip === '悪い点' ? '🙅‍♂️ ' : '';
    return `<div class="note-line${tone}"><span class="chip${tone}">${icon}${n.chip}</span>${n.text}</div>`;
  }).join('');
  // 試すドリルと、次回チェックする数値（課題→ドリル→意識ポイント→次回チェック）
  if (guidance && guidance.issues && guidance.issues.length) {
    html += '<div class="guidance"><span class="chip">課題の順位と、試すドリル</span>';
    guidance.issues.forEach((g, i) => {
      const rank = g.rank || i + 1;
      if (i < 2) {
        // 上位1〜2件は詳細（ドリル・意識ポイント・次回チェック）
        html += '<div class="issue">'
          + `<div class="issue-head"><span class="rank-badge">${rank}位</span>課題：${g.label}${g.valueText ? `（${g.valueText}）` : ''}</div>`
          + `<div>おすすめドリル：${g.drill}</div>`
          + `<div>意識ポイント「${g.point}」</div>`
          + (g.pointDesc ? `<div class="issue-guide">${g.pointDesc}</div>` : '')
          + `<div>次回チェックする数値：${g.checkText}</div>`
          + `<div class="issue-guide">動きの目安：${g.guide}</div>`
          + (g.dont ? `<div class="issue-guide">やらないこと：${g.dont}</div>` : '')
          + '</div>';
      } else {
        // 3位以降は順位と数値だけ簡潔に
        html += '<div class="issue issue-compact">'
          + `<div class="issue-head"><span class="rank-badge rank-badge-sub">${rank}位</span>${g.label}${g.valueText ? `（${g.valueText}）` : ''}</div>`
          + `<div class="issue-guide">次回チェックする数値：${g.checkText}</div>`
          + '</div>';
      }
    });
    if (guidance.dontList && guidance.dontList.length) {
      html += `<div class="issue-guide" style="margin-top:10px">やらないこと：${guidance.dontList.join('／')}</div>`;
    }
    if (guidance.provisional) {
      html += `<div class="issue-guide">${guidance.provisionalText || '課題と目安は暫定です。'}</div>`;
    }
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

/* イベントの指標表データ（カードとイベント動画パネルで共用）。
 * 目安のある値は 目安内=緑（tone 'good'）/ 目安外=赤（'bad'）で
 * ぱっと見で分かるようにする（2026-12-12 ユーザー指摘。
 * 従来の「赤は判定対象の1〜2指標だけ」は撤廃）。目安なしは通常色。 */
export function eventTableRows(ev, metricFn) {
  const rows = metricFn(ev.index, ev.label);
  if (rows.length && rows[0] && !Array.isArray(rows[0])) return rows; // キック形式
  const tone = (v, range) => (!range || v === null || v === undefined)
    ? '' : (isOut(v, range) ? 'bad' : 'good');
  return rows.map(([label, L, R, lo, hi]) => {
    const range = (lo === null || lo === undefined) ? null : [lo, hi];
    return {
      label,
      lText: fmtVal(L, '°'),
      rText: fmtVal(R, '°'),
      rangeText: range ? lo + '–' + hi + '°' : '—',
      toneL: tone(L, range),
      toneR: tone(R, range),
      redL: tone(L, range) === 'bad',
      redR: tone(R, range) === 'bad',
    };
  });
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
    let table = '<table><thead><tr><th>項目</th><th>L</th><th>R</th><th>目安</th></tr></thead><tbody>';
    for (const r of eventTableRows(ev, metricFn)) {
      const cls = (tone, red) => (tone === 'bad' || red) ? 'out' : tone === 'good' ? 'in' : '';
      table += `<tr><td>${r.label}</td>`
        + `<td class="${cls(r.toneL, r.redL)}">${r.lText}</td>`
        + `<td class="${cls(r.toneR, r.redR)}">${r.rText}</td>`
        + `<td>${r.rangeText}</td></tr>`;
    }
    table += '</tbody></table>';
    const tones = ev.lineTones || [];
    body.innerHTML = `<h3>${ev.label} <span style="color:var(--muted);font-size:12px">${ev.timeS.toFixed(1)}秒</span></h3>`
      + '<ul class="ev-lines">' + ev.lines.map((l, i) =>
        `<li class="tone-${tones[i] || 'neutral'}">${tones[i] === 'good' ? '👍 ' : tones[i] === 'bad' ? '🙅‍♂️ ' : ''}${l}</li>`).join('') + '</ul>' + table;
    card.appendChild(body);
    el.appendChild(card);
    // キーフレーム描画（人物周辺クロップ + 骨格）
    try {
      const kf = await getKeyframe(ev.index);
      if (kf) drawKeyframe(canvas, kf.img, kf.lmFull, ev, kf.ball);
    } catch (e) { /* 画像が取れなくてもカードは残す */ }
  }
}

function drawKeyframe(canvas, img, lmFull, ev, ball) {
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
  // 人物が画面高の約50%になる画角（2026-12-12 ユーザー指定。
  // 従来は約74%で拡大しすぎだった）。頭上に余白を取り、
  // キックではボールも画角に入るよう中心を寄せる。
  const ratio = canvas.width / canvas.height; // 表示アスペクト
  const personH = Math.max(0.05, maxY - minY);
  let bh = personH / 0.5;
  let bw = bh * (H / W) * ratio;
  if (bw < (maxX - minX) * 1.6) { bw = (maxX - minX) * 1.6; bh = bw * (W / H) / ratio; }
  bw = Math.min(1, bw); bh = Math.min(1, bh);
  let cx = (minX + maxX) / 2;
  // 中心は人物中心より少し上（頭上余白）。足元も切れない範囲で
  let cy = (minY + maxY) / 2 - bh * 0.04;
  if (ball && isFinite(ball.x) && isFinite(ball.y)) {
    // ボールも入るよう画角を広げる。広げすぎる場合（人物が小さく
    // ボールが画面下に離れている等）は人物優先で、中心は寄せない
    // （寄せると人物が画角から外れる。2026-12-12 実映像で確認）。
    const top = Math.min(minY, ball.y - 0.03);
    const bottom = Math.max(maxY, ball.y + 0.03);
    const bhNeed = (bottom - top) * 1.08;
    if (bhNeed <= bh * 1.8) {
      bh = Math.min(1, Math.max(bh, bhNeed));
      bw = Math.min(1, Math.max(bw, bh * (H / W) * ratio));
      cy = (top + bottom) / 2 - bh * 0.02;
    }
    const left = Math.min(minX, ball.x - 0.03);
    const right = Math.max(maxX, ball.x + 0.03);
    const bwNeed = (right - left) * 1.08;
    if (bwNeed <= bw * 1.8) {
      bw = Math.min(1, Math.max(bw, bwNeed));
      cx = (left + right) / 2;
    }
  }
  const x0 = Math.max(0, Math.min(1 - bw, cx - bw / 2)) * W;
  const y0 = Math.max(0, Math.min(1 - bh, cy - bh / 2)) * H;
  const sw = bw * W, sh = bh * H;
  ctx.fillStyle = '#111';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (img.isBlackFrame) {
    // iOS Safari+HEVC等で画像が取れない場合。骨格だけでも見せる
    ctx.fillStyle = '#F0F4F9';
    ctx.font = `500 ${Math.round(canvas.width / 40)}px sans-serif`;
    ctx.fillText('この場面の画像を取得できませんでした（骨格のみ表示）', 16, 28);
  } else {
    ctx.drawImage(img, x0, y0, sw, sh, 0, 0, canvas.width, canvas.height);
  }
  const mapped = {};
  for (const k of Object.keys(pts)) {
    mapped[k] = [(pts[k][0] * W - x0) / sw * canvas.width, (pts[k][1] * H - y0) / sh * canvas.height];
  }
  drawSkeleton(ctx, mapped, { highlight: ev.highlight, focus: ev.focus, scale: canvas.width / 640, widthMul: 2 });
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

/* ---------- 動画書き出し用の描画（等速動画・イベント動画で共用） ---------- */
export const FONT_STACK = '"Google Sans","Roboto",system-ui,-apple-system,"Hiragino Kaku Gothic ProN","Hiragino Sans","Noto Sans JP",sans-serif';
const INK = '#1F1F1F', MUTED = '#444746', HAIRLINE = '#C4C7C5', DIVIDER = '#E9EEF6';
const RED = '#B3261E', GREEN = '#146C2E', BLUE = '#0B57D0';
const BG = '#F8F9FA', PRIMARY_CONTAINER = '#D3E3FD';
const GOOD_BG = '#D3E8D2', BAD_BG = '#F9DEDC';

/* 元サイズを枠に収める（contain）矩形。余白は背景色で埋める前提。 */
export function fitRect(sw, sh, dw, dh) {
  const s = Math.min(dw / sw, dh / sh);
  const w = sw * s, h = sh * s;
  return { x: (dw - w) / 2, y: (dh - h) / 2, w, h };
}

/* テキストを最大幅で折り返す（日本語は文字単位で折る） */
export function wrapText(ctx, text, maxW) {
  const lines = [];
  let cur = '';
  for (const ch of String(text)) {
    if (cur && ctx.measureText(cur + ch).width > maxW) {
      lines.push(cur);
      cur = ch;
    } else {
      cur += ch;
    }
  }
  if (cur) lines.push(cur);
  return lines.length ? lines : [''];
}

/* 動画1フレーム分の骨格描画（細線＋ハイライト＋注目関節の円） */
export function drawSkeletonFrame(ctx, pts, opts = {}) {
  if (!pts) return;
  drawSkeleton(ctx, pts, {
    highlight: opts.highlight || [],
    focus: opts.focus || null,
    scale: opts.scale || 1,
    thin: opts.thin !== false,
    widthMul: opts.widthMul || 1,
    colors: opts.colors || null,
  });
}


/* 角丸矩形（roundRect 非対応ブラウザ向けフォールバック付き） */
function rr(ctx, x, y, w, h, r) {
  if (ctx.roundRect) { ctx.roundRect(x, y, w, h, r); return; }
  ctx.rect(x, y, w, h);
}

function panelChip(ctx, x, y, text, color) {
  ctx.font = `600 16px ${FONT_STACK}`;
  const iconW = (text === 'いい点' || text === '悪い点' || text === '改善点') ? 24 : 0;
  const w = ctx.measureText(text).width + 36 + iconW;
  const bg = text === 'いい点' ? GOOD_BG : text === '悪い点' ? BAD_BG : PRIMARY_CONTAINER;
  const fg = text === 'いい点' ? '#0D4D20' : text === '悪い点' ? '#7A1A14' : '#041E49';
  ctx.fillStyle = bg;
  ctx.beginPath();
  rr(ctx, x, y, w, 28, 14);
  ctx.fill();
  ctx.fillStyle = color;
  ctx.beginPath(); ctx.arc(x + 15, y + 14, 4.5, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = fg;
  ctx.textBaseline = 'middle';
  const icon = text === 'いい点' ? '👍 ' : (text === '悪い点' || text === '改善点') ? '🙅‍♂️ ' : '';
  ctx.fillText(icon + text, x + 26, y + 15);
  ctx.textBaseline = 'alphabetic';
  return w;
}

/* イベント動画の右パネル（白地・平坦。DESIGN.md の文字/色に準拠）。
 * p = { x, y, w, h, mode: 'freeze'|'play', title, sub,
 *       table: eventTableRows() の戻り値, groups: [{label, color, lines[]}],
 *       nextText, progress (0..1) } */
export function drawEventPanel(ctx, p) {
  const { x, y, w, h } = p;
  // サイトと同じGoogle/Materialデザイン: 背景 #F8F9FA、白カード角丸28
  ctx.fillStyle = BG;
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = HAIRLINE; ctx.lineWidth = 1;
  ctx.beginPath();
  rr(ctx, x + 14, y + 14, w - 28, h - 28, 28);
  ctx.fill(); ctx.stroke();
  const pad = 42;
  const innerW = w - pad * 2;
  let cy = y + 40;

  ctx.fillStyle = BLUE;
  ctx.font = `700 13px ${FONT_STACK}`;
  try { ctx.letterSpacing = '4px'; } catch { /* 非対応でも可 */ }
  ctx.fillText('SPRINT & KICK', x + pad, cy + 13);
  try { ctx.letterSpacing = '0px'; } catch { /* noop */ }
  cy += 30;
  ctx.fillStyle = INK;
  ctx.font = `600 34px ${FONT_STACK}`;
  ctx.fillText(p.title || '', x + pad, cy + 30);
  cy += 44;
  ctx.fillStyle = MUTED;
  ctx.font = `400 16px ${FONT_STACK}`;
  ctx.fillText(p.sub || '', x + pad, cy + 16);
  cy += 34;

  if (p.mode === 'play') {
    // （再生中パネル）
    cy += 26;
    ctx.fillStyle = INK;
    ctx.font = `600 22px ${FONT_STACK}`;
    ctx.fillText(p.nextText || '', x + pad, cy + 22);
    cy += 48;
    // 進捗バー
    ctx.fillStyle = DIVIDER;
    ctx.beginPath(); rr(ctx, x + pad, cy, innerW, 8, 4); ctx.fill();
    ctx.fillStyle = BLUE;
    ctx.beginPath(); rr(ctx, x + pad, cy, Math.max(0, Math.min(1, p.progress || 0)) * innerW, 8, 4); ctx.fill();
    cy += 44;
    ctx.fillStyle = MUTED;
    ctx.font = `400 16px ${FONT_STACK}`;
    ctx.fillText('場面ごとに止まって、数値とコメントを表示します', x + pad, cy + 16);
  } else {
    // 指標表（項目 / L / R / 目安）
    cy += 14;
    const colL = x + pad + 150, colR = x + pad + 238, colRange = x + pad + 326;
    ctx.font = `600 15px ${FONT_STACK}`;
    ctx.fillStyle = MUTED;
    ctx.fillText('項目', x + pad, cy + 15);
    ctx.fillText('L', colL, cy + 15);
    ctx.fillText('R', colR, cy + 15);
    ctx.fillText('目安', colRange, cy + 15);
    cy += 24;
    ctx.strokeStyle = HAIRLINE; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x + pad, cy); ctx.lineTo(x + w - pad, cy); ctx.stroke();
    for (const r of p.table || []) {
      cy += 32;
      ctx.font = `400 20px ${FONT_STACK}`;
      ctx.fillStyle = INK;
      ctx.fillText(r.label, x + pad, cy);
      const toneColor = (tone, red) => (tone === 'bad' || red) ? RED
        : tone === 'good' ? GREEN : INK;
      ctx.font = `${r.toneL || r.redL ? '700' : '400'} 20px ${FONT_STACK}`;
      ctx.fillStyle = toneColor(r.toneL, r.redL);
      ctx.fillText(r.lText, colL, cy);
      ctx.font = `${r.toneR || r.redR ? '700' : '400'} 20px ${FONT_STACK}`;
      ctx.fillStyle = toneColor(r.toneR, r.redR);
      ctx.fillText(r.rText, colR, cy);
      ctx.font = `400 18px ${FONT_STACK}`;
      ctx.fillStyle = MUTED;
      ctx.fillText(r.rangeText, colRange, cy);
      ctx.strokeStyle = DIVIDER;
      ctx.beginPath(); ctx.moveTo(x + pad, cy + 9); ctx.lineTo(x + w - pad, cy + 9); ctx.stroke();
    }
    cy += 22;
    // コメント（いい点 / 悪い点 / 改善点）。下部の凡例と重ならないよう、
    // 行数予算を 改善点→悪い点→いい点 の優先順で配分してから描く。
    const drawGroups = (p.groups || []).filter((g) => g.lines && g.lines.length)
      .map((g) => ({ ...g, lines: [...g.lines] }));
    let lineBudget = 6;
    const takeLines = (label, max) => {
      const g = drawGroups.find((x) => x.label === label);
      if (!g) return;
      const n = Math.min(max, lineBudget, g.lines.length);
      g.lines = g.lines.slice(0, n);
      lineBudget -= n;
    };
    takeLines('改善点', 2);
    takeLines('悪い点', 3);
    takeLines('いい点', 3);
    for (const g of drawGroups) {
      if (!g.lines.length) continue;
      if (cy > y + h - 160) break; // チップ＋最低1行が入らない場合は出さない
      panelChip(ctx, x + pad, cy, g.label, g.color);
      cy += 38;
      ctx.font = `400 20px ${FONT_STACK}`;
      ctx.fillStyle = g.label === 'いい点' ? GREEN : g.label === '悪い点' ? RED : INK;
      for (const lineText of g.lines) {
        for (const wl of wrapText(ctx, lineText, innerW)) {
          if (cy > y + h - 105) break;
          ctx.fillText(wl, x + pad, cy + 20);
          cy += 27;
        }
        if (cy > y + h - 105) break;
      }
      cy += 8;
    }
  }

  // 凡例（下部）
  const ly = y + h - 26;
  ctx.font = `400 15px ${FONT_STACK}`;
  ctx.fillStyle = GREEN;
  ctx.beginPath(); ctx.arc(x + pad + 5, ly - 5, 5, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = MUTED;
  ctx.fillText('左', x + pad + 16, ly);
  ctx.fillStyle = '#E67E22';
  ctx.beginPath(); ctx.arc(x + pad + 52, ly - 5, 5, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = MUTED;
  ctx.fillText('右', x + pad + 63, ly);
  ctx.fillText('緑は目安内、赤は目安外', x + pad + 96, ly);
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
