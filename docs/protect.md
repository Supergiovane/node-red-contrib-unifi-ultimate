# UniFi Protect

<p align="left">
  <img src="../nodes/readme-assets/UniFi%20Protect/UniFi%20Protect%20Black.svg" alt="UniFi Protect logo" width="380">
</p>

The **PROTECT** node works with everything managed by UniFi Protect: cameras and doorbells, sensors, lights, chimes, viewers and live views, the NVR and its alarm, bridges and Link Stations, Alarm Hubs, key fobs, relays, sirens and speakers.

It needs a **Unifi Protect Config** connection with an API key: see [Credentials and connections](documentation.md). The node uses the official UniFi Protect integration API (checked against Protect 7.3 and 7.4); a few features (license plate text, event photos, recent detections) also use Protect's local events API and the connection's optional local account.

[← Back to UniFi Ultimate](documentation.md)

## Configure the node

| Field | Description |
| --- | --- |
| **Connection** | The Protect connection. |
| **Control** | The kind of device: Camera, Sensor, Light, Chime, Viewer, Live View, NVR, Bridge, Link Station, Alarm Hub, Key Fob, Relay, Siren, Speaker. |
| **Device** | The device, from the list read live from Protect. The list can be searched. |
| **Action** | The actions this device supports. For example, PTZ actions appear only for PTZ cameras and doorbell messages only for doorbells. |
| Action fields | Extra fields of the selected action (event, preset, volume, duration…). |
| **Emit periodically** | For read actions: run the action at a fixed interval. |
| **Emit startup states and undefined payloads** | See [Startup states and missing readings](documentation.md#startup-states-and-missing-readings). |
| **Name** | Node name, sent in `msg.topic`. |

## Actions by device

Every device has **Receive Events** and **Read Device State** (the full device object in `msg.payload`). The other actions:

| Device | Action | What it does |
| --- | --- | --- |
| Camera | **Receive Events with Photo** | Each detection with the recorded image of that event. See [Events with photos](#events-with-photos). |
| Camera | **Read Recent Detections** | The camera's recent detections, newest first. See [Recent detections](#recent-detections). |
| Camera | **Take Snapshot** | A current JPEG image in `msg.payload` (Buffer). **High quality** asks Protect for the full-resolution image. |
| Camera | **List RTSPS Streams** | The RTSPS stream URLs currently enabled for the camera. |
| Camera | **Start PTZ Patrol**, **Stop PTZ Patrol** | Start a saved patrol (choose the slot) or stop it. PTZ cameras only. |
| Camera | **Recall PTZ Preset** | Move the camera to a saved preset, chosen from the camera's list. PTZ cameras only. |
| Camera | **Show Doorbell Message** | Show a predefined text, a custom text or an image on a doorbell screen. See [Doorbell messages](#doorbell-messages). |
| Camera | **Send POS Transaction** | Record a cash-register transaction from `msg.payload` on the footage. See [POS transactions](#pos-transactions). |
| Camera | **Disable Microphone Permanently** | Disables the camera microphone. Protect does not allow turning it back on. |
| Camera, Sensor, Light, Chime, Viewer, Live View | **Update One Property** | Change one setting of the device. See [Change a setting](#change-a-setting). |
| Viewer | **Switch Live View** | Show another live view on a UniFi Viewport. |
| NVR | **Read Application Info** | Protect version and application metadata. |
| NVR | **Read Alarm State**, arm profile and webhook actions | See [Alarm](#alarm). |
| Alarm Hub | **Read Alarm State** | `true` when the hub is armed, `false` when disarmed. |
| Alarm Hub | **Trigger Alarm Hub Output** | Turn an output on, off or toggle it, with optional delay and duration in milliseconds. |
| Relay | **Control Relay Output** | Turn output 0 or 1 on or off. **Auto-off (ms)** turns it off again after the given time (a pulse); `0` keeps the state. |
| Siren | **Play Siren**, **Stop Siren** | Sound the siren for the configured seconds, or stop it. |
| Siren | **Test Siren Sound** | Play the test sound at the configured volume (1–100). |
| Speaker | **Test Speaker Sound** | Play the test sound at the configured volume (0–100). |
| Speaker | **Stop Speaker Siren** | Stop a siren playing on the speaker. Protect 7.4 or later. |

Bridges, Link Stations and key fobs have only **Receive Events** and **Read Device State**. Request actions return Protect's response in `msg.payload`; actions with nothing to return (for example *Stop Siren*) return an empty `msg.payload`.

## Receive events

**Receive Events** reads the device once, then follows Protect's live streams (device changes and events). The node has no input: it starts after deploy and reconnects on its own after a network or console restart.

Choose what to follow in the **Event** field:

- **All**: every event and every change of the device, with the full objects in `msg.payload` (`{ device, event }` for events).
- **A specific event**: the node turns it into a simple value in `msg.payload`, for example `true`/`false` for motion or a number for temperature. The original data stays in `msg.details.raw`.

With a specific event, each Protect event produces **two messages** one after the other: first the value (for example `msg.payload = true`), then the full event (`msg.payload = { device, event }`), both with the same `msg.eventName`. To keep only the value, add a **switch** node that passes messages whose `msg.payload` is a boolean, number or string. Readings that come from device changes (temperature, battery, alarm status…) produce only the value message.

### Events by device

| Device | Events | `msg.payload` |
| --- | --- | --- |
| Camera | Motion, Doorbell Ring, Smart Detect Zone, Smart Detect Line, Smart Detect Loiter, Smart Audio Detect | `true` while the event is in progress, `false` when it ends |
| Camera | NFC Card Scanned, Fingerprint Identified | `true` (supported doorbells and readers) |
| Camera | Digital Input | `true` when the input circuit closes, `false` when it opens (ONVIF cameras with a digital input) |
| Camera | License Plate (LPR) | The plate text. See [License plates](#license-plates-lpr). |
| Sensor | Contact Open/Closed | `true` open, `false` closed |
| Sensor | Motion, Alarm, Water Leak, Tamper, Battery Low, Smoke Test, Extreme Values, Vape Detected | `true` / `false` |
| Sensor | Smoke Detector Battery Low, Needs Cleaning, Fault, End of Life; CO Detector Fault | `true` / `false` |
| Sensor | Button Pressed | `true` at each press |
| Sensor | Temperature, Humidity, Light Level, Battery Level | A number (°C, %, lux, %) |
| Sensor | Mounted Incorrectly | `true` when Protect reports the sensor mounted incorrectly (Protect 7.4 or later) |
| Light | Motion, Light On | `true` / `false` |
| Key Fob | Arm (1), Night (2), Disarm (3), Panic (4), Left, Right | `true` when that button is pressed |
| Relay | Input Changed | `true` / `false` |
| Alarm Hub | Armed | `true` armed, `false` disarmed |
| Alarm Hub | Motion Input, Entry Open/Closed, Smoke Input, Glass Break Input, Emergency Button, Tamper, Relay Switched, Battery Low, Battery Connected | `true` / `false` |
| Alarm Hub | Hub Tamper | `true` when the hub enclosure is opened, `false` when restored |
| NVR | Alarm status (local) | The local Alarm Manager status. See [Alarm](#alarm). |

Sensors that report their features (Protect 7.3 and later) list only the events they support: a contact sensor does not offer *Water Leak*. An event already saved in the node stays selectable.

Example, motion on a camera:

```json
{
  "topic": "Garden camera",
  "deviceName": "Garden",
  "eventName": "motion",
  "payload": true,
  "details": {
    "unifiProtect": { "deviceType": "camera", "capability": "observe", "observable": "motion", "source": "events" },
    "raw": { "device": { "id": "…", "name": "Garden" }, "observable": "motion", "source": "events" }
  }
}
```

## License plates (LPR)

1. Use a camera that supports license plate recognition and enable it in Protect.
2. In the connection, fill in **Local User** and **Local Password** with a local UniFi OS account allowed to view that camera's recordings.
3. In the PROTECT node choose **Camera**, the camera, **Receive Events** and the event **License Plate (LPR)**.
4. Deploy.

Each recognized plate arrives as a string in `msg.payload`, for example `"AB123CD"`, with `msg.eventName = "licensePlate"`:

```js
// First reading of a vehicle
msg.payload = "AB123CE"
msg.details.lpr = { text: "AB123CE", eventId: "event-123", confidence: 35, isUpdate: false }
// Protect corrects the text for the same vehicle
msg.payload = "AB123CD"
msg.details.lpr = { text: "AB123CD", eventId: "event-123", confidence: 95, isUpdate: true }
```

- The first available text is emitted at once, even with low confidence. A corrected text, another plate, or a higher confidence for the same text produce another message; identical or less confident readings do not.
- `msg.details.lpr.isUpdate` is `true` for later readings of the same vehicle; `eventId` groups them. The original event is in `msg.details.raw.event`.
- The node starts looking for the text as soon as Protect detects a vehicle, without waiting for the end of the event, and checks again briefly for corrections. A deploy, unrelated detections and vehicles without a readable plate produce no message.

Protect's official event stream reports that a plate was detected but not its text, so the node reads the text from Protect's local events API with the local account. This may depend on the Protect version. Lookup failures and missing credentials go to output 2.

### Known plates

**License Plate (LPR)**, **Receive Events with Photo** and **Read Recent Detections** have an optional **Known plates** field: one `PLATE = name` per line.

```text
AB123CD = Family car
XY456ZT = Delivery van
```

Up to 500 plates. Spaces, hyphens and letter case are ignored when comparing. Similar characters (O and 0) are not guessed. With LPR, `msg.knownPlate` is `true` or `false` and `msg.plateName` holds the name of a known plate; unknown plates are still emitted. In photos and recent detections each entry of `plates` has `known` and `name`. Plate names are part of the flow and are included in flow exports.

## Events with photos

**Camera → Receive Events with Photo** sends one message per detection, with the image recorded for that exact event:

```js
msg.eventName = "detectionWithImage"
msg.payload = { eventId: "event-123", cameraId: "camera-1", type: "smartDetectZone", objectTypes: ["person"], plates: [] }
msg.image      // Buffer with the JPEG
msg.imageType = "image/jpeg"
```

- **Detection** chooses the events: all detections, motion, person, vehicle, animal, license plate (LPR) or doorbell ring.
- The image is the event thumbnail stored by Protect, not a new snapshot, so the camera must be recording and the connection needs the optional local account.
- Protect may store the image a little after the detection: the node retries briefly. If the image is still missing, the error goes to output 2.

To send the photo with Telegram or e-mail, use `msg.image` as the attachment.

## Recent detections

**Camera → Read Recent Detections** returns the latest detections when it receives a message:

| Field | Description |
| --- | --- |
| **Detection** | All detections, motion, person, vehicle, animal, license plate (LPR) or doorbell ring. |
| **Last hours** | The time window, up to 7 days. Default 24 hours, counted again at every trigger. |
| **Maximum results** | Up to 100. |
| **History offset** | Skip this many results, to read the following page. |
| **Known plates** | Names for the plates found. |

```js
msg.eventName = "recentDetections"
msg.payload = [{ eventId: "event-123", cameraId: "camera-1", type: "smartDetectZone",
  objectTypes: ["licensePlate"], plates: [{ text: "AB123CD", known: true, name: "Family car" }] }]
msg.details.history = { from, to, hasMore, nextOffset, stoppedReason }
```

When `hasMore` is `true` there are more results: trigger again with **History offset** set to `nextOffset`. A single trigger reads at most 1,000 Protect records. No images are downloaded. This action also needs the optional local account.

## Doorbell messages

**Camera → Show Doorbell Message** (doorbells only):

| Field | Description |
| --- | --- |
| **Message type** | A predefined message (for example *Leave package at door*, *Do not disturb*), a custom text, or an image uploaded in Protect. |
| **Text** | The custom text. |
| **Image asset** | The image, chosen from those stored in Protect. |
| **Reset at** | When the screen goes back to the default: empty for Protect's default timeout, `null` to keep the message until changed, or a Unix timestamp. |

## Change a setting

**Update One Property** changes one setting of a camera, sensor, light, chime, viewer or live view. The **Property** list is built from the selected device (for example a camera's microphone volume, a light's brightness, a sensor's thresholds); choose the property, its type and the new value. The node sends only that property to Protect.

Read the device with **Read Device State** first to see the current values and their names.

## Alarm

Protect has three separate alarm sources. Use the one that matches your installation:

| Source | Used when | Actions |
| --- | --- | --- |
| **Local Alarm Manager** (NVR) | Protect manages the alarm itself | Read Arm Profiles, Select Arm Profile, Arm Alarm, Disarm Alarm, Read Alarm State, *Receive Events → Alarm status (local)* |
| **External Alarm Manager** (UniFi OS) | Protect 7.4 or later with the alarm managed by UniFi OS (`featureFlags.useExternalAlarmManager` is `true` in the NVR state) | Read External Arm Profiles, Arm / Disarm External Profile, Create / Update / Delete External Arm Profile, Receive External Alarm Status |
| **Alarm Hub** | A UniFi Alarm Hub | Read Alarm State, *Receive Events → Armed* and the hub inputs, Trigger Alarm Hub Output |

These states can differ from one another. Look at the NVR state (**NVR → Read Device State**): if `featureFlags.useExternalAlarmManager` is `true`, the local commands answer HTTP 400 and you need the external actions.

### Local Alarm Manager

- **Read Arm Profiles** lists the profiles configured in Protect.
- **Select Arm Profile** chooses the profile that the next *Arm Alarm* uses.
- **Arm Alarm** and **Disarm Alarm** arm and disarm with the selected profile.
- **Read Alarm State** returns the status as text: `disabled`, `arming`, `armed` or `breach`. Transitional and unknown values are passed as they are; a missing state goes to output 2 and never means disarmed.
- **Receive Events → Alarm status (local)** emits the status each time it changes.

### External Alarm Manager (Protect 7.4 or later)

| Action | What it does |
| --- | --- |
| **Read External Arm Profiles** | All profiles, each with its `state`: `disarmed`, `arming`, `armed`, `breaching`, `breached`. |
| **Arm External Profile**, **Disarm External Profile** | Arm or disarm the profile chosen in the editor. |
| **Create External Arm Profile** | Create a profile from `msg.payload`. |
| **Update External Arm Profile** | Change the chosen profile with the fields in `msg.payload`. Missing fields stay unchanged; `null` clears a delay or the schedule. |
| **Delete External Arm Profile** | Delete the chosen profile. |
| **Receive External Alarm Status** | Emits the state of one profile, or of all, each time it changes. |

Fields accepted by *Create* and *Update*:

```js
msg.payload = {
  title: "Night",            // required when creating
  activation_delay: 30,      // seconds, 0–3600
  deactivation_delay: 30,    // seconds, 0–3600
  schedule: {                // optional, per day: sun, mon, tue, wed, thu, fri, sat
    mon: { type: "intervals", entries: [{ start: { hour: 22, minute: 0 }, end: { hour: 23, minute: 59 } }] },
    sun: { type: "all_day" }
  }
}
```

*Receive External Alarm Status* emits:

```js
msg.payload = "armed"
msg.armProfileId = "…"
msg.armProfileTitle = "Night"
msg.details.externalArmProfile   // the whole profile
```

With the external Alarm Manager, **Read Alarm State** on the NVR reports an error that points to these actions, because the local status is no longer meaningful. If Protect answers *Update UniFi OS to use external arm profiles*, update UniFi OS on the console.

### Alarm Manager webhook

**NVR → Trigger Alarm Manager Webhook** triggers the Alarm Manager alarms whose trigger is a webhook with the same **Webhook ID** (for example `garage-door`, case-sensitive). Create the alarm in Protect first. It is a simple way to start Protect alarms (siren, notifications, recordings) from any Node-RED flow.

### Permissions and errors

Alarm commands use the API key and the permissions of its account; the optional local account does not add permissions. HTTP 401 means the key is not valid, 403 that the account cannot make that change. HTTP 400 usually means that the alarm mode is different (local versus external) or that the profile is not valid. The node never falls back to other ways of arming the alarm.

See the [alarm state example](../examples/unifi-protect-alarm-state.json).

## POS transactions

**Camera → Send POS Transaction** records a cash-register transaction on the camera's footage, so it appears over the recording in Protect. The transaction comes from `msg.payload`; the API key needs write access to the camera.

| Field | Required | Description |
| --- | --- | --- |
| `type` | yes | `"sale"` or `"refund"` |
| `externalId` | yes | Your transaction ID, unique per camera. A repeated ID is ignored and returns the existing event. |
| `amount` | yes | Total, a number of 0 or more |
| `currency` | | ISO 4217 code such as `EUR`. If missing, the node's **Default currency** is used. |
| `lineItems` | | Up to 200 `{ title, quantity }` |
| `location` | | `{ id, name }` of the register or shop |
| `paymentTypes` | | Up to 20 payment method names |
| `timestamp` | | Epoch milliseconds or a date, within the last 24 hours. Default: now. |

```js
msg.payload = {
  type: "sale", externalId: "R1-000123", amount: 12.5, currency: "EUR",
  lineItems: [{ title: "Espresso", quantity: 2 }],
  location: { id: "r1", name: "Register 1" }, paymentTypes: ["card"]
}
// Output 1
msg.payload = { created: true, eventId: "…" }
```

`created: false` means the same `externalId` was already recorded. HTTP 409 means the same transaction is still being processed: retry shortly. The overlay appears only where the camera was recording.

## Examples

- [Protect info](../examples/unifi-protect-info.json): read a camera's state.
- [Sensor events](../examples/unifi-protect-sensor-observe.json): motion, contact, temperature and other sensor events.
- [Camera actions](../examples/unifi-protect-camera-actions.json): snapshot, PTZ preset, doorbell message.
- [LPR](../examples/unifi-protect-lpr.json): license plates with known plates.
- [Alarm state](../examples/unifi-protect-alarm-state.json): poll and follow the alarm.
- [Guided monitoring](../examples/unifi-guided-monitoring.json): event photos and recent detections.
