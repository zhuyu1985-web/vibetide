"use client";

import { useSyncExternalStore } from "react";

function unsubscribe(): void {}
function subscribe(): () => void {
  // 水合完成之后这个值不会再变，所以不需要监听任何通知。
  return unsubscribe;
}

/**
 * 组件是否已经在浏览器里完成水合。
 *
 * 服务端渲染和水合的那一次渲染返回 false，水合完成之后的渲染返回 true。
 * 替代 `useState(false)` + `useEffect(() => setMounted(true), [])` 这种写法：
 * 那种写法要在 effect 里同步调用 setState，会被 react-hooks/set-state-in-effect 报错。
 */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
}
