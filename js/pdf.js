/* 解析結果PDF（端末内だけで生成。外部ライブラリなし）。
 * A4ページをcanvasに描いてJPEGとして埋め込む方式。日本語はcanvas描画
 * なのでフォント埋め込み問題がなく、200dpi相当で文字も鮮明。
 * デザインはサイトと同じGoogle/Materialトークンを使う。 */
import { FONT_STACK, wrapText, eventTableRows, isOut, fmtVal, rangeText } from './render.js';

export const PDF_TOKENS = {
  primary: '#0B57D0',
  primaryContainer: '#D3E3FD',
  onPrimaryContainer: '#041E49',
  background: '#F8F9FA',
  surface: '#FFFFFF',
  onSurface: '#1F1F1F',
  onSurfaceVariant: '#444746',
  outlineVariant: '#C4C7C5',
  good: '#146C2E',
  goodBg: '#D3E8D2',
  bad: '#B3261E',
  badBg: '#F9DEDC',
  infoBg: '#D3E3FD',
};

const PAGE_W = 1654; // A4 210mm @200dpi
const PAGE_H = 2339; // A4 297mm @200dpi
const MARGIN = 110;
const CONTENT_W = PAGE_W - MARGIN * 2;

function rr(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

function makePage() {
  const c = document.createElement('canvas');
  c.width = PAGE_W; c.height = PAGE_H;
  const ctx = c.getContext('2d');
  ctx.fillStyle = PDF_TOKENS.background;
  ctx.fillRect(0, 0, PAGE_W, PAGE_H);
  ctx.textBaseline = 'top';
  return { canvas: c, ctx, y: MARGIN };
}

function text(ctx, str, x, y, { size = 34, weight = 400, color = PDF_TOKENS.onSurface } = {}) {
  ctx.font = `${weight} ${size}px ${FONT_STACK}`;
  ctx.fillStyle = color;
  ctx.fillText(str, x, y);
  return ctx.measureText(str).width;
}

function wrapped(ctx, str, x, y, maxW, opts = {}) {
  const size = opts.size || 34;
  ctx.font = `${opts.weight || 400} ${size}px ${FONT_STACK}`;
  const lines = wrapText(ctx, str, maxW);
  lines.forEach((ln, i) => text(ctx, ln, x, y + i * size * 1.45, opts));
  return lines.length * size * 1.45;
}

function chip(ctx, label, x, y, tone) {
  const size = 30;
  ctx.font = `600 ${size}px ${FONT_STACK}`;
  const w = ctx.measureText(label).width + 64;
  const h = 52;
  const bg = tone === 'good' ? PDF_TOKENS.goodBg
    : tone === 'bad' ? PDF_TOKENS.badBg : PDF_TOKENS.infoBg;
  const fg = tone === 'good' ? '#0D4D20' : tone === 'bad' ? '#7A1A14' : PDF_TOKENS.onPrimaryContainer;
  rr(ctx, x, y, w, h, h / 2);
  ctx.fillStyle = bg; ctx.fill();
  ctx.beginPath();
  ctx.arc(x + 28, y + h / 2, 8, 0, Math.PI * 2);
  ctx.fillStyle = tone === 'good' ? PDF_TOKENS.good
    : tone === 'bad' ? PDF_TOKENS.bad : PDF_TOKENS.primary;
  ctx.fill();
  text(ctx, label, x + 46, y + 8, { size, weight: 600, color: fg });
  return w;
}

/* 表を描く。cols: [{w, align}], rows: [[{text,color,weight}], ...] */
function drawTable(ctx, x, y, cols, header, rows) {
  const rowH = 62;
  let cy = y;
  const drawRow = (cells, isHeader) => {
    let cx = x;
    cells.forEach((cell, i) => {
      const col = cols[i];
      const str = typeof cell === 'string' ? cell : cell.text;
      const color = isHeader ? PDF_TOKENS.onSurfaceVariant
        : (typeof cell === 'object' && cell.color) || PDF_TOKENS.onSurface;
      const weight = isHeader ? 600 : (typeof cell === 'object' && cell.weight) || 400;
      ctx.font = `${weight} 32px ${FONT_STACK}`;
      ctx.fillStyle = color;
      const tw = ctx.measureText(str).width;
      const tx = col.align === 'right' ? cx + col.w - tw - 12 : cx + 12;
      ctx.fillText(str, tx, cy + 12);
      cx += col.w;
    });
    cy += rowH;
    ctx.strokeStyle = PDF_TOKENS.outlineVariant;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x, cy);
    ctx.lineTo(x + cols.reduce((a, c) => a + c.w, 0), cy);
    ctx.stroke();
  };
  drawRow(header, true);
  rows.forEach((r) => drawRow(r, false));
  return cy;
}

