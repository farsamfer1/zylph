/**
 * Output device helpers. Plain objects, no DOM: the helper
 * takes a structural `MediaDeviceInfo` subset so this suite runs in Vitest's Node env.
 */
import { describe, expect, it } from "vitest";
import {
  SYSTEM_DEFAULT_DEVICE_ID,
  listOutputDevices,
  resolveSavedDeviceId,
} from "../../../src/renderer/audio/devices";

interface FakeMediaDeviceInfo {
  deviceId: string;
  kind: string;
  label: string;
}

const output = (deviceId: string, label: string): FakeMediaDeviceInfo => ({
  deviceId,
  kind: "audiooutput",
  label,
});

describe("SYSTEM_DEFAULT_DEVICE_ID", () => {
  it("is the literal the select's System default option uses", () => {
    expect(SYSTEM_DEFAULT_DEVICE_ID).toBe("default");
  });
});

describe("listOutputDevices", () => {
  it("keeps only audio outputs that have a device id", () => {
    const devices: FakeMediaDeviceInfo[] = [
      output("speakers", "Speakers"),
      { deviceId: "mic", kind: "audioinput", label: "Microphone" },
      { deviceId: "camera", kind: "videoinput", label: "Camera" },
      output("", "No id"),
    ];
    expect(listOutputDevices(devices, null)).toEqual([
      { deviceId: "speakers", label: "Speakers" },
    ]);
  });

  it("never repeats the platform's default alias", () => {
    // Chromium lists a pseudo-output with id "default"; the select owns that row.
    const devices = [output("default", "System default"), output("headphones", "Headphones")];
    expect(listOutputDevices(devices, null)).toEqual([
      { deviceId: "headphones", label: "Headphones" },
    ]);
  });

  it("dedupes a device reported twice and prefers the labelled report", () => {
    const devices = [output("speakers", ""), output("speakers", "Speakers")];
    expect(listOutputDevices(devices, null)).toEqual([{ deviceId: "speakers", label: "Speakers" }]);
  });

  it("keeps first-appearance order and falls back to Output N for hidden labels", () => {
    const devices = [
      output("a", ""),
      output("b", "Desk speakers"),
      output("c", "   "),
      output("a", ""),
    ];
    // Chromium hides labels until permission exists; numbers are 1-based list positions.
    expect(listOutputDevices(devices, null)).toEqual([
      { deviceId: "a", label: "Output 1" },
      { deviceId: "b", label: "Desk speakers" },
      { deviceId: "c", label: "Output 3" },
    ]);
  });

  it("lets the selected report name a device that appears twice with two labels", () => {
    const devices = [output("speakers", "Old name"), output("speakers", "New name")];
    expect(listOutputDevices(devices, "speakers")).toEqual([
      { deviceId: "speakers", label: "New name" },
    ]);
  });

  it("ignores a selection that is not in the list", () => {
    expect(listOutputDevices([output("speakers", "")], "unplugged")).toEqual([
      { deviceId: "speakers", label: "Output 1" },
    ]);
  });

  it("returns an empty list when there is nothing to list", () => {
    expect(listOutputDevices([], "speakers")).toEqual([]);
  });
});

describe("resolveSavedDeviceId", () => {
  const listed = [{ deviceId: "speakers", label: "Speakers" }];

  it("keeps a saved id that is still enumerated", () => {
    expect(resolveSavedDeviceId("speakers", listed)).toBe("speakers");
  });

  it("drops an unplugged id so the player falls back to the system default", () => {
    expect(resolveSavedDeviceId("headphones", listed)).toBeNull();
    expect(resolveSavedDeviceId("headphones", [])).toBeNull();
  });

  it("accepts the system default id", () => {
    expect(resolveSavedDeviceId(SYSTEM_DEFAULT_DEVICE_ID, listed)).toBe(SYSTEM_DEFAULT_DEVICE_ID);
  });

  it("treats a missing preference as the system default", () => {
    expect(resolveSavedDeviceId(null, listed)).toBeNull();
    expect(resolveSavedDeviceId("", listed)).toBeNull();
  });
});
