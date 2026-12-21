"use client";

import { useSyncExternalStore } from "react";

function subscribe(query: string, onChange: () => void): () => void {
  const mql = window.matchMedia(query);
  mql.addEventListener("change", onChange);
  return () => mql.removeEventListener("change", onChange);
}

/**
 * 一条 CSS 媒体查询当前是否成立；结果变化时组件会重新渲染。
 *
 * `serverFallback` 是服务端渲染和水合那一次渲染用的值，要和改动之前的首屏保持一致，
 * 否则水合时客户端和服务端的输出对不上。例如落地页的光标光晕原来首屏按“触屏设备”
 * 处理（不渲染），就传 true。
 */
export function useMediaQuery(query: string, serverFallback: boolean): boolean {
  return useSyncExternalStore(
    (onChange) => subscribe(query, onChange),
    () => window.matchMedia(query).matches,
    () => serverFallback,
  );
}
