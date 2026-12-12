/* =====================================================================
 * config.js — 改善の中心ファイル
 *
 * 指標の目安レンジ・イベント検出パラメータ・コメント文言・合図は
 * すべてここに集約しています。数値や文言を変えたいときは、
 * 原則このファイルだけを編集してください（ロジックは analysis.js）。
 *
 * 種目の追加方法（将来 trap / cod を足すとき）:
 *   1. 下の MODES に新しい種目の定義を追加する
 *   2. analysis.js に対応する analyze 関数を追加する
 *   3. app.js の種目ボタンに足す
 *
 * 目安レンジの出典:
 *   - スプリント: 文献値 + トップ選手（桐生祥秀・伊東純也ら）の実測
 *     （pose-tool/docs/基準値.md）。流し（中速）基準。
 *   - キック: 目安は原則出さず前回との変化を主役にする（仕様v2.1）。
 *     課題のしきい値・ドリル・意識ポイントは暫定で、専門家確認後に差し替える。
 * ===================================================================== */

export const APP = {
  version: '0.2.6',
  // 動画のサンプリング間隔（秒）。1/30 = 30fps相当でフレームを取り込む
  sampleStepSec: 1 / 30,
  // 判定の許容誤差（°）。目安からこの範囲内なら「目安内」として扱う
  judgeToleranceDeg: 5,
  // 品質確認（本解析の前に最初の数秒で検出率と人物の大きさを見る）
  quality: {
    sampleSec: 5,        // 最初の何秒を見るか
    sampleFrames: 15,    // その中で何フレーム見るか
    minDetectRate: 0.4,  // 検出率がこれ未満なら警告
    minHeightRatio: 0.2, // 人物の高さが画面高のこれ未満なら警告（目安は半分以上）
  },
  // 動作区間（分析範囲）の判定。立っている部分・減速・歩き戻しを除き、
  // 動いている部分だけを分析する。速度は脚長/秒に正規化した腰の移動速度。
  motion: {
    hiRatio: 0.5,        // 開始しきい値 = max(hiAbs, 速度95パーセンタイル×hiRatio)
    hiAbsLegPerSec: 0.5, // 開始しきい値の下限（脚長/秒）。これ未満は「動いていない」
    loRatio: 0.5,        // 終了しきい値 = 開始しきい値×loRatio（ヒステリシス）
    confirmFrames: 3,    // しきい値を超えた/下回った状態が続くフレーム数で確定
    mergeGapSec: 0.3,    // この秒数未満の途切れは同じ区間として繋ぐ
    minSegSec: 0.5,      // これより短い区間は捨てる
    keepRatio: 0.7,      // 最速区間の中央値速度×keepRatio 未満の区間（歩き戻し等）は分析しない
    padSec: 0.2,         // 区間の前後に足す余白（秒）
  },
  // 動画ダウンロード（等速動画・イベント動画）の生成設定。
  // 生成はブラウザ内で実時間再生しながら録画する（動画は端末外に出ない）。
  videoExport: {
    width: 1280,         // 出力サイズ（16:9）
    height: 720,
    fps: 30,             // 録画フレームレート
    freezeSec: 2.0,      // イベント動画で場面ごとに止める秒数
    panelW: 540,         // イベント動画の右パネル幅（残りが人物クロップ）
    personFrac: 0.5,     // クロップ内で人物が占める高さの割合（画面高の約50%。2026-12-12 ユーザー指定）
    bitrate: 6000000,    // 録画ビットレート（bps）
  },
};

/* 骨格の描画色（既存ツールと統一） */
export const COLORS = {
  torso: '#FFFFFF', // 白（黒縁取りと組み合わせ、暗い服・背景でも読める）
  left: '#2E9E57',  // 左: 緑
  right: '#E67E22', // 右: オレンジ
  joint: '#D93A2B', // 関節: 赤
  outline: '#191919',
  highlight: '#F5C400',
  ground: '#C9CED6',
  bg: '#FCFCFA',
};

