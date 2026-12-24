# Spec 003: fewer calls to Netatmo

- **Status**: implemented, not released
- **Version**: 1.2.0
- **Related**: spec 002, Sowel issue #1355

## Context

From 1 March 2027 Netatmo allows 100 calls per user per hour on all its endpoints, down from 500 (developer email of 1 December 2026). It does not say whether two applications of the same account share that quota, so the plugin leaves room for the weather station plugin.

Version 1.1.3 made `homesdata`, `homestatus` and one `getevents` per camera at each poll, every 60 seconds: 300 calls an hour with three cameras.

## Functional rules

- **R15** Three reads, each at its own pace:

  | Read                                | Pace                                                                    | Calls per hour |
  | ----------------------------------- | ----------------------------------------------------------------------- | -------------: |
  | `getevents`, once for the home      | every poll, 90 s by default and at least                                |             40 |
  | `homestatus`                        | at the first poll 4 minutes after the last read (4 min 30 s by default) |             13 |
  | `homesdata`                         | every hour, 10 minutes after a failure                                  |              1 |

  A manual refresh reads all three. `getevents` is sent without `device_id`, as pyatmo does; each event is matched on its `module_id` (R10). An order that was not seen applied (R13) makes the next poll read the states.

- **R16** Netatmo reports the hourly limit with HTTP 403 and error code 26. The plugin then sends no read for 15 minutes. After an HTTP 429 it waits for the `Retry-After` delay, or one minute without one. Orders are still sent during the pause, and a manual refresh says when the next try is.
- **R12, changed** A poll fails when none of its reads is answered. One read refused on its own is logged. The alarm still needs 10 minutes and two failed polls; a poll skipped by the pause does not count.

## Trade-offs

- A detection arrives after 45 s on average, against 30 s.
- A change made in the Netatmo app shows within 4 min 30 s, against 60 s. Webhooks would remove that delay (#1355).
- The setting cannot go below 90 s. At 60 s the plugin alone would make about 75 calls an hour, which leaves little for orders and for the weather station if the quota is shared.

## Acceptance criteria

- [x] AC1 About 54 calls in an hour with three cameras, also with an interval of 30 s saved earlier (tests).
- [x] AC2 Under 100 calls an hour while Netatmo answers nothing (tests).
- [x] AC3 The limit pauses the reads, then they resume; the alarm comes only if the limit is still reached after the pause (tests).
- [x] AC4 An order is sent during the pause (tests).
- [ ] AC5 On a real installation: detections still arrive for each camera with the single `getevents`.
