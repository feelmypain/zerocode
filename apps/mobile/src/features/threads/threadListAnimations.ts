import { Easing, FadeIn, FadeOut, LinearTransition, ReduceMotion } from "react-native-reanimated";

const DRAWER_EASING = Easing.bezier(0.32, 0.72, 0, 1);

export const SUPER_PROJECT_DISCLOSURE_DURATION_MS = 220;

export const SUPER_PROJECT_CHEVRON_TIMING = {
  duration: SUPER_PROJECT_DISCLOSURE_DURATION_MS,
  easing: DRAWER_EASING,
  reduceMotion: ReduceMotion.System,
} as const;

export const THREAD_LIST_ROW_LAYOUT = LinearTransition.duration(
  SUPER_PROJECT_DISCLOSURE_DURATION_MS,
)
  .easing(DRAWER_EASING)
  .reduceMotion(ReduceMotion.System);

export const SUPER_PROJECT_DISCLOSURE_LAYOUT = LinearTransition.duration(
  SUPER_PROJECT_DISCLOSURE_DURATION_MS,
)
  .easing(DRAWER_EASING)
  .reduceMotion(ReduceMotion.System);

export const SUPER_PROJECT_DISCLOSURE_ENTER = FadeIn.duration(180)
  .easing(DRAWER_EASING)
  .reduceMotion(ReduceMotion.System);

export const SUPER_PROJECT_DISCLOSURE_EXIT = FadeOut.duration(130)
  .easing(DRAWER_EASING)
  .reduceMotion(ReduceMotion.System);
