import { describe, it, expect } from "vitest";
import { isSupportedCameraType, capabilitiesFor } from "./capability-map.js";

describe("isSupportedCameraType", () => {
  it.each(["NOC", "NOC2", "NPC"])("supports %s", (type) => {
    expect(isSupportedCameraType(type)).toBe(true);
  });

  it.each(["NDB", "NACamera", "NAMain", "toString"])("does not support %s", (type) => {
    expect(isSupportedCameraType(type)).toBe(false);
  });
});

describe("capabilitiesFor", () => {
  it("gives the Presence its floodlight and live view, and no siren (refused live with a 400)", () => {
    expect(capabilitiesFor("NOC")).toMatchObject({ hasFloodlight: true, hasSiren: false, hasHls: true });
  });

  it("gives the Outdoor Camera Original a floodlight, without live view", () => {
    expect(capabilitiesFor("NOC2")).toMatchObject({ hasFloodlight: true, hasSiren: false, hasHls: false });
  });

  it.each(["NPC", "NDB"])("gives %s none of them", (type) => {
    expect(capabilitiesFor(type)).toMatchObject({ hasFloodlight: false, hasSiren: false, hasHls: false });
  });
});
