/**
 * Device type to capability mapping (specs 001 and 002).
 */

export interface CameraCapabilities {
  hasFloodlight: boolean;
  hasSiren: boolean;
  /**
   * Live view over HLS, and media served on the LAN. The newer models stream
   * in WebRTC only, and answer a local ping without serving their snapshot.
   */
  hasHls: boolean;
  /** The detections Netatmo announces for this model, in its own words. */
  detects: readonly string[];
}

const OUTDOOR = ["human", "animal", "vehicle"];
const INDOOR = ["human", "animal"];

const CAPABILITIES: Record<string, CameraCapabilities> = {
  // Presence. hasSiren confirmed FALSE live (2026-08-04): Netatmo's setstate
  // rejects `siren_status` on a real Presence with a 400, "should NOT have
  // additional properties ['siren_status']". pyatmo applies its SirenMixin to
  // NOC generically; trust the live API response over the library.
  NOC: { hasFloodlight: true, hasSiren: false, hasHls: true, detects: OUTDOOR },
  // Outdoor Camera Original. Its siren order was never tried (spec 002).
  NOC2: { hasFloodlight: true, hasSiren: false, hasHls: false, detects: OUTDOOR },
  // Indoor Camera Advance.
  NPC: { hasFloodlight: false, hasSiren: false, hasHls: false, detects: INDOOR },
};

/** Camera module types this plugin discovers and binds as Sowel devices. */
export function isSupportedCameraType(type: string): boolean {
  return Object.hasOwn(CAPABILITIES, type);
}

export function capabilitiesFor(type: string): CameraCapabilities {
  return isSupportedCameraType(type)
    ? CAPABILITIES[type]
    : { hasFloodlight: false, hasSiren: false, hasHls: false, detects: [] };
}
