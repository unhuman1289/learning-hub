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
    type Scene = typeof import("./monthly-bot-scene");
    let assets:
      { scene: Scene; portrait: HTMLImageElement } | undefined;
    let rig: ReturnType<Scene["attachSprite"]> | undefined;
    let loading = false;
    let visible = false;
    let disposed = false;
    let failed = false;
    let frame = 0;
    let last = 0;
    const origin = performance.now();
    let speechStarted: number | null = null;
    let lastVoice = 0;

    function stop() {
      cancelAnimationFrame(frame);
      frame = 0;
      last = 0;
      speechStarted = null;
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
      if (!rig || !assets) return;
      const elapsed = last ? now - last : 0;
      if (!last || elapsed >= 32) {
        last = now;
        const amplitude = level.current;
        const jaw = Math.min(1, (amplitude * 5.2) ** 0.72);
        if (amplitude > 0) {
          speechStarted ??= now;
          lastVoice = now;
        } else if (now - lastVoice >= 350) speechStarted = null;
        const speechTime = speechStarted === null ? 0 : (now - speechStarted) / 1000;
        try {
          const drawn = rig.draw(assets.scene.pose(speechTime, Math.max(0, now - origin) / 1000, jaw));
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
            assets = { scene: module, portrait };
            sync();
          },
          () => {
            if (!disposed) fallback();
          },
        );
        return;
      }
      try {
        rig ??= assets.scene.attachSprite({ portrait: assets.portrait, face, month });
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
