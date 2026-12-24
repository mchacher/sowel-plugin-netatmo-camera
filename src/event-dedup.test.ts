import { describe, it, expect } from "vitest";
import { detectionsOf, newEvents } from "./event-dedup.js";

describe("newEvents", () => {
  it("returns everything when nothing has been seen yet", () => {
    const events = [
      { id: "a", type: "person", time: 100 },
      { id: "b", type: "movement", time: 200 },
    ];
    expect(newEvents(events, new Set())).toEqual(events);
  });

  it("filters out already-seen event ids", () => {
    const events = [
      { id: "a", type: "person", time: 100 },
      { id: "b", type: "movement", time: 200 },
    ];
    expect(newEvents(events, new Set(["a"]))).toEqual([events[1]]);
  });

  it("returns nothing new when everything has already been seen", () => {
    const events = [{ id: "a", type: "person", time: 100 }];
    expect(newEvents(events, new Set(["a"]))).toEqual([]);
  });

  it("sorts new events oldest-first regardless of input order", () => {
    const events = [
      { id: "b", type: "movement", time: 200 },
      { id: "a", type: "person", time: 100 },
      { id: "c", type: "animal", time: 300 },
    ];
    expect(newEvents(events, new Set()).map((e) => e.id)).toEqual(["a", "b", "c"]);
  });

  it("handles an empty events list", () => {
    expect(newEvents([], new Set(["a"]))).toEqual([]);
  });
});

describe("detectionsOf", () => {
  it("reads the subevents of an outdoor event, not the event itself", () => {
    const events = [
      { id: "top", type: "outdoor", time: 9, module_id: "cam", subevents: [{ id: "a", type: "human", time: 10 }] },
    ];
    expect(detectionsOf(events, "cam")).toEqual([{ id: "a", type: "human", time: 10 }]);
  });

  it("reads an indoor event that carries its own type", () => {
    expect(detectionsOf([{ id: "b", type: "movement", time: 11, module_id: "cam" }], "cam")).toEqual([
      { id: "b", type: "movement", time: 11 },
    ]);
  });

  it("leaves out what is not a detection", () => {
    expect(detectionsOf([{ id: "c", type: "disconnection", time: 12, module_id: "cam", subevents: [] }], "cam")).toEqual([]);
  });

  it("leaves out the events of another camera, or of none", () => {
    const event = { id: "d", type: "movement", time: 13 };
    expect(detectionsOf([{ ...event, module_id: "other" }, event], "cam")).toEqual([]);
  });
});
