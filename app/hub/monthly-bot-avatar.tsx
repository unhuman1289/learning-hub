"use client";

import { useEffect, useRef, type RefObject } from "react";

export function MonthlyBotAvatar({
  month,
  portraitUrl,
  level,
}: {
  month: string;
  portraitUrl: string;
  level: RefObject<number>;
}) {
  const faceRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (!faceRef.current || !window.IntersectionObserver) return;
    const face = faceRef.current;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    type AttachSprite = typeof import("./monthly-bot-scene").attachSprite;
    let assets:
      { attachSprite: AttachSprite; portrait: HTMLImageElement } | undefined;
    let rig: ReturnType<AttachSprite> | undefined;
    let loading = false;
    let visible = false;
    let disposed = false;
    let failed = false;
    let frame = 0;
    let last = 0;
    let time = 0;

    function stop() {
      cancelAnimationFrame(frame);
      frame = 0;
      last = 0;
    }

    function fallback() {
      failed = true;
      stop();
      delete face.dataset.ready;
      rig?.dispose();
      rig = undefined;
    }

    function render(now: number) {
      frame = 0;
      if (!rig) return;
      const elapsed = last ? now - last : 0;
      if (!last || elapsed >= 32) {
        time += Math.min(elapsed, 50) / 1000;
        last = now;
        const amplitude = level.current;
        const jaw = Math.min(1, (amplitude * 5.2) ** 0.72);
        try {
          // Alternate blink intervals to keep the motion from repeating in lockstep.
          const blinkTime = time % 12.6;
          const blink = Math.max(
            0,
            1 -
              Math.min(
                Math.abs(blinkTime - 2.4),
                Math.abs(blinkTime - 7.1),
                Math.abs(blinkTime - 10.3),
              ) /
                0.12,
          );
          const drawn = rig.draw({
            jaw,
            blink,
            tilt: Math.sin(time * 0.72) * 0.55,
            x: Math.sin(time * 0.68) * 3.2,
            y: 0.8 * Math.sin(time * 0.81) + jaw * 1.5,
          });
          if (!drawn) {
            fallback();
            return;
          }
          if (!face.dataset.ready) face.dataset.ready = "true";
        } catch {
          fallback();
          return;
        }
      }
      frame = requestAnimationFrame(render);
    }

    function sync() {
      if (disposed || failed) return;
      if (!visible || document.hidden || motion.matches) {
        stop();
        if (motion.matches) delete face.dataset.ready;
        return;
      }
      if (!assets) {
        if (loading) return;
        loading = true;
        const portrait = new Image();
        portrait.src = portraitUrl;
        void Promise.all([
          import("./monthly-bot-scene"),
          portrait.decode(),
        ]).then(
          ([module]) => {
            if (disposed) return;
            assets = { attachSprite: module.attachSprite, portrait };
            sync();
          },
          () => {
            if (!disposed) fallback();
          },
        );
        return;
      }
      try {
        rig ??= assets.attachSprite({ portrait: assets.portrait, face, month });
        if (!frame) frame = requestAnimationFrame(render);
      } catch {
        fallback();
      }
    }

    const intersection = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      sync();
    });
    intersection.observe(face);
    face.addEventListener("webglcontextlost", fallback);
    document.addEventListener("visibilitychange", sync);
    motion.addEventListener("change", sync);
    return () => {
      disposed = true;
      intersection.disconnect();
      face.removeEventListener("webglcontextlost", fallback);
      document.removeEventListener("visibilitychange", sync);
      motion.removeEventListener("change", sync);
      stop();
      rig?.dispose();
    };
  }, [level, month, portraitUrl]);

  return (
    <canvas aria-hidden="true" ref={faceRef} className="speaking-avatar" />
  );
}