function sectionTitle(ctx, str, x, y) {
  text(ctx, str, x, y, { size: 44, weight: 600 });
  return y + 72;
}

/* 解析結果をA4ページ群（canvas配列）に描く。
 * eventImages: 場面カードのcanvas（eventsと同じ順、無ければnull） */
export function drawReportPages({ mode, result, eventImages = [], dateText }) {
  const T = PDF_TOKENS;
  const pages = [];
  let page = makePage();
  pages.push(page);
  const ensure = (h) => {
    if (page.y + h > PAGE_H - MARGIN - 60) {
      page = makePage();
      pages.push(page);
    }
  };
  const ctx = () => page.ctx;

  /* --- ヘッダー（サイトと同じ） --- */
  ctx().font = `700 30px ${FONT_STACK}`;
  ctx().fillStyle = T.primary;
  try { ctx().letterSpacing = '10px'; } catch { /* 非対応でも可 */ }
  ctx().fillText('SPRINT & KICK', MARGIN, page.y);
  try { ctx().letterSpacing = '0px'; } catch { /* noop */ }
  page.y += 56;
  let x = MARGIN;
  x += text(ctx(), 'Form ', x, page.y, { size: 92, weight: 600 });
  text(ctx(), 'Analyzer', x, page.y, { size: 92, weight: 600, color: T.primary });
  page.y += 126;
  const modeLabel = mode === 'kick' ? 'キック' : 'スプリント';
  text(ctx(), `${modeLabel}の解析結果　${dateText}`, MARGIN, page.y,
    { size: 36, color: T.onSurfaceVariant });
  page.y += 76;

  /* --- 意識ポイント（primary-container面） --- */
  const cueH = 300;
  ensure(cueH + 40);
  rr(ctx(), MARGIN, page.y, CONTENT_W, cueH, 56);
  ctx().fillStyle = T.primaryContainer; ctx().fill();
  text(ctx(), '意識ポイント', MARGIN + 56, page.y + 44,
    { size: 32, weight: 600, color: T.onPrimaryContainer });
  wrapped(ctx(), result.cue || '', MARGIN + 56, page.y + 96, CONTENT_W - 112,
    { size: 62, weight: 600, color: T.onPrimaryContainer });
  if (result.cueDesc) {
    wrapped(ctx(), result.cueDesc, MARGIN + 56, page.y + 196, CONTENT_W - 112,
      { size: 34, color: T.onPrimaryContainer });
  }
  page.y += cueH + 48;

  /* --- いい点 / 悪い点 --- */
  for (const n of result.notes || []) {
    ensure(130);
    const tone = n.chip === 'いい点' ? 'good' : n.chip === '悪い点' ? 'bad' : 'info';
    chip(ctx(), n.chip, MARGIN, page.y, tone);
    const color = tone === 'good' ? T.good : tone === 'bad' ? T.bad : T.onSurface;
    const h = wrapped(ctx(), n.text, MARGIN + 260, page.y + 6, CONTENT_W - 260,
      { size: 34, color });
    page.y += Math.max(72, h) + 28;
  }
  page.y += 12;

  /* --- 課題・おすすめドリル --- */
  const issues = (result.guidance && result.guidance.issues) || [];
  if (issues.length) {
    ensure(120);
    page.y = sectionTitle(ctx(), '課題の順位とおすすめドリル', MARGIN, page.y);
    issues.forEach((g, gi) => {
      const rank = g.rank || gi + 1;
      const lines = gi < 2 ? [
        [`${rank}位　課題：${g.label}${g.valueText ? `（${g.valueText}）` : ''}`, 600, T.onSurface],
        [`おすすめドリル：${g.drill}`, 400, T.onSurface],
        [`意識ポイント「${g.point}」`, 400, T.onSurface],
        ...(g.pointDesc ? [[g.pointDesc, 400, T.onSurfaceVariant]] : []),
        [`次回チェックする数値：${g.checkText}`, 400, T.onSurface],
        [`動きの目安：${g.guide}`, 400, T.onSurfaceVariant],
        ...(g.dont ? [[`やらないこと：${g.dont}`, 400, T.onSurfaceVariant]] : []),
      ] : [
        [`${rank}位　${g.label}${g.valueText ? `（${g.valueText}）` : ''}`, 600, T.onSurface],
        [`次回チェックする数値：${g.checkText}`, 400, T.onSurfaceVariant],
      ];
      ensure(90 + lines.length * 52);
      rr(ctx(), MARGIN, page.y, CONTENT_W, 56 + lines.length * 52, 40);
      ctx().fillStyle = T.surface; ctx().fill();
      ctx().strokeStyle = T.outlineVariant; ctx().lineWidth = 2; ctx().stroke();
      let ly = page.y + 30;
      for (const [str, weight, color] of lines) {
        ly += wrapped(ctx(), str, MARGIN + 48, ly, CONTENT_W - 96, { size: 34, weight, color });
      }
      page.y += 56 + lines.length * 52 + 36;
    });
  }

  /* --- 数値 --- */
  ensure(160);
  page.y = sectionTitle(ctx(), '数値', MARGIN, page.y);
  if (mode === 'sprint') {
    const toneCell = (v, range, str) => ({
      text: str,
      color: range && v !== null && v !== undefined
        ? (isOut(v, range) ? T.bad : T.good) : T.onSurface,
      weight: range && v !== null && v !== undefined ? 700 : 400,
    });
    const rows = (result.summaryRows || []).map((r) => [
      r.label,
      r.holdL ? { text: '判定保留', color: T.onSurfaceVariant }
        : toneCell(r.L, r.range, fmtVal(r.L, r.unit, r.signed)),
      r.single ? '—' : r.holdR ? { text: '判定保留', color: T.onSurfaceVariant }
        : toneCell(r.R, r.range, fmtVal(r.R, r.unit, r.signed)),
      r.rangeText || rangeText(r.range, r.unit),
    ]);
    for (const r of result.extraRows || []) {
      rows.push([r.label,
        r.hold ? { text: '判定保留', color: T.onSurfaceVariant }
          : toneCell(r.value, r.range, fmtVal(r.value, r.unit)),
        '—', rangeText(r.range, r.unit)]);
    }
    ensure(62 * (rows.length + 1) + 40);
    page.y = drawTable(ctx(), MARGIN, page.y,
      [{ w: 560 }, { w: 300, align: 'right' }, { w: 300, align: 'right' }, { w: 274, align: 'right' }],
      ['項目', 'L', 'R', '目安'], rows) + 48;
  } else if (result.kick) {
    const k = result.kick;
    const head = [];
    if (k.estBall) head.push(`推定キック速度 約${k.estBall.center}km/h（${k.estBall.low}〜${k.estBall.high}km/h、暫定換算）／足の速さ ${k.swingSpeedMs !== null ? k.swingSpeedMs.toFixed(1) : '—'}m/s`);
    head.push(`最後の一歩の速さ ${k.lastStepSpeed !== null ? k.lastStepSpeed.toFixed(1) + 'm/s' : '—'}／軸足のすね角度 ${k.supportShin !== null ? Math.round(k.supportShin) + '°' : '—'}`);
    head.push(`${k.sideLabel}のキック ${k.trials}回／撮影角度：${k.angleLabel}`
      + (k.hasPrev ? '／前回比は同じ側の前回記録との差' : '／前回の記録なし（次回から変化が見られます）'));
    for (const line of head) {
      ensure(70);
      page.y += wrapped(ctx(), line, MARGIN, page.y, CONTENT_W, { size: 36, weight: 500 }) + 16;
    }
    const rows = (result.summaryRows || []).map((r) => [
      r.label,
      r.holdText ? { text: r.holdText, color: T.onSurfaceVariant }
        : fmtVal(r.value, r.unit) + (r.reference ? '（参考）' : ''),
      r.holdText || r.diff === null || r.diff === undefined ? '—'
        : (r.diff > 0 ? '+' : '') + (Number.isInteger(r.diff) ? r.diff : r.diff.toFixed(1)) + (r.unit || ''),
      r.note || '',
    ]);
    ensure(62 * (rows.length + 1) + 40);
    page.y = drawTable(ctx(), MARGIN, page.y,
      [{ w: 470 }, { w: 330, align: 'right' }, { w: 240, align: 'right' }, { w: 394 }],
      ['項目', '値（中央値）', '前回比', '見方'], rows) + 36;
    if (k.chain) {
      ensure(200);
      page.y = sectionTitle(ctx(), '力の伝わり', MARGIN, page.y);
      page.y += wrapped(ctx(), k.chain.judgment, MARGIN, page.y, CONTENT_W, { size: 36 }) + 12;
      page.y += wrapped(ctx(),
        'ピークの時刻（インパクト比）：' + k.chain.peaks.map((p) => `${p.label} ${p.ms}ms`).join('／'),
        MARGIN, page.y, CONTENT_W, { size: 34, color: T.onSurfaceVariant }) + 40;
    }
  }

  /* --- 場面ごとのチェック --- */
  const events = result.events || [];
  if (events.length) {
    ensure(140);
    page.y = sectionTitle(ctx(), '場面ごとのチェック', MARGIN, page.y);
    events.forEach((ev, i) => {
      const img = eventImages[i];
      const rows = eventTableRows(ev, result.metricFn);
      const imgH = img ? Math.round(CONTENT_W * 0.52) : 0;
      const textH = 70 + ev.lines.length * 56 + 62 * (rows.length + 1);
      ensure(imgH + textH + 80);
      // カード面
      rr(ctx(), MARGIN, page.y, CONTENT_W, imgH + textH + 56, 48);
      ctx().fillStyle = T.surface; ctx().fill();
      ctx().strokeStyle = T.outlineVariant; ctx().lineWidth = 2; ctx().stroke();
      let cy = page.y + 36;
      text(ctx(), `${ev.label}　${ev.timeS.toFixed(1)}秒`, MARGIN + 48, cy,
        { size: 40, weight: 600 });
      cy += 70;
      if (img) {
        // 角丸クリップで画像を貼る
        ctx().save();
        rr(ctx(), MARGIN + 48, cy, CONTENT_W - 96, imgH - 40, 32);
        ctx().clip();
        const scale = Math.max((CONTENT_W - 96) / img.width, (imgH - 40) / img.height);
        const dw = img.width * scale, dh = img.height * scale;
        ctx().drawImage(img, MARGIN + 48 + ((CONTENT_W - 96) - dw) / 2,
          cy + ((imgH - 40) - dh) / 2, dw, dh);
        ctx().restore();
        cy += imgH;
      }
      const tones = ev.lineTones || [];
      ev.lines.forEach((line, li) => {
        const tone = tones[li] || 'neutral';
        const color = tone === 'good' ? T.good : tone === 'bad' ? T.bad : T.onSurface;
        ctx().fillStyle = tone === 'good' ? T.good : tone === 'bad' ? T.bad : T.outlineVariant;
        ctx().fillRect(MARGIN + 48, cy + 6, 8, 44);
        cy += wrapped(ctx(), line, MARGIN + 84, cy, CONTENT_W - 140, { size: 34, color }) + 8;
      });
      cy += 16;
      const cellOf = (str, tone, red) => ({
        text: str,
        color: (tone === 'bad' || red) ? T.bad : tone === 'good' ? T.good : T.onSurface,
        weight: tone || red ? 700 : 400,
      });
      cy = drawTable(ctx(), MARGIN + 48, cy,
        [{ w: 470 }, { w: 300, align: 'right' }, { w: 300, align: 'right' }, { w: 268, align: 'right' }],
        ['項目', 'L', 'R', '目安'],
        rows.map((r) => [r.label, cellOf(r.lText, r.toneL, r.redL),
          cellOf(r.rText, r.toneR, r.redR), r.rangeText]));
      page.y = cy + 84;
    });
  }

  /* --- フッター（ページ番号） --- */
  pages.forEach((p, i) => {
    text(p.ctx, `Sprint & Kick Form Analyzer　${i + 1} / ${pages.length}`,
      MARGIN, PAGE_H - MARGIN + 20, { size: 28, color: T.onSurfaceVariant });
  });
  return pages.map((p) => p.canvas);
}

