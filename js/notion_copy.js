/* Notion「解析記録_DB」に貼れる形のテキスト生成（純粋関数）。
 * 1解析=1行。フィールド一覧（プロパティ転記用）＋ページ本文用Markdown。
 * 前回比較はブラウザ保存ではなくNotion記録で行う（ユーザー決定）。 */
import { fmtVal, rangeText } from './render.js';

export const NOTION_DB_URL =
  'https://app.notion.com/p/4347a2f3f62d8138b0dbec95edbc2cd2';

const p2 = (n) => String(n).padStart(2, '0');
export function dateStr(date) {
  return `${date.getFullYear()}-${p2(date.getMonth() + 1)}-${p2(date.getDate())}`;
}

function sprintMetrics(result) {
  const get = (label) => (result.summaryRows || []).find((r) => r.label.startsWith(label));
  const thigh = get('腿上げピーク');
  const knee = get('接地時膝角度');
  const elbow = get('肘角度');
  const avg = (r) => {
    if (!r) return null;
    const vals = [r.L, r.R].filter((v) => v !== null && v !== undefined);
    return vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length * 10) / 10 : null;
  };
  return {
    thighDeg: avg(thigh),
    kneeDeg: avg(knee),
    elbowDeg: avg(elbow),
    detail: {
      summary: (result.summaryRows || []).map((r) => ({
        label: r.label, L: r.L, R: r.R, range: r.range, unit: r.unit,
      })),
      extra: (result.extraRows || []).map((r) => ({
        label: r.label, value: r.value, range: r.range, unit: r.unit,
      })),
      sync: result.sync || null,
    },
  };
}

function kickMetrics(result) {
  const k = result.kick || {};
  return {
    ballSpeedKmh: k.estBall ? k.estBall.center : null,
    detail: {
      side: k.sideLabel || null,
      trials: k.trials ?? null,
      angle: k.angleLabel || null,
      estBall: k.estBall || null,
      swingSpeedMs: k.swingSpeedMs ?? null,
      lastStepSpeed: k.lastStepSpeed ?? null,
      supportShin: k.supportShin ?? null,
      impactAnkle: k.impactAnkle ?? null,
      pelvisTilt: k.pelvisTilt ?? null,
      chainPeaks: k.chain ? k.chain.peaks : null,
      summary: (result.summaryRows || []).map((r) => ({
        label: r.label, value: r.value, diff: r.diff, unit: r.unit, reference: !!r.reference,
      })),
    },
  };
}

/* result/mode/fileName/date からNotion貼り付けテキストを作る */
export function buildNotionText({ mode, result, fileName, date = new Date() }) {
  const modeLabel = mode === 'kick' ? 'キック' : 'スプリント';
  const d = dateStr(date);
  const issues = (result.guidance && result.guidance.issues) || [];
  const top = issues[0] || null;
  const m = mode === 'kick' ? kickMetrics(result) : sprintMetrics(result);

  const fields = [
    ['名前', `${d} ${modeLabel}`],
    ['日付', d],
    ['アプリ', 'フォーム分析'],
    ['種目・モード', modeLabel],
  ];
  if (mode === 'sprint') {
    if (m.thighDeg !== null) fields.push(['腿上げ角度', `${m.thighDeg}`]);
    if (m.kneeDeg !== null) fields.push(['接地膝角度', `${m.kneeDeg}`]);
    if (m.elbowDeg !== null) fields.push(['肘角度', `${m.elbowDeg}`]);
  } else if (m.ballSpeedKmh !== null && m.ballSpeedKmh !== undefined) {
    fields.push(['推定球速kmh', `${m.ballSpeedKmh}`]);
  }
  // 課題は優先度つきで全件を数値JSONにも入れる（DBプロパティは課題1位のみ）
  m.detail.issues = issues.map((g, i) => ({
    rank: g.rank || i + 1,
    title: g.label,
    valueText: g.valueText || null,
    drill: g.drill || null,
    point: i === 0 ? (g.point || null) : null,
    checkText: g.checkText || null,
  }));
  fields.push(['数値JSON', JSON.stringify(m.detail)]);
  if (top) fields.push(['課題1位', `${top.label}${top.valueText ? `（${top.valueText}）` : ''}`]);
  fields.push(['意識ポイント', result.cue || '']);
  if (top) fields.push(['おすすめドリル', top.drill || '']);
  if (fileName) fields.push(['映像ファイル名', fileName]);

  const lines = [];
  lines.push(`## ${d} ${modeLabel}（フォーム分析）`);
  lines.push('');
  lines.push('### プロパティ転記用');
  for (const [k, v] of fields) lines.push(`- ${k}：${v}`);
  if (mode === 'kick' && m.ballSpeedKmh !== null && m.ballSpeedKmh !== undefined) {
    lines.push('※推定球速は独自の計算式で推定した速度であり、実際の速度とはずれが生じます');
  }
  lines.push('');
  lines.push('### 課題の順位');
  if (!issues.length) lines.push('- 大きな課題なし（主要な数値は目安内）');
  issues.forEach((g, i) => {
    const rank = g.rank || i + 1;
    lines.push(`${rank}. ${rank}位：${g.label}${g.valueText ? `（${g.valueText}）` : ''}`);
    lines.push(`   - おすすめドリル：${g.drill}`);
    if (i === 0) {
      // 意識ポイントは1位の課題からだけ出す
      lines.push(`   - 意識ポイント「${g.point}」${g.pointDesc ? `：${g.pointDesc}` : ''}`);
    }
    lines.push(`   - 次回チェックする数値：${g.checkText}`);
  });
  lines.push('');
  lines.push(`### 意識ポイント`);
  lines.push(`「${result.cue || ''}」${result.cueDesc ? ` ${result.cueDesc}` : ''}`);
  lines.push('');
  lines.push('### 主要数値');
  lines.push('| 項目 | 値 | 目安・前回比 |');
  lines.push('|---|---|---|');
  if (mode === 'sprint') {
    for (const r of result.summaryRows || []) {
      lines.push(`| ${r.label} | L ${fmtVal(r.L, r.unit, r.signed)} / R ${r.single ? '—' : fmtVal(r.R, r.unit, r.signed)} | ${r.rangeText || rangeText(r.range, r.unit)} |`);
    }
    for (const r of result.extraRows || []) {
      lines.push(`| ${r.label} | ${fmtVal(r.value, r.unit)} | ${rangeText(r.range, r.unit)} |`);
    }
  } else {
    for (const r of result.summaryRows || []) {
      const diff = r.diff === null || r.diff === undefined ? '—'
        : (r.diff > 0 ? '+' : '') + r.diff + (r.unit || '');
      lines.push(`| ${r.label} | ${r.holdText || fmtVal(r.value, r.unit) + (r.reference ? '（参考・判定なし）' : '')} | 前回比 ${diff} |`);
    }
  }
  const notes = result.notes || [];
  if (notes.length) {
    lines.push('');
    lines.push('### いい点・悪い点');
    for (const n of notes) lines.push(`- ${n.chip}：${n.text}`);
  }
  return lines.join('\n');
}
