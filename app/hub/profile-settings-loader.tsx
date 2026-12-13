"use client";

import { lazy, Suspense, type ComponentProps } from "react";

const ProfileSettings = lazy(() => import("./profile-settings").then(module => ({ default: module.ProfileSettings })));

const SpeakingSettings = lazy(() => import("./speaking-settings").then(module => ({ default: module.SpeakingSettings })));

export function LazyProfileSettings(props: ComponentProps<typeof ProfileSettings>) {
  return <Suspense fallback={<p role="status">Đang mở cài đặt…</p>}><ProfileSettings {...props} /></Suspense>;
}

export function LazySpeakingSettings(props: ComponentProps<typeof SpeakingSettings>) {
  return <Suspense fallback={<p role="status">Đang mở cài đặt Bài Nói…</p>}><SpeakingSettings {...props} /></Suspense>;
}
