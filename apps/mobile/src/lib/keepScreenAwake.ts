import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";

/** Returns the function that lets the screen sleep again. */
export function keepScreenAwake(tag: string): () => void {
  const activation = activateKeepAwakeAsync(tag);
  void activation.catch(() => {});
  // Release after activation settles, even if the work ends immediately.
  return () => void activation.then(() => deactivateKeepAwake(tag)).catch(() => {});
}