/* ---------------------------------------------------------------------
 * スプリント
 * ------------------------------------------------------------------- */
export const SPRINT = {
  id: 'sprint',
  label: 'スプリント',
  // 立ち合図（結果画面に表示）
  cue: '脛を立てて、反対の腕を前へ',
  // 集計表の目安レンジ [下限, 上限]
  ranges: {
    thigh: [55, 65],      // 腿上げピーク（流し基準）
    shin: [-10, 10],      // 脛（0=垂直、負=後ろに寝ている）
    kneeContact: [150, 170], // 接地時膝
    contactPos: [-0.15, 0.15], // 接地位置（股関節比、0=真下）
    elbow: [90, 120],     // 肘
    trunk: [3, 10],       // 体幹前傾
    cadence: [180, 200],  // ピッチ（歩/分）
    lrRatio: [0.95, 1.05], // 接地間隔の左右比
    syncLag: [-50, 50],   // 連動のずれ（ms、暫定。腕ピーク−腿上げピーク、正=腕が遅い）
  },
  // 腕と脚の連動（反対腕の振り出しピークと腿上げピークの時間差）。
  // 目安の根拠はまだ薄いため暫定として扱い、表示にも明記する。
  sync: {
    guideMs: 50,          // |ずれ| がこれ以内なら「ほぼ同時」（暫定目安）
    issueMs: 80,          // 中央値の |ずれ| がこれを超えたら課題として提示
    minPairs: 3,          // ペアがこれ未満の側は判定保留
    fallbackWindowMs: 250, // サイクルが推定できないときのペアリング許容幅（±ms）
    provisional: true,    // 目安が暫定であることを画面に明示する
  },
  // イベント検出パラメータ
  detect: {
    winFactor: 0.18,     // ピーク判定ウィンドウ（秒×fps）
    // 接地/離地は元動画座標の足首y（*_ankle_full_y）で判定する。
    // クロップ追従で平坦化するクロップ内座標は使わない。
    anklePromFullRatio: 0.04,  // 接地: 足首yピークの最小突出量（脚長比）
    anklePct: 78,        // 接地: 足首yの下限パーセンタイル
    toeOffDropFullRatio: 0.05, // 離地: 接地後の足首y最大から下がる量（脚長比）
    toeOffWindowSec: 0.5,
    thighProm: 6.0,      // 腿上げピークの最小突出量（°）
    thighPct: 65,        // 腿上げピークの下限パーセンタイル
    thighFloor: 40,      // 腿上げピークの絶対下限（°）
    wristProm: 0.03,     // 腕振り出しの最小突出量（脚長比）
    wristPct: 70,        // 腕振り出しの下限パーセンタイル
    dedupeFrames: 3,     // 近接イベントの重複排除フレーム数
  },
  // 集計用接地（ピッチ・左右比・接地時膝の計算）のパラメータ
  metricContacts: {
    minGapSec: 0.20,     // 同側接地の最小間隔（秒）
    minGapFrames: 8,
    mergeGapSec: 0.12,   // 左右接地を統合するときの最小間隔（秒）
    mergeGapFrames: 6,
  },
  // イベントコメントの判定しきい値（文言は analysis.js 側、しきい値はここ）
  comment: {
    shinBack: -15,       // これ未満で「脛が寝ている」
    shinForward: 15,     // これ超で「脛が前に倒れすぎ」
    kneeAtThighLow: 73,  // 腿上げピーク時の膝: 畳みすぎ
    kneeAtThighHigh: 97, // 腿上げピーク時の膝: 伸びすぎ
    kneeContactLow: 145, // 接地時膝: 曲がりすぎ
    kneeContactHigh: 175, // 接地時膝: 伸びすぎ
    ankleLow: 122,       // 接地時足首: つま先が下がりすぎ
    ankleHigh: 138,      // 接地時足首: つま先が上がりすぎ
    hipToeOffLow: 145,   // 離地時股関節: 伸展不足
    hipToeOffHigh: 180,  // 離地時股関節: 反りすぎ
    kneeToeOffLow: 130,  // 離地時膝: 曲がりすぎ
    elbowHigh: 125,      // 肘: 伸びている
    elbowLow: 85,        // 肘: 曲がりすぎ
    trunkLow: -2,        // 体幹: 立ちすぎ
    trunkHigh: 15,       // 体幹: 前傾が強い
  },
  // 結果画面の「いい点/悪い点」生成しきい値
  notes: {
    thighDiffGood: 5,    // 腿上げ左右差がこれ以下なら「小さい」
    shinBad: -15,
    elbowBad: 125,
    thighBad: 50,
  },
  notesText: {
    improve: '脛を立てて真下に置く。肘を90°前後に保ち、反対の腕を前へ',
  },
  // 課題ごとの3層提示（おすすめドリル / 意識ポイント / 動きの目安）と
  // 次回チェックする数値。id と checkMetric は安定キー
  // （v0.2 の履歴比較・介入ログでそのまま使う）。
  // 出典: 課題ドリル合図対応表_20261211.md
  issues: [
    {
      id: 'sprint_shin_back', label: '脛が寝る',
      drill: 'Aマーチ/Aスキップ（脛を立てて真下に置く）',
      point: '膝の下に足を落とす',
      pointDesc: '脛が寝たまま接地すると、ブレーキがかかって前に進む力が逃げます。膝の真下に足を落とすつもりで、脛を立てて置いてください。',
      guide: '脛を立てて、反対の腕を前へ',
      checkMetric: 'shin', checkCriterion: '脛角度が10°以上改善',
      checkText: '脛角度（腿上げピーク時）が10°以上改善しているか',
    },
    {
      id: 'sprint_thigh_low', label: '腿上げ不足',
      drill: 'Aスキップ＋流し接続（上げた形を速さに繋ぐ）',
      point: '膝を前に引き上げる',
      pointDesc: '腿が上がらないと歩幅が伸びず、ちょこちょこ走りになります。膝を前に引き上げて、大きな一歩を作ってください。',
      guide: '膝を前へ引き上げる',
      checkMetric: 'thigh', checkCriterion: '腿上げ60°以上',
      checkText: '腿上げピーク中央値が60°以上か',
    },
    {
      id: 'sprint_elbow_straight', label: '肘が伸びる',
      drill: '腕振りドリル（肘90°固定で前後）',
      point: '肘で後ろの壁を叩く',
      pointDesc: '腕を伸ばしたまま振ると振りが遅れます。肘を曲げたまま、肘で後ろの壁を叩くように前後に振ってください。',
      guide: '肘を90°に保つ',
      checkMetric: 'elbow', checkCriterion: '肘中央値120°以下',
      checkText: '肘角度中央値が120°以下か',
    },
    {
      id: 'sprint_lr_asymmetry', label: '接地の左右差',
      drill: '左右対称の流し（リズムを揃える）',
      point: '左右同じリズムで刻む',
      pointDesc: '左右の接地間隔がずれると、片側に負担が寄って推進力も落ちます。左右とも同じテンポで地面を刻むつもりで走ってください。',
      guide: '左右のリズムを揃える',
      checkMetric: 'lrRatio', checkCriterion: '左右比0.95–1.05',
      checkText: '接地間隔の左右比が0.95–1.05に入っているか',
    },
    {
      // 優先度は脛・肘の課題より下（analysis.js 側で prio を付けて並べる）
      id: 'sprint_arm_leg_sync', label: '腕と脚の連動がずれている',
      drill: '腕振りドリル＋Aスキップ接続',
      point: '腕と反対の脚を一緒に前へ',
      pointDesc: '腕と脚のタイミングがずれると、体の回転がばらけて力が逃げます。腿を上げるのと同時に、反対側の腕を前に振ってください。',
      guide: '反対の腕を腿上げと同時に前へ振る',
      checkMetric: 'syncLag', checkCriterion: '連動のずれ50ms以内（暫定）',
      checkText: '連動のずれ（腕と反対脚のピーク差）が50ms以内か（暫定目安）',
    },
    {
      id: 'sprint_knee_stiff', label: '接地で膝が硬い',
      drill: '流しで真下接地の反復',
      point: '真下に置いて、すぐ離す',
      pointDesc: '膝が伸び切ったまま接地すると衝撃が大きく、次の一歩が遅れます。体の真下に軽く曲げた膝で置き、すぐ地面を離れてください。',
      guide: '膝を軽く曲げて、真下に置く',
      checkMetric: 'kneeContact', checkCriterion: '接地時膝150–170°',
      checkText: '接地時膝角度が150–170°に入っているか',
    },
  ],
  // 課題が見つからないときの維持提示
  maintain: {
    id: 'sprint_maintain', label: '大きな逸脱なし',
    drill: '今の流しを継続',
    point: '今の形を速さでも再現する',
    pointDesc: '大きな崩れはありません。ゆっくりの流しでできている形を、速さを上げても崩さないことを意識してください。',
    guide: '脛を立てて、反対の腕を前へ',
    checkMetric: 'shin', checkCriterion: '目安内を維持',
    checkText: '主要な数値が目安内を維持できているか',
  },
};

