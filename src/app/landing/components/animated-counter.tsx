"use client";

import { useEffect, useRef, useState } from "react";
import {
  motion,
  useMotionValue,
  useTransform,
  useInView,
  animate,
} from "framer-motion";
import { cn } from "@/lib/utils";

interface AnimatedCounterProps {
  value: number;
  suffix?: string;
  duration?: number;
  className?: string;
}

function MotionNumber({
  value,
  duration,
}: {
  value: number;
  duration: number;
}) {
  const motionValue = useMotionValue(0);
  const rounded = useTransform(motionValue, (latest) =>
    Math.round(latest).toLocaleString()
  );
  const [displayValue, setDisplayValue] = useState("0");

  useEffect(() => {
    // Reset to 0 before animating
    motionValue.set(0);
    const controls = animate(motionValue, value, {
      duration,
      ease: "easeOut",
    });

    const unsubscribe = rounded.on("change", (latest) => {
      setDisplayValue(latest);
    });

    return () => {
      controls.stop();
      unsubscribe();
    };
  }, [motionValue, rounded, value, duration]);

  return <span>{displayValue}</span>;
}

export function AnimatedCounter({
  value,
  suffix,
  duration = 2,
  className,
}: AnimatedCounterProps) {
  const ref = useRef<HTMLSpanElement>(null);
  const isInView = useInView(ref, { once: false, margin: "-50px" });
  // 每次进入视口都把 key 加一，数字和后缀因此重新挂载，动画从头播放。
  // 在渲染期间比较这次的 isInView 和上一次的，变了才改 key。
  const [viewState, setViewState] = useState({ wasInView: false, key: 0 });
  if (isInView !== viewState.wasInView) {
    setViewState({
      wasInView: isInView,
      key: isInView ? viewState.key + 1 : viewState.key,
    });
  }
  const animationKey = viewState.key;

  return (
    <span ref={ref} className={cn("inline-flex items-baseline", className)}>
      {isInView ? (
        <MotionNumber key={animationKey} value={value} duration={duration} />
      ) : (
        <span>0</span>
      )}
      {suffix && (
        <motion.span
          key={`suffix-${animationKey}`}
          initial={{ opacity: 0, scale: 0 }}
          animate={
            isInView
              ? { opacity: 1, scale: 1 }
              : { opacity: 0, scale: 0 }
          }
          transition={{
            delay: duration,
            duration: 0.3,
            type: "spring",
            stiffness: 300,
            damping: 15,
          }}
          className="ml-0.5"
        >
          {suffix}
        </motion.span>
      )}
    </span>
  );
}
