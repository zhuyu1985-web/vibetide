"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Pure helper: how many characters of `text` should be revealed at time `now`,
 * given the typewriter started at `startedAt` with speed `charsPerSec`.
 *
 * - Returns 0 when text is empty.
 * - Returns full text length when `charsPerSec <= 0` (animation disabled).
 * - Clamps to `text.length`.
 */
export function nextRevealLength(
  text: string,
  startedAt: number,
  charsPerSec: number,
  now: number,
): number {
  if (!text) return 0;
  if (charsPerSec <= 0) return text.length;
  const elapsedSec = Math.max(0, (now - startedAt) / 1000);
  const wanted = Math.floor(elapsedSec * charsPerSec);
  return Math.min(text.length, wanted);
}

/** 正在进行的这次播放：针对哪个 key、播的是哪段文本、已经显示到第几个字。 */
interface PlayState {
  key: string;
  text: string;
  length: number;
}

/**
 * Typewriter hook that reveals `text` character-by-character.
 *
 * 注意（dedup 行为，请如实理解）：
 * `playedKeys` 是这个 hook 实例自己的 state，作用域 = 当前组件的当前 mount。
 * - 同一次 mount 里，相同 `replayKey` 再次出现（StrictMode 双触发 / 父组件 re-render
 *   导致 props 不变地复用同一 hook 实例）不会重放——直接整段显示。
 * - 一旦组件真正 unmount → remount（例如切换聊天对象后切回来），state 会重建，
 *   该 mount 内已"播完"的步骤会再次从头打字。
 *
 * 跨 mount 的全局 dedup 需要把已播 key 提到 Context / Module 级 state，
 * 不在这个 hook 的职责范围内。Pass `null` to opt out of animation entirely.
 *
 * 实现约定：渲染期间不读时钟、不读写 ref，也不在 effect 里同步调用 setState。
 * 开始时刻只在 effect 里取一次并存在 ref 里，进度由 requestAnimationFrame 回调写进 state。
 */
export function useTypewriter(
  text: string,
  charsPerSec: number,
  replayKey: string | null,
): string {
  // 这次 mount 里已经播完打字动画的 key
  const [playedKeys, setPlayedKeys] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const [play, setPlay] = useState<PlayState | null>(null);
  // 下面两个 ref 只在 effect 里读写：开始播放的时刻，以及它对应的 key
  const startedAtRef = useRef<number | null>(null);
  const startedForKeyRef = useRef<string | null>(null);

  const alreadyPlayed = replayKey !== null && playedKeys.has(replayKey);
  const shouldAnimate =
    replayKey !== null && !alreadyPlayed && charsPerSec > 0 && text.length > 0;

  useEffect(() => {
    if (!shouldAnimate) return;

    // 换了 key 就从现在开始计时；同一个 key 期间 text / 速度变了，沿用最初的开始时刻。
    let startedAt = startedAtRef.current;
    if (startedForKeyRef.current !== replayKey || startedAt === null) {
      startedForKeyRef.current = replayKey;
      startedAt = performance.now();
      startedAtRef.current = startedAt;
    }
    let raf = 0;
    let cancelled = false;
    // 渲染节流：上一个回调已经提交过的 length，相同就不再触发 React render
    let lastLen = -1;

    const tick = () => {
      if (cancelled) return;
      const len = nextRevealLength(text, startedAt, charsPerSec, performance.now());
      if (len !== lastLen) {
        lastLen = len;
        setPlay({ key: replayKey, text, length: len });
      }
      if (len < text.length) {
        raf = requestAnimationFrame(tick);
      } else if (replayKey !== null) {
        setPlayedKeys((prev) => new Set([...prev, replayKey]));
      }
    };

    raf = requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      if (raf) cancelAnimationFrame(raf);
    };
  }, [text, charsPerSec, replayKey, shouldAnimate]);

  if (!shouldAnimate) return text;
  // 动画进行中：显示到上一次回调推进到的字数；这个 key 还一帧都没播过时显示空串
  if (play && play.key === replayKey) return play.text.slice(0, play.length);
  return "";
}
