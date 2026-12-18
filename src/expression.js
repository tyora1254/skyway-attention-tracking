// 表情の相対化（キャリブレーション）と判定を行うモジュール
//
// 流れ:
//   1. Calibrator で「無表情(neutral)」「肯定(positive)」「否定(negative)」を撮影し、
//      blendshape ごとの基準値(neutral)と上限値(upper)を求める
//   2. ExpressionDetector で、現在の値を基準値・上限値に対する相対値(0〜1)に変換し、
//      一瞬の表情(瞬きなど)を拾わないように時間条件付きで判定する

// ---- 調整用の定数（実験しながらここを変える） ----
export const EXPRESSION_CONFIG = {
  // キャリブレーション
  COUNTDOWN_MS: 3000,          // 各ステップ前のカウントダウン
  CAPTURE_MS: 2000,            // 各ステップの撮影時間
  MIN_FRAMES: 10,              // 撮影に必要な最低フレーム数（顔が検出できなかった時の再撮影判定）
  POSED_PERCENTILE: 0.8,       // 撮影中の値の何パーセンタイルを「作った表情」の値とするか
  POSED_SCALE: 0.8,            // 作った表情の何割を上限とするか（表情を保つ疲れを考慮）
  MIN_RANGE: 0.1,              // 上限 - 基準 がこれ未満の blendshape は使わない（下の個別指定が無いもの）
  MIN_RANGE_BY_NAME: {         // blendshape ごとの個別の合格ライン（眉・目は笑顔より値が出にくいので低め）
    browDownLeft: 0.05,
    browDownRight: 0.05,
    eyeSquintLeft: 0.05,
    eyeSquintRight: 0.05,
  },
  MAX_RETRIES: 2,              // 表情がうまく取れなかった時の再撮影回数
  NEUTRAL_BLINK_EXCLUDE: 0.4,  // 無表情撮影時、eyeBlink がこれを超えるフレームは除外

  // スコア計算
  NEG_WEIGHTS: { browDown: 0.7, eyeSquint: 0.3 }, // 否定スコアの重み（eyeSquint は瞬きの影響を受けやすいので低め）

  // 判定（一瞬の表情を拾わないための条件）
  ON_THRESHOLD: 0.35,          // この値を ONSET_MS 続けて超えたら「表情が出た」
  OFF_THRESHOLD: 0.2,          // この値を RELEASE_MS 続けて下回ったら「表情が消えた」
  ONSET_MS: 200,
  RELEASE_MS: 150,
  BLINK_DELTA: 0.35,           // eyeBlink が基準値よりこれだけ高い間は否定の判定を止める
  BLINK_MAX_MS: 500,           // 目が閉じ気味の状態がこれより長く続いたら瞬きではない（目を細めている）とみなす
};

// EXPRESSION_CONFIG の短い別名（このファイル内で使う）
const C = EXPRESSION_CONFIG;

// 表情変数を左右まとめる
// （キー: スコア計算で使うグループ名、値: そのグループに含まれる MediaPipe の blendshape 名）
const GROUPS = {
  smile: ["mouthSmileLeft", "mouthSmileRight"],
  browDown: ["browDownLeft", "browDownRight"],
  eyeSquint: ["eyeSquintLeft", "eyeSquintRight"],
};
// 瞬きの検出に使う blendshape 名（左右）
const BLINK_NAMES = ["eyeBlinkLeft", "eyeBlinkRight"];

// ---- 小さな計算用の関数 ----

// 平均値を返す。
//   values: 数値の配列
//   戻り値: 平均値（配列が空なら 0）
function mean(values) {
  if (values.length === 0) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

// パーセンタイル値（小さい順に並べた時に p の位置にある値）を返す。
//   values: 数値の配列
//   p:      0〜1 の割合（0.5 なら中央値、0.8 なら 80パーセンタイル）
//   戻り値: その位置の値（配列が空なら 0）
// 最大値ではなくパーセンタイルを使うのは、一瞬の外れ値に引っ張られないようにするため。
function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))));
  return sorted[idx];
}

// 中央値を返す（percentile の p = 0.5 と同じ）。
// 平均値と違い、瞬きなどの一時的な大きな値の影響を受けにくい。
function median(values) {
  return percentile(values, 0.5);
}