/* canvasページ群をPDF（JPEG埋め込み）に組み立てる */
export async function canvasesToPdfBlob(canvases) {
  const enc = new TextEncoder();
  const parts = [];
  const offsets = [];
  let length = 0;
  const push = (data) => {
    const bytes = typeof data === 'string' ? enc.encode(data) : data;
    parts.push(bytes);
    length += bytes.length;
  };
  const jpegs = [];
  for (const c of canvases) {
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.92));
    jpegs.push(new Uint8Array(await blob.arrayBuffer()));
  }
  // オブジェクト番号: 1=Catalog, 2=Pages, 3..=Page/Content/Image の組
  const pageObj = (i) => 3 + i * 3;
  push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  const obj = (num, body) => {
    offsets[num] = length;
    push(`${num} 0 obj\n`);
    if (typeof body === 'function') body(); else push(body);
    push('\nendobj\n');
  };
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, `<< /Type /Pages /Kids [${canvases.map((_, i) => `${pageObj(i)} 0 R`).join(' ')}] /Count ${canvases.length} >>`);
  canvases.forEach((c, i) => {
    const imgObj = pageObj(i) + 2;
    const contentObj = pageObj(i) + 1;
    obj(pageObj(i),
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] `
      + `/Resources << /XObject << /Im${i} ${imgObj} 0 R >> >> /Contents ${contentObj} 0 R >>`);
    const content = `q 595.28 0 0 841.89 0 0 cm /Im${i} Do Q`;
    obj(contentObj, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    obj(imgObj, () => {
      push(`<< /Type /XObject /Subtype /Image /Width ${c.width} /Height ${c.height} `
        + `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode `
        + `/Length ${jpegs[i].length} >>\nstream\n`);
      push(jpegs[i]);
      push('\nendstream');
    });
  });
  const xrefAt = length;
  const count = 3 + canvases.length * 3;
  push(`xref\n0 ${count}\n0000000000 65535 f \n`);
  for (let n = 1; n < count; n++) {
    push(`${String(offsets[n]).padStart(10, '0')} 00000 n \n`);
  }
  push(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`);
  return new Blob(parts, { type: 'application/pdf' });
}

export function pdfFilename(mode, date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}`
    + `_${p(date.getHours())}${p(date.getMinutes())}`;
  return `フォーム分析結果_${mode === 'kick' ? 'キック' : 'スプリント'}_${stamp}.pdf`;
}
