# Changelog

## 1.1.3 (2026-12-24)

- After an order (monitoring, spot light), the camera's state is read at once instead of at the next poll, up to a minute later.
- An order that Netatmo refuses now fails with its reason, instead of passing for done.

## 1.1.2 (2026-12-24)

- A short outage at Netatmo no longer sends a notification. The alarm is raised, and the plugin shown in error, only when Netatmo has not answered for 10 minutes.

## 1.1.1 (2026-12-24)

- With several cameras, a detection now shows on the camera that made it. Every camera used to show the detections of the whole home.
- Detections made before the plugin starts are no longer presented as new.

## 1.1.0 (2026-12-24)

- Outdoor Camera Original (`NOC2`): picture, monitoring, spot light, detections.
- Indoor Camera Advance (`NPC`): picture, monitoring, detections.
- Sign in to Netatmo from Sowel with the Connect button, instead of pasting a token from the developer portal. A Presence already set up keeps working with no change.
- An event request refused for one camera no longer stops the reading of the others.
- The token file is readable by its owner only, and no longer overrides a new sign-in.
- The repository is now `mchacher/sowel-plugin-netatmo-camera`. Needs Sowel 1.102.0.

## 1.0.0

- Presence (`NOC`): picture, live view, monitoring, spot light, detections.
