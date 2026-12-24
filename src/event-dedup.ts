/**
 * Event de-duplication (spec 001) — the plugin polls `api/getevents` since
 * webhooks aren't usable (dev VM is LAN-only), so every poll re-fetches a
 * window of events and must diff against what's already been emitted as
 * `camera_detection` updates.
 */

export interface NetatmoEvent {
  id: string;
  type: string;
  time: number;
}

/**
 * Returns the events not present in `seenIds`, oldest first — callers
 * should emit them in this order and fold each id into their "seen" set
 * incrementally, so a crash mid-batch doesn't replay already-emitted
 * events on the next poll.
 */
export function newEvents<T extends NetatmoEvent>(
  events: readonly T[],
  seenIds: ReadonlySet<string>,
): T[] {
  return events.filter((e) => !seenIds.has(e.id)).sort((a, b) => a.time - b.time);
}

/** Types Netatmo gives a detection, as opposed to a connection or SD card event. */
const DETECTION_TYPES = new Set(["human", "person", "animal", "vehicle", "movement"]);

export interface NetatmoTopEvent extends NetatmoEvent {
  /** The camera that made the event. */
  module_id?: string;
  subevents?: NetatmoEvent[];
}

/**
 * The detections one camera made, out of the events of the whole home
 * (spec 002, R10). The outdoor models group them as subevents; an indoor event
 * carries its own type (spec 002, R7).
 */
export function detectionsOf(events: readonly NetatmoTopEvent[], moduleId: string): NetatmoEvent[] {
  return events.flatMap((e) => {
    if (e.module_id !== moduleId) return [];
    if (e.subevents?.length) return e.subevents.map(({ id, type, time }) => ({ id, type, time }));
    return DETECTION_TYPES.has(e.type) ? [{ id: e.id, type: e.type, time: e.time }] : [];
  });
}