/* ---------------------------------------------------------------------
 * キック（v0.2.0〜。基本のインステップ・静止ボールのみ）
 * 仕様: キック分析仕様案_20261211.md v2.1（2026-12-12 ユーザー決定）
 *  - 意図・結果は記録せず、フォームの質だけを見る
 *  - 主指標は最後の一歩の速さと軸足のすね角度（ブレーキ）
 *  - 目安は原則出さず、前回との変化を主役にする
 *  - 課題表は「NG集＋暫定表」。ドリル・意識ポイントは暫定
 * ------------------------------------------------------------------- */
export const KICK = {
  id: 'kick',
  label: 'キック',
  cue: '最後の一歩で加速し、軸足でブレーキをかける',
  provisional: true, // 課題・ドリル・意識ポイントが暫定であることを画面に明示する
  // 撮影角度と判定の出し分け（仕様§3）。
  // 2=判定する / 1=参考として出す / 0=表示のみ（判定保留） / -1=出さない
  angles: [
    { id: 'side', label: '真横' },
    { id: 'diag', label: '斜め後ろ' },
    { id: 'rear', label: '真後ろ' },
  ],
  gating: {
    lastStepSpeed:   { side: 2, diag: 1, rear: 0 },
    supportShin:     { side: 2, diag: 1, rear: -1 },
    supportAP:       { side: 2, diag: 1, rear: -1 },
    supportLat:      { side: -1, diag: 1, rear: 2 },
    backswing:       { side: 2, diag: 1, rear: -1 },
    impactKnee:      { side: 2, diag: 0, rear: -1 },
    impactAnkle:     { side: 2, diag: 1, rear: 0 },
    pelvisTilt:      { side: 0, diag: 1, rear: 2 },
    estSpeed:        { side: 2, diag: -1, rear: -1 },
    trunk:           { side: 2, diag: 1, rear: 0 },
    supportKnee:     { side: 2, diag: 1, rear: 0 },
    supportSink:     { side: 2, diag: 1, rear: 0 },
    swingThrough:    { side: 1, diag: 1, rear: 2 },
    chain:           { side: 2, diag: 1, rear: 0 },
  },
  // 推定キック速度: 足の速さ × 換算係数（中心1.3、実務帯1.25–1.40で幅提示。暫定）
  speed: {
    coefCenter: 1.3,
    coefLow: 1.25,
    coefHigh: 1.40,
    defaultHeightCm: 170,
    legRatioOfHeight: 0.48, // 股関節〜足首の長さ ≒ 身長×0.48（実寸換算用）
  },
  detect: {
    footSpeedProm: 0.8,    // 足部速度ピークの最小突出量（脚長/秒）
    footSpeedMin: 2.0,     // 足部速度ピークの下限（脚長/秒）
    winFactor: 0.12,       // ピーク判定ウィンドウ（秒×fps）
    impactMergeSec: 1.2,   // この間隔以内の候補は速い方だけ残す
    backswingWindowSec: 0.7, // インパクト前、バックスイング最大を探す範囲
    backswingEndSec: 0.03,
    supportWindowSec: 1.0, // 軸足接地を探す範囲（バックスイング前）
    stepWindowSec: 0.9,    // 最後の一歩（踏み出し）を探す範囲（軸足接地前）
    groundBand: 0.012,     // 軸足接地: 地面レベル近傍の許容幅
    groundBand2: 0.02,
    groundRatio: 0.8,      // プラトー判定: 近傍が続く割合
    kneeBackWindowSec: 0.1, // バックスイング膝の畳みを探す範囲
    maxTrialsShown: 4,     // イベント表示する試行数の上限
  },
  // 課題判定のしきい値（暫定。目安として画面には出さず、課題提示の内部判定のみ）
  issue: {
    lastStepSlowMs: 2.0,     // 最後の一歩の速さがこれ未満で課題候補（暫定）
    shinForwardDeg: 0,       // 軸足のすねがこれ未満（前に倒れている）で課題（方向性）
    supportBehindCm: -10,    // 軸足がボールよりこれより後ろで課題（方向性）
    supportLatFarCm: 45,     // 軸足の横距離がこれ超で課題候補（暫定）
    impactKneeBentDeg: 145,  // インパクト時膝がこれ未満で課題候補（暫定）
    impactAnkleSoftDeg: 130, // インパクト時足首がこれ未満で課題候補（暫定）
  },
  // やらないこと（本のNG集。提案文ではこれらを勧める表現を避ける）
  dontList: [
    '膝下の振りを速くする意識',
    '軸足を抜く意識',
    'ボールを押し出す／擦り上げる意識',
    '蹴った後に体ごと前に進む意識',
    'フォロースルーを意識して作る',
    '軸足をボールより後ろ（手前）に置く',
  ],
  // 課題→おすすめドリル→意識ポイント暫定表（仕様§8。すべて暫定）
  issues: [
    {
      id: 'kick_last_step_slow', label: '最後の一歩が遅い',
      drill: '最後の一歩を速く踏み込む反復',
      point: '最後の一歩で加速する',
      pointDesc: 'キックの勢いは助走の長さではなく、最後の一歩の速さで決まります。軸足を踏み込む一歩だけ、速く大きく入ってください。',
      guide: '長い助走ではなく、最後の一歩を速く踏み込む',
      dont: '長い助走で勢いをつけようとする',
      checkMetric: 'lastStepSpeed', checkCriterion: '最後の一歩の速さが前回より上がる',
      checkText: '最後の一歩の速さが前回より上がっているか',
    },
    {
      id: 'kick_support_shin_forward', label: '軸足のすねが前に倒れている（ブレーキが効いていない）',
      drill: '軸足を大きく前に出して膝を伸ばして接地し、重心を後ろに残す反復',
      point: 'すねを後ろに倒してブレーキをかける',
      pointDesc: '軸足のすねが前に倒れると、助走の勢いが前に流れて蹴り足に伝わりません。軸足を前に出して接地し、すねを後ろに倒して身体を後ろに残してください。',
      guide: '軸足を前に出して接地し、身体を後ろに残す',
      dont: '軸足を抜く／蹴った後に体ごと前に進む',
      checkMetric: 'supportShin', checkCriterion: '軸足のすね角度が前回より後ろ倒れになる',
      checkText: '軸足接地時のすね角度が前回より後ろ倒れになっているか',
    },
    {
      id: 'kick_support_position', label: '軸足がボールから離れる／後ろに置いてしまう',
      drill: '軸足位置にマーカーを置く反復',
      point: '軸足はボールの真横に置く',
      pointDesc: '軸足が後ろや横に離れると、ボールへの当たりが安定せず力も逃げます。毎回ボールの真横に、杭を打つように軸足を置いてください。',
      guide: '軸足をボールの真横に置く',
      dont: '軸足を後ろに置く／横に離してスペースを作る',
      checkMetric: 'supportAP', checkCriterion: '軸足の前後位置がボールの横に近づく',
      checkText: '軸足の前後・横距離が前回よりボールの横に近づいているか',
    },
    {
      id: 'kick_impact_soft', label: 'インパクトで膝・足首が曲がる（蹴り足が「軽い」）',
      drill: '壁当てで膝・足首固定の反復',
      point: '膝と足首を固めて当てる',
      pointDesc: '当たる瞬間に膝や足首が曲がると、蹴り足が軽くなってボールに力が伝わりません。膝と足首を固めたまま、足全体でボールを捉えてください。',
      guide: '膝と足首を固めて当てる',
      dont: '膝下の振りを速くする',
      checkMetric: 'impactKnee', checkCriterion: 'インパクト時膝・足首角度が前回より伸びる',
      checkText: 'インパクト時膝角度・足首角度が前回より伸びているか',
    },
    {
      id: 'kick_chain_broken', label: '力の伝わり方が途切れている（末端が先に動く）',
      drill: '骨盤引き上げの練習（体を横に倒さず、脚を開かず、膝を曲げずに足裏を地面から大きく離す）',
      point: '股関節から順に振る',
      pointDesc: '膝下だけを速く振ると、体の大きな力を使えません。股関節→膝→足の順に、中心から先端へ加速を伝えてください。',
      guide: '股関節→膝→足の順に加速を伝える',
      dont: '膝下の振りを速くする／押し出す・擦り上げる',
      checkMetric: 'chainOrder', checkCriterion: '力の伝わる順序が股関節→膝→足になる',
      checkText: '力の伝わる順序（股関節→膝→足）がそろっているか',
    },
  ],
  maintain: {
    id: 'kick_maintain', label: '大きな崩れなし',
    drill: '今のキックを反復し、再現性を高める',
    point: '最後の一歩とブレーキを毎回同じに',
    pointDesc: '大きな崩れはありません。最後の一歩の速さと軸足のブレーキを、毎回同じ形で再現できるようにしてください。',
    guide: '軸足をボールの真横に置き、すねを後ろに倒す',
    dont: 'フォロースルーを意識して作る',
    checkMetric: 'lastStepSpeed', checkCriterion: '主指標のばらつきが減る',
    checkText: '最後の一歩の速さと軸足のすね角度のばらつきが前回より減っているか',
  },
};

