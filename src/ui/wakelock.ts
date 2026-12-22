/** The part of the Screen Wake Lock API used here. */
interface Sentinel {
  released: boolean;
  release(): Promise<void>;
}
export interface WakeLockSource {
  request(type: "screen"): Promise<Sentinel>;
}
/** With nobody touching the screen this long, the device may sleep again. */
export const WAKE_IDLE_MS = 15 * 60_000;

/**
 * Keeps the screen on while a group talks over a puzzle. Unsupported browsers
 * and refusals (e.g. low battery) simply keep the device's own setting.
 */
export function createWakeLock(source: WakeLockSource | undefined) {
  let wanted = false;
  let held: Sentinel | null = null;
  let pending = false;
  const drop = (lock: Sentinel) => void lock.release().catch(() => {});
  return {
    /** Safe to call on every tick: only a change of `on` does anything. */
    set(on: boolean) {
      if (on === wanted) return;
      wanted = on;
      if (!on) {
        if (held) drop(held);
        held = null;
        return;
      }
      if (!source || pending) return;
      pending = true;
      source
        .request("screen")
        .then((lock) => {
          // Paused while the browser was still answering.
          if (wanted) held = lock;
          else drop(lock);
        })
        .catch(() => {})
        .finally(() => {
          pending = false;
        });
    },
  };
}