// 値を 0〜1 の範囲に収める（0 未満は 0、1 を超えたら 1 にする）。
function clamp01(x) {
  return Math.max(0, Math.min(1, x));
}

// MediaPipe の categories 配列を { 名前: 値 } に変換する。
//   categories: results.faceBlendshapes[0].categories（{ categoryName, score } の配列）
//   戻り値:     例 { mouthSmileLeft: 0.12, browDownLeft: 0.03, ... }
// 名前で値を取り出しやすくするための変換。
export function toScoreMap(categories) {
  const scores = {};
  categories.forEach((cat) => { scores[cat.categoryName] = cat.score; });
  return scores;
}

// ---- 相対値の計算 ----

// blendshape ごとの合格ライン（上限 - 基準 がこれ以上あれば判定に使う）を返す。
//   name:   blendshape 名
//   戻り値: MIN_RANGE_BY_NAME に個別指定があればその値、無ければ MIN_RANGE
// 眉・目（browDown, eyeSquint）は笑顔より値が出にくいので、個別に低い値（0.05）にしている。
function minRangeFor(name) {
  return C.MIN_RANGE_BY_NAME[name] ?? C.MIN_RANGE;
}

// 1つの blendshape の相対値を求める。
//   scores: 現在のフレームの { 名前: 値 }
//   calib:  キャリブレーション結果（neutral = 基準値、upper = 上限値）
//   name:   blendshape 名
//   戻り値: (現在値 - 基準値) / (上限値 - 基準値) を 0〜1 に収めた値。
//           無表情なら 0、キャリブレーションで作った表情（の8割）なら 1 になる。
//           上限値が無い、または上限と基準の差が合格ライン（minRangeFor）未満の場合は null（この blendshape は使わない）。
function relativeValue(scores, calib, name) {
  const n = calib.neutral[name];
  const u = calib.upper[name];
  if (n === undefined || u === undefined) return null;
  const range = u - n;
  if (range < minRangeFor(name)) return null;
  return clamp01(((scores[name] || 0) - n) / range);
}

// 左右ペアなどのグループの相対値を求める。
//   names:  グループに含まれる blendshape 名の配列（GROUPS の値）
//   戻り値: 使える blendshape の相対値の平均。1つも使えなければ null。
// 例えば左の笑顔だけがうまく取れた人は、左だけで判定される。
function groupValue(scores, calib, names) {
  const values = names.map((name) => relativeValue(scores, calib, name)).filter((v) => v !== null);
  return values.length > 0 ? mean(values) : null;
}

// グループの中に、判定に使える blendshape が1つでもあるかを調べる。
//   calib:  キャリブレーション結果（撮影途中の結果でもよい）
//   names:  blendshape 名の配列
//   戻り値: 上限と基準の差が合格ライン（minRangeFor）以上のものが1つでもあれば true。
// キャリブレーションで表情がうまく取れたかの判定（撮り直すかどうか）に使う。
function isGroupUsable(calib, names) {
  return names.some((name) => {
    const n = calib.neutral[name];
    const u = calib.upper[name];
    return n !== undefined && u !== undefined && u - n >= minRangeFor(name);
  });
}

// 現在のフレームから、肯定・否定スコアと、目が閉じ気味かどうかを計算する。
//   scores: 現在のフレームの { 名前: 値 }
//   calib:  キャリブレーション結果
//   戻り値: {
//     posScore: 肯定スコア 0〜1（笑顔の相対値）
//     negScore: 否定スコア 0〜1（眉を下げる・目を細めるの相対値を NEG_WEIGHTS で重み付けした平均）
//     blinking: 目が閉じ気味なら true（eyeBlink が基準値より BLINK_DELTA 以上高い）。
//               これが瞬きか目を細めているかは、ExpressionDetector が続いた時間で区別する
//   }
export function computeRelativeScores(scores, calib) {
  const posScore = groupValue(scores, calib, GROUPS.smile) ?? 0;

  // 使えるグループだけで重み付き平均をとる（使えないグループの重みは除いて割り直す）
  let negSum = 0;
  let weightSum = 0;
  for (const [group, weight] of Object.entries(C.NEG_WEIGHTS)) {
    const v = groupValue(scores, calib, GROUPS[group]);
    if (v !== null) {
      negSum += v * weight;
      weightSum += weight;
    }
  }
  const negScore = weightSum > 0 ? negSum / weightSum : 0;

  // 目が閉じ気味かの判定（無表情時の eyeBlink との差で見るので、目が細い人でも誤判定しにくい）
  const blink = mean(BLINK_NAMES.map((n) => scores[n] || 0));
  const neutralBlink = mean(BLINK_NAMES.map((n) => calib.neutral[n] || 0));
  const blinking = blink - neutralBlink > C.BLINK_DELTA;

  return { posScore, negScore, blinking };
}

