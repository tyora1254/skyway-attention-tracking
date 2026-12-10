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

const C = EXPRESSION_CONFIG;

const GROUPS = {
  smile: ["mouthSmileLeft", "mouthSmileRight"],
  browDown: ["browDownLeft", "browDownRight"],
  eyeSquint: ["eyeSquintLeft", "eyeSquintRight"],
};
const BLINK_NAMES = ["eyeBlinkLeft", "eyeBlinkRight"];

// ---- 小さな計算用の関数 ----
function mean(values) {
  if (values.length === 0) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))));
  return sorted[idx];
}

function median(values) {
  return percentile(values, 0.5);
}

function clamp01(x) {
  return Math.max(0, Math.min(1, x));
}

// MediaPipe の categories 配列を { 名前: 値 } に変換する
export function toScoreMap(categories) {
  const scores = {};
  categories.forEach((cat) => { scores[cat.categoryName] = cat.score; });
  return scores;
}

// ---- 相対値の計算 ----

// blendshape ごとの合格ライン（個別指定が無ければ MIN_RANGE）
function minRangeFor(name) {
  return C.MIN_RANGE_BY_NAME[name] ?? C.MIN_RANGE;
}

// 1つの blendshape の相対値。上限が無い・幅が狭すぎる場合は null（使わない）
function relativeValue(scores, calib, name) {
  const n = calib.neutral[name];
  const u = calib.upper[name];
  if (n === undefined || u === undefined) return null;
  const range = u - n;
  if (range < minRangeFor(name)) return null;
  return clamp01(((scores[name] || 0) - n) / range);
}

// 左右ペアなどのグループの相対値（使える blendshape の平均）。使えるものが無ければ null
function groupValue(scores, calib, names) {
  const values = names.map((name) => relativeValue(scores, calib, name)).filter((v) => v !== null);
  return values.length > 0 ? mean(values) : null;
}

// グループの中に使える blendshape が1つでもあるか
function isGroupUsable(calib, names) {
  return names.some((name) => {
    const n = calib.neutral[name];
    const u = calib.upper[name];
    return n !== undefined && u !== undefined && u - n >= minRangeFor(name);
  });
}

// 肯定・否定スコアと、判定を止める条件（瞬き）を計算する
export function computeRelativeScores(scores, calib) {
  const posScore = groupValue(scores, calib, GROUPS.smile) ?? 0;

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

  const blink = mean(BLINK_NAMES.map((n) => scores[n] || 0));
  const neutralBlink = mean(BLINK_NAMES.map((n) => calib.neutral[n] || 0));
  const blinking = blink - neutralBlink > C.BLINK_DELTA;

  return { posScore, negScore, blinking };
}

// ---- キャリブレーション ----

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

export class Calibrator {
  constructor() {
    this.active = false;
  }

  start(now) {
    this.active = true;
    this.stepIndex = 0;
    this.retries = 0;
    this.result = { neutral: {}, upper: {}, head: null };
    this._enterCountdown(now, null);
  }

  cancel() {
    this.active = false;
  }

  _enterCountdown(now, notice) {
    this.phase = "countdown";
    this.phaseStart = now;
    this.frames = [];
    this.notice = notice;
  }

  // frame: { scores, pitch, yaw }（顔が検出できなかったフレームは null）
  // 戻り値: { message, done }（done はキャリブレーション完了時のみ結果が入る）
  update(frame, now) {
    if (!this.active) return { message: "", done: null };

    const step = STEPS[this.stepIndex];
    const header = `キャリブレーション ${this.stepIndex + 1}/${STEPS.length}`;
    const elapsed = now - this.phaseStart;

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

    // 撮影中
    if (frame) {
      const blink = mean(BLINK_NAMES.map((n) => frame.scores[n] || 0));
      const skip = step.key === "neutral" && blink > C.NEUTRAL_BLINK_EXCLUDE;
      if (!skip) this.frames.push(frame);
    }

    if (now - this.phaseStart < C.CAPTURE_MS) {
      return { message: `${header}\n${step.instruction}\n撮影中…`, done: null };
    }

    return this._finishStep(step, now, header);
  }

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

    // 次のステップへ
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

// スコアが一定時間閾値を超え続けたら ON、一定時間下回り続けたら OFF にする
class TimedGate {
  constructor() {
    this.reset();
  }

  reset() {
    this.active = false;
    this.since = null;
  }

  // frozen が true の間（瞬き中）は状態を変えない
  update(score, now, frozen) {
    if (frozen) return this.active;

    if (!this.active) {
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

export class ExpressionDetector {
  constructor() {
    this.posGate = new TimedGate();
    this.negGate = new TimedGate();
    this.eyesClosedSince = null;
  }

  reset() {
    this.posGate.reset();
    this.negGate.reset();
    this.eyesClosedSince = null;
  }

  // 戻り値の state は "positive" / "negative" / "none"、intensity は 0〜1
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
