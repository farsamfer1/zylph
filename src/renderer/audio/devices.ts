/**
 * Audio output device helpers: naming the devices the OS
 * exposes and resolving the one saved in playback preferences.
 *
 * Pure functions over `MediaDeviceInfo`-shaped objects — no Web Audio, no DOM APIs, no
 * Electron — so Preferences and unit tests can use them without an audio context. The list
 * is only a *view* of `navigator.mediaDevices.enumerateDevices()`; applying a device is the
 * engine's job (`PlaybackEngine.setOutputDevice` -> `PlaybackBackend.setSink`).
 */

/** The select's sentinel for "whatever the operating system is using"; not a hardware id. */
export const SYSTEM_DEFAULT_DEVICE_ID = "default";

/** A device row for the Preferences select. */
export interface OutputDevice {
  deviceId: string;
  label: string;
}

/**
 * The subset of `MediaDeviceInfo` these helpers read. Structural so a Vitest test can pass
 * plain objects in Node (no DOM lib at runtime) and the UI can pass `enumerateDevices()`
 * results as they are. `kind` stays a string for the same reason.
 */
export interface MediaDeviceInfoLike {
  deviceId: string;
  kind: string;
  label: string;
}

/**
 * Turns an `enumerateDevices()` result into the rows of an output-device select.
 *
 * - Only `audiooutput` devices with a non-empty `deviceId` are listed.
 * - Chromium exposes a pseudo-output with the id `default`; it is dropped because the select
 *   always carries its own "System default" row (otherwise the option appears twice).
 * - A device can be reported more than once around a permission change; rows are deduped by
 *   `deviceId`. Chromium hides labels until media permission exists, so an entry is labelled
 *   `Output N` (1-based position in the result) when its label is still empty.
 * - `selectedId` is the id the select currently shows. It only settles which copy of a
 *   duplicated device supplies the label, so the current choice cannot flicker between two
 *   names while the device list is being refreshed.
 */
export function listOutputDevices(
  devices: readonly MediaDeviceInfoLike[],
  selectedId: string | null,
): OutputDevice[] {
  const labels = new Map<string, string>();
  for (const device of devices) {
    if (device.kind !== "audiooutput") continue;
    const deviceId = device.deviceId.trim();
    if (deviceId === "" || deviceId === SYSTEM_DEFAULT_DEVICE_ID) continue;
    const label = device.label.trim();
    const kept = labels.get(deviceId);
    if (kept === undefined) {
      labels.set(deviceId, label);
    } else if (label !== "" && (kept === "" || deviceId === selectedId)) {
      labels.set(deviceId, label);
    }
  }
  return [...labels].map(([deviceId, label], index) => ({
    deviceId,
    label: label === "" ? `Output ${index + 1}` : label,
  }));
}

/**
 * The saved preference is only honoured while it still exists: a device can be unplugged
 * between sessions, and falling back to the system default is better than leaving the
 * player pointing at an id the backend cannot open. `SYSTEM_DEFAULT_DEVICE_ID` is always
 * accepted (it is a valid select value even though it never appears in the live list).
 */
export function resolveSavedDeviceId(saved: string | null, devices: OutputDevice[]): string | null {
  if (saved === null || saved === "") return null;
  if (saved === SYSTEM_DEFAULT_DEVICE_ID) return saved;
  return devices.some((device) => device.deviceId === saved) ? saved : null;
}