// ---- キャリブレーション ----

// キャリブレーションの各ステップの設定。上から順に実行する。
//   key:         ステップの種類（"neutral" は基準値、それ以外は上限値を求める）
//   instruction: 画面に表示する指示
//   names:       このステップで上限値を求める blendshape 名
//   required:    この中に使えるものが1つも無ければ撮り直す blendshape 名
//   retryNotice: 撮り直す時に表示するメッセージ
const STEPS = [
  {
    key: "neutral",
    instruction: "画面中央を見て、無表情でいてください",
  },
  {
    key: "positive",
    instruction: "「関心・同意」の笑顔をつくってください",
    names: GROUPS.smile,
    required: GROUPS.smile,
    retryNotice: "笑顔がうまく取れませんでした。もう少しはっきり笑ってください",
  },
  {
    key: "negative",
    instruction: "「疑問」の表情：眉を下げてしかめっ面をつくってください",
    names: [...GROUPS.browDown, ...GROUPS.eyeSquint],
    required: GROUPS.browDown,
    retryNotice: "眉の動きがうまく取れませんでした。もう少しはっきり眉を下げてください",
  },
];

// キャリブレーション（STEPS の撮影）を進めるクラス。
// 毎フレーム update() を呼ぶと、カウントダウン → 撮影 → 次のステップ と進み、
// 全ステップが終わると結果 { neutral, upper, head } を返す。
//   neutral: 無表情時の各 blendshape の中央値（基準値）
//   upper:   作った表情から求めた上限値（positive / negative ステップの blendshape のみ）
//   head:    無表情撮影中の頭の向き { pitch, yaw } の中央値（頭向きキャリブレーションに使う）
export class Calibrator {
  // active: キャリブレーション中なら true
  constructor() {
    this.active = false;
  }

  // キャリブレーションを最初のステップから開始する（途中で呼ぶと最初からやり直し）。
  //   now: 現在時刻（performance.now() の値、ミリ秒）
  start(now) {
    this.active = true;
    this.stepIndex = 0;  // 今何番目のステップか
    this.retries = 0;    // 今のステップで撮り直した回数
    this.result = { neutral: {}, upper: {}, head: null };
    this._enterCountdown(now, null);
  }

  // キャリブレーションを途中でやめる（結果は返さない）。
  cancel() {
    this.active = false;
  }

  // カウントダウン状態に入る（各ステップの開始時と撮り直し時に呼ぶ内部用の関数）。
  //   now:    現在時刻（ミリ秒）
  //   notice: カウントダウン中に指示の上に表示する注意書き（撮り直しの理由など）。無ければ null
  _enterCountdown(now, notice) {
    this.phase = "countdown"; // "countdown"（カウントダウン中）または "capture"（撮影中）
    this.phaseStart = now;    // 今の状態に入った時刻
    this.frames = [];         // 撮影したフレームをためる配列
    this.notice = notice;
  }