/* 種目一覧（将来ここに trap / cod を追加する） */
export const MODES = [SPRINT, KICK];

/* 種目別リンクの解釈: ?mode=<種目id>。不正・未指定は先頭の種目（スプリント）。
 * 種目を追加すれば、そのまま ?mode=<新しいid> でリンクできる。 */
export function parseModeParam(search) {
  try {
    const m = new URLSearchParams(search || '').get('mode');
    if (m === 'shoot') return 'kick'; // 旧リンク互換（シュート→キックに改名）
    return MODES.some((x) => x.id === m) ? m : MODES[0].id;
  } catch (e) {
    return MODES[0].id;
  }
}

/* 撮影fpsの選択肢（スローモーション補正用） */
export const CAPTURE_FPS_OPTIONS = [30, 60, 120, 240];

/* 解析の進捗表示（全体%への割り当て）。
 * 準備（動画・モデルの読み込み）は所要時間が読めないため 0–5% の帯に
 * 収め、%は出さず不定形アニメーションで示す。骨格推定は動画全体の
 * フレーム数に対する処理済み割合で 5–95%、集計・描画で 95–100%。 */
export const PROGRESS_STAGES = {
  prepare: { from: 0, to: 5 },
  pose: { from: 5, to: 95 },
  summarize: { from: 95, to: 100 },
};
export function analysisProgressPct(stage, frac) {
  const s = PROGRESS_STAGES[stage] || PROGRESS_STAGES.pose;
  const f = Math.max(0, Math.min(1, frac || 0));
  return Math.round(s.from + (s.to - s.from) * f);
}
