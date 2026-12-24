# Spec 002: Outdoor Camera Original, Indoor Camera Advance and sign-in

- **Status**: implemented, not released
- **Version**: 1.1.0
- **Related**: spec 001, Sowel spec 133 (camera equipment), Sowel spec 212 (Connect button), Sowel issue #1511

## Context

Spec 001 left two models out because the Netatmo API did not return them: the Indoor Camera Advance (`NPC`) and the Outdoor Camera Original (`NOC2`). On 2026-12-24 both appeared, on a token obtained through Netatmo's sign-in page with scopes the developer portal does not offer.

Spec 001 ruled those scopes out because the portal's token generator never listed them. They had not been requested directly. `/oauth2/authorize` answers `invalid_scope` to a name it does not know, and accepts these.

## What was measured on 2026-12-24

Two `NOC2` (firmware 2003000) and one `NPC` (firmware 1999002).

| Point                                | `NOC2`                                                  | `NPC`                                                 |
| ------------------------------------ | ------------------------------------------------------- | ----------------------------------------------------- |
| Listed by `homesdata` / `homestatus` | yes, with the `cameraextnoc2` scopes                    | yes, with the `camerapro` scopes                      |
| Snapshot through `vpn_url`           | 1920x1080 JPEG                                          | 1920x1080 JPEG, HTTP 500 while monitoring is off      |
| `setstate` monitoring                | not tested                                              | works both ways                                       |
| `floodlight` in `homestatus`         | reported, order not tested                              | absent                                                |
| Live view (WebRTC)                   | `RTC offer timed out`, expected with a firmware to come | same                                                  |

`cameraextnpc` does not exist. The portal token of 2026-11-22 carried `camerapro` and showed no camera. Whether the portal or a change at Netatmo explains the difference is not known.

## Goals

1. Discover `NOC2` and `NPC`, with state, snapshot, monitoring and detections. The `NOC2` also gets its floodlight.
2. Sign in to Netatmo from Sowel, asking for the scopes every supported model needs.
3. Keep a Presence set up with version 1.0.0 working with no action from its owner.

## Non-goals

- Live view for `NOC2` and `NPC`. It is WebRTC, the cameras do not answer yet, and the Sowel proxy speaks HLS and MJPEG. No `stream_url` is published, so Sowel shows no live button.
- The siren of the `NOC2`: `homestatus` reports it on one camera of two, and the order was never tried.
- Webhooks and recorded clips.

## Functional rules

- **R1** Supported types: `NOC`, `NOC2`, `NPC`. The capability map says, per type, whether it has a floodlight and an HLS live view.
- **R2** A type without HLS live view publishes no `stream_url`, and its snapshot always goes through `vpn_url`. A `NOC2` answers a local ping, then does not serve its snapshot locally (Home Assistant discussion 5121; pyatmo does the same).
- **R3** `getOAuthUrl()` returns Netatmo's page with the scopes of the three models, or `null` without a client id or redirect address.
- **R4** `handleOAuthCallback()` exchanges the code, stores the refresh token, then restarts the plugin. A refusal gives a message a person can read, and leaves the tokens in place.
- **R5** The refresh token in the settings is the reference. The token file only saves an access token for the refresh token it was issued with, so a new sign-in or a token typed by hand is never overridden by the file. The file is readable by its owner only.
- **R6** The plugin is configured with a client id, a client secret and a refresh token, as in 1.0.0. The refresh token is no longer a field to fill in by hand: signing in fills it.
- **R7** A detection is read from the event's subevents, or from the event itself when it has none and its type is a detection. The second form is what the indoor models are documented to send; it was not observed.
- **R8** An event request refused for one camera is logged and does not stop the others. (Replaced by spec 003: one request covers the home.)
- **R9** No media address, token or code is logged. A `vpn_url` gives the picture to anyone who has it.
- **R10** A detection goes to the camera that made it. `getevents` is asked for one camera with `device_id`, but its answer covers the whole home, so each event is matched on its `module_id`, as pyatmo does. An event without a `module_id` is ignored. (1.1.1: on the first real installation with three cameras, all of them showed the same detection at the same instant. The raw answer was not captured.)
- **R11** The first read after a start only notes the events already there. Sowel dates a value from its arrival, so an old detection would look like it just happened. A detection made while the plugin is stopped is therefore not reported.
- **R12** The poll alarm is raised, and the status turns to `error`, only after 10 minutes of failures in a row and at least two polls. One success ends the run. The time counts, not the number of polls, because the interval is a setting. An expired or revoked sign-in follows the same rule. (1.1.2: Netatmo answered 503 for a single poll several times an hour, and each one raised and closed an alarm.)
- **R13** Once Netatmo accepts an order, the plugin reads the cameras at once, then after 1, 2, 4 and 8 s more, and stops as soon as the state is the one asked. A newer order on the same camera ends the wait of the previous one. An answer older than the one already published is dropped. The log says how long it took. (1.1.3: the state came with the next poll, up to 60 s later, and people pressed again. Home Assistant shows the state asked as soon as Netatmo accepts it; here only a state that was read is shown.)
- **R14** A per-module error in the answer to an order makes the order fail with Netatmo's message, except code 7 (the camera is already in that state).

## Acceptance criteria

- [x] AC1 `NOC2` and `NPC` are discovered with the right data and orders (tests).
- [x] AC2 Neither has a `stream_url`; a `NOC` keeps it (tests).
- [x] AC3 The snapshot of a `NOC2` uses the relay even when the camera answers locally (tests).
- [x] AC4 The sign-in address carries the scopes, and the callback stores the token and starts the plugin (tests).
- [x] AC5 A refused sign-in keeps the previous token (tests).
- [x] AC6 A plugin set up with 1.0.0 starts without a redirect address (tests).
- [x] AC7 On a real installation: sign in from Sowel, three cameras with a picture (2026-12-24).
- [ ] AC8 On a real `NOC2`: monitoring order (done 2026-12-24) and floodlight order.
- [x] AC9 With several cameras, a detection shows on its own camera only, and none is replayed at start (tests).
- [ ] AC10 The same on a real installation.
- [x] AC11 A short outage raises no alarm; one longer than 10 minutes raises one alarm, closed at the first success (tests).
- [x] AC12 The state is read right after an order, again while it lags, and the last order wins (tests).
- [ ] AC13 On a real installation: the state follows an order within a few seconds.