  // 1フレーム分キャリブレーションを進める。カメラの新しいフレームごとに呼ぶ。
  //   frame: { scores, pitch, yaw }（顔が検出できなかったフレームは null）
  //   now:   現在時刻（ミリ秒）
  //   戻り値: { message, done }
  //     message: 画面に表示する指示・カウントダウン（空文字なら表示を変えない）
  //     done:    キャリブレーションが全部終わった時だけ結果が入る。それ以外は null
  update(frame, now) {
    if (!this.active) return { message: "", done: null };

    const step = STEPS[this.stepIndex];
    const header = `キャリブレーション ${this.stepIndex + 1}/${STEPS.length}`;
    const elapsed = now - this.phaseStart;

    // カウントダウン中: 残り秒数を表示し、時間が来たら撮影に移る
    if (this.phase === "countdown") {
      if (elapsed >= C.COUNTDOWN_MS) {
        this.phase = "capture";
        this.phaseStart = now;
      } else {
        const secs = Math.ceil((C.COUNTDOWN_MS - elapsed) / 1000);
        const notice = this.notice ? `${this.notice}\n` : "";
        return { message: `${header}\n${notice}${step.instruction}\n${secs}`, done: null };
      }
    }

    // 撮影中: フレームをためる（無表情ステップでは瞬き中のフレームを除く）
    if (frame) {
      const blink = mean(BLINK_NAMES.map((n) => frame.scores[n] || 0));
      const skip = step.key === "neutral" && blink > C.NEUTRAL_BLINK_EXCLUDE;
      if (!skip) this.frames.push(frame);
    }

    if (now - this.phaseStart < C.CAPTURE_MS) {
      return { message: `${header}\n${step.instruction}\n撮影中…`, done: null };
    }

    // 撮影時間が終わったら、このステップの値を計算する
    return this._finishStep(step, now, header);
  }

  // 撮影が終わったステップの値を計算し、次のステップに進むか撮り直すかを決める（内部用の関数）。
  //   step:   今のステップの設定（STEPS の要素）
  //   now:    現在時刻（ミリ秒）
  //   header: 画面に表示する「キャリブレーション n/3」の文字列
  //   戻り値: update() と同じ { message, done }
  // 処理内容:
  //   - フレームが少なすぎる（顔が検出できなかった）→ 同じステップを撮り直す
  //   - neutral ステップ → 各 blendshape と頭の向きの中央値を基準値として保存
  //   - positive / negative ステップ → 上限値を「基準値 + (撮影値の80パーセンタイル - 基準値) × 0.8」として保存。
  //     表情がうまく取れなかったら MAX_RETRIES 回まで撮り直す（それでもだめなら警告を出して先に進む）
  _finishStep(step, now, header) {
    if (this.frames.length < C.MIN_FRAMES) {
      this._enterCountdown(now, "顔が検出できませんでした。カメラに顔を向けてください");
      return { message: `${header}\n${this.notice}`, done: null };
    }

    if (step.key === "neutral") {
      const names = Object.keys(this.frames[0].scores);
      names.forEach((name) => {
        this.result.neutral[name] = median(this.frames.map((f) => f.scores[name] || 0));
      });
      const headFrames = this.frames.filter((f) => f.pitch !== null && f.yaw !== null);
      if (headFrames.length > 0) {
        this.result.head = {
          pitch: median(headFrames.map((f) => f.pitch)),
          yaw: median(headFrames.map((f) => f.yaw)),
        };
      }
    } else {
      step.names.forEach((name) => {
        const n = this.result.neutral[name] || 0;
        const posed = percentile(this.frames.map((f) => f.scores[name] || 0), C.POSED_PERCENTILE);
        this.result.upper[name] = n + (posed - n) * C.POSED_SCALE;
      });

      if (!isGroupUsable(this.result, step.required) && this.retries < C.MAX_RETRIES) {
        this.retries++;
        step.names.forEach((name) => { delete this.result.upper[name]; });
        this._enterCountdown(now, step.retryNotice);
        return { message: `${header}\n${this.notice}`, done: null };
      }
      if (!isGroupUsable(this.result, step.required)) {
        console.warn(`Calibration: "${step.key}" の表情が十分に取れませんでした。この表情は反応しにくくなります。`);
      }
    }

    // 次のステップへ（最後のステップなら終了して結果を返す）
    this.stepIndex++;
    this.retries = 0;
    if (this.stepIndex >= STEPS.length) {
      this.active = false;
      return { message: "", done: this.result };
    }
    this._enterCountdown(now, null);
    return { message: "", done: null };
  }
}

// ---- 判定（一瞬の表情を拾わない） ----

// 1種類の表情（肯定 or 否定）が「出ている／出ていない」を時間条件付きで判定するクラス。
// スコアが ON_THRESHOLD を ONSET_MS 続けて超えたら ON、
// OFF_THRESHOLD を RELEASE_MS 続けて下回ったら OFF にする。
// ON と OFF の閾値を変えている（ヒステリシス）ので、閾値付近で ON/OFF がちらつかない。
class TimedGate {
  constructor() {
    this.reset();
  }

