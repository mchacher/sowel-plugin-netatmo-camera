# sowel-plugin-netatmo-camera

Netatmo Security cameras in [Sowel](https://github.com/mchacher/sowel), as `camera` equipments.

| Camera                            | Picture | Monitoring on/off | Spot light | Detections | Live view |
| --------------------------------- | ------- | ----------------- | ---------- | ---------- | --------- |
| Presence (`NOC`)                  | yes     | yes               | yes        | yes        | yes       |
| Outdoor Camera Original (`NOC2`)  | yes     | yes               | yes        | yes        | no        |
| Indoor Camera Advance (`NPC`)     | yes     | yes               | none       | yes        | no        |

The live view of the last two uses WebRTC, and the cameras do not answer third-party applications yet. Netatmo has a firmware update on the way. Until then, Sowel shows their latest picture.

An Indoor Camera Advance gives no picture while its monitoring is off.

On the `NOC2`, the monitoring and spot light orders have not been tried on a real camera yet.

## Requirements

- Sowel 1.102.0 or later
- A Netatmo account with the cameras, and an application created on [dev.netatmo.com](https://dev.netatmo.com)

## Set up

1. On dev.netatmo.com, create an application. In its redirect URI field, enter the address of your Sowel followed by `/api/v1/plugins/netatmo_camera/oauth/callback`, for example `http://sowel.local:3000/api/v1/plugins/netatmo_camera/oauth/callback`.
2. In Sowel, install the plugin and fill in the client ID, the client secret and the same redirect URI. Leave the refresh token empty.
3. Press Connect, sign in to Netatmo and accept.
4. The cameras appear among the devices. Create a camera equipment for each one.

Do not use the token generator of dev.netatmo.com: it does not offer the permissions the `NOC2` needs.

### Coming from version 1.0.0

A Presence keeps working with no change. To add a `NOC2` or an `NPC`, fill in the redirect URI and sign in again.

## How often Netatmo is read

From 1 March 2027 Netatmo allows 100 calls per hour and per user. The plugin makes about 55, whatever the number of cameras:

| What                                     | How often                                                 |
| ---------------------------------------- | --------------------------------------------------------- |
| Detections                               | every 90 seconds, or the polling interval if it is longer |
| Monitoring, spot light, picture address  | about every 5 minutes, and right after an order           |
| Names and list of the cameras            | every hour                                                |

A new or renamed camera shows within the hour, or at once with the refresh button of the integration. If Netatmo reports that the limit is reached, the plugin stops reading for 15 minutes, or for the time Netatmo asks. Orders are still sent.

## When Netatmo does not answer

Netatmo's service is sometimes unavailable for a minute or so. The plugin tries again at the next poll and says nothing. After 10 minutes of failures in a row (at least two polls), Sowel raises an alarm and shows the plugin in error. The alarm closes by itself when Netatmo answers again.

## Privacy

Netatmo gives each camera a private address. Anyone who has it can see the picture, without a password. The plugin never logs it. Do not share it, for example in a screenshot of a device's data.

## Development

```bash
npm ci
npm test
npx tsc --noEmit
npm run build
```

The design is in [`specs/`](specs/). A `v*` tag builds the package and publishes the GitHub release.

Written by [alpitux](https://github.com/alpitux).