  // 状態を初期化する（表情は出ていない状態に戻す）。
  //   active: 表情が出ていると判定しているなら true
  //   since:  閾値を超えた（または下回った）状態が始まった時刻。続いていなければ null
  reset() {
    this.active = false;
    this.since = null;
  }

  // 1フレーム分判定を進める。
  //   score:  このフレームのスコア（0〜1）
  //   now:    現在時刻（ミリ秒）
  //   frozen: true の間（瞬き中）は判定を止め、直前の状態のままにする
  //   戻り値: 表情が出ていると判定しているなら true
  update(score, now, frozen) {
    if (frozen) return this.active;

    if (!this.active) {
      // OFF → ON: 閾値を超えた状態が ONSET_MS 続いたら ON にする（途中で下回ったら数え直し）
      if (score >= C.ON_THRESHOLD) {
        if (this.since === null) this.since = now;
        if (now - this.since >= C.ONSET_MS) {
          this.active = true;
          this.since = null;
        }
      } else {
        this.since = null;
      }
    } else {
      // ON → OFF: 閾値を下回った状態が RELEASE_MS 続いたら OFF にする（途中で上回ったら数え直し）
      if (score <= C.OFF_THRESHOLD) {
        if (this.since === null) this.since = now;
        if (now - this.since >= C.RELEASE_MS) {
          this.active = false;
          this.since = null;
        }
      } else {
        this.since = null;
      }
    }
    return this.active;
  }
}

// キャリブレーション結果を使って、毎フレームの表情（肯定／否定／なし）を判定するクラス。
// 肯定と否定それぞれに TimedGate を持ち、両方出ている場合はスコアの大きい方を採用する。
export class ExpressionDetector {
  constructor() {
    this.posGate = new TimedGate(); // 肯定（笑顔）の判定
    this.negGate = new TimedGate(); // 否定（眉を下げる）の判定
    this.eyesClosedSince = null;    // 目が閉じ気味になった時刻（閉じ気味でなければ null）
  }

  // 判定状態を初期化する（キャリブレーションをやり直した時に呼ぶ）。
  reset() {
    this.posGate.reset();
    this.negGate.reset();
    this.eyesClosedSince = null;
  }

  // 1フレーム分の表情を判定する。カメラの新しいフレームごとに呼ぶ。
  //   scores: 現在のフレームの { 名前: 値 }
  //   calib:  キャリブレーション結果
  //   now:    現在時刻（ミリ秒）
  //   戻り値: {
  //     state:     "positive" / "negative" / "none"（カーソルの色を決める）
  //     intensity: 0〜1（採用した表情のスコア。カーソルの色の濃さに使う）
  //     posScore, negScore:   肯定・否定スコア（ゲージ表示用）
  //     posActive, negActive: それぞれの表情が出ていると判定されているか
  //     blinking:  瞬き中か（目が閉じ気味になってから BLINK_MAX_MS 未満の間だけ true）
  //   }
  update(scores, calib, now) {
    const { posScore, negScore, blinking: eyesClosed } = computeRelativeScores(scores, calib);

    // 目が閉じ気味になってからの時間を測り、短い間だけ「瞬き」とみなす。
    // 長く続く場合は目を細めている（しかめっ面）と考えて、否定の判定を止めない
    if (eyesClosed) {
      if (this.eyesClosedSince === null) this.eyesClosedSince = now;
    } else {
      this.eyesClosedSince = null;
    }
    const blinking = eyesClosed && now - this.eyesClosedSince < C.BLINK_MAX_MS;

    // 肯定は常に判定、否定は瞬き中だけ判定を止める
    const posActive = this.posGate.update(posScore, now, false);
    const negActive = this.negGate.update(negScore, now, blinking);

    let state = "none";
    if (posActive && negActive) {
      state = posScore >= negScore ? "positive" : "negative";
    } else if (posActive) {
      state = "positive";
    } else if (negActive) {
      state = "negative";
    }

    const intensity = state === "positive" ? posScore : state === "negative" ? negScore : 0;

    return { state, intensity, posScore, negScore, posActive, negActive, blinking };
  }
}
