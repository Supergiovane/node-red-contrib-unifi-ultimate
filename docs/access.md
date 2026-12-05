# UniFi Access

<p align="left">
  <img src="../nodes/readme-assets/UniFi%20Access/UniFi%20Access%20Black.svg" alt="UniFi Access logo" width="380">
</p>

The **ACCESS** node works with UniFi Access: doors, Access devices (hubs, readers, intercoms), visitors, access policies, schedules, holiday groups, door groups and the system log. It receives door events in real time, unlocks doors, sets lock rules and emergency modes, and rings or cancels the intercom doorbell.

It needs a **Unifi Access Config** connection with an API token: see [Credentials and connections](documentation.md). The Access API listens on port `12445` of the console. The node uses the official UniFi Access API and its notification WebSocket.

[← Back to UniFi Ultimate](documentation.md)

## Configure the node

| Field | Description |
| --- | --- |
| **Connection** | The Access connection. |
| **Control** | Door, Access Device, Visitor, Access Policy, Schedule, Holiday Group, Door Group or Recent System Log. |
| **Device** | The item, from the list read live from Access. The list can be searched. |
| **Action** | The actions available for that item. Extra fields appear when the action needs them. |
| **Emit periodically** | For read actions: run the action at a fixed interval. |
| **Emit startup states and undefined payloads** | See [Startup states and missing readings](documentation.md#startup-states-and-missing-readings). |
| **Name** | Node name, sent in `msg.topic`. |

## Actions

| Control | Action | What it does |
| --- | --- | --- |
| Door | **Receive Events** | Door events in real time. See [Receive events](#receive-events). |
| Door | **Read State** | The door object, with lock state and door position. |
| Door | **Unlock Door** | Unlocks the door remotely, for the time configured in Access. |
| Door | **Read Lock Rule** | The current lock rule of the door. |
| Door | **Set Temporary Lock Rule** | Changes the door's lock rule. See [Lock rules](#lock-rules). |
| Door | **Read Emergency Mode** | The emergency state of all doors. |
| Door | **Set Emergency Mode** | **Normal**, **Lockdown** (all doors locked) or **Evacuation** (all doors unlocked). It applies to every door of the site. |
| Door | **Door Open Too Long** | Alarm when a door stays open. See [Door Open Too Long](#door-open-too-long). |
| Access Device | **Receive Events**, **Read State** | Events and state of a hub, reader or intercom. |
| Access Device | **Read Access Methods** | The device's access method settings (NFC, PIN, mobile, face…). |
| Access Device | **Trigger Doorbell**, **Cancel Doorbell** | Ring or stop the doorbell. See [Doorbell](#doorbell). |
| Visitor | **Receive Events**, **Read State** | The visitor and its status changes. |
| Access Policy, Schedule, Holiday Group | **Read State** | The configured item, read-only. |
| Door Group | **Read State**, **Read Door Group Topology** | The group, or the full hierarchy of buildings, floors and doors. |
| Recent System Log | **Read State** | System log entries of the last 24 hours, up to 200. Needs the token permission `view:system_log`. |

Each action needs the matching permission on the API token, for example to unlock doors or to read the system log. A missing permission gives HTTP 403 in output 2.

## Receive events

**Receive Events** reads the item once, then follows the Access notification stream. The node has no input: it starts after deploy and reconnects on its own.

In **Event** choose **All** to receive every event of that door or device, or one of these:

| Event | When |
| --- | --- |
| Doorbell Incoming | Someone rings the intercom |
| Doorbell Incoming (REN) | Only the rings that Access reports as `access.doorbell.incoming.ren` |
| Doorbell Completed | The call ends (answered, cancelled or timed out) |
| Door Unlock | The door is unlocked, by any method |
| Remote Door Unlock | The door is unlocked remotely |
| DPS Status | The door position sensor changes (door opened or closed) |
| Emergency Status | Lockdown or evacuation starts or ends |
| Unlock Schedule Activate, Unlock Schedule Deactivate | An unlock schedule starts or ends |
| Temporary Unlock Start, Temporary Unlock End | A temporary unlock starts or ends |
| Visitor Status Changed | A visitor's status changes |
| Remote View, Remote View Change | An intercom call that can be viewed remotely starts, then changes or ends |

```json
{
  "topic": "Main door",
  "deviceName": "Main door",
  "eventName": "access.door.unlock",
  "payload": { "event": "access.door.unlock", "deviceName": "Main door" },
  "details": { "unifiAccess": { "deviceType": "door", "capability": "observe", "source": "events" } }
}
```

The full event, as sent by Access, is in `msg.payload`; it tells who opened the door and how, when Access reports it.

## Lock rules

**Door → Set Temporary Lock Rule**:

| Rule | Effect |
| --- | --- |
| **Keep Locked** | The door stays locked until the rule is reset. |
| **Keep Unlocked** | The door stays unlocked until the rule is reset. |
| **Custom Duration** | The door stays unlocked for the minutes in **Duration (minutes)**. |
| **Reset Temporary Rule** | Removes the temporary rule: the door goes back to its schedule. |
| **Lock Now** | Locks the door now. |
| **End Unlock Early** | Ends an unlock period early. |
| **Schedule (Legacy)** | Older Access versions only, with **Legacy End Time (Unix)**. |

Read the current rule with **Read Lock Rule**. See the [door control example](../examples/unifi-access-door-control.json).

## Door Open Too Long

**Door → Door Open Too Long** sends an alarm when a door stays open longer than **Open for (seconds)** (default 120), and a message when it closes. It starts after deploy, with no inject.

```js
msg.eventName = "doorOpenTooLong"
msg.payload = { state: "openTooLong", open: true, at: "2026-09-12T12:00:00.000Z" }
// when the door closes
msg.eventName = "doorClosed"
msg.payload = { state: "closed", open: false, at: "2026-09-12T12:01:00.000Z" }
```

- The door needs a working door position sensor (DPS) configured in Access: an unlocked door is not necessarily open. The token needs `view:space`.
- The position is read every 5 seconds, shared by all nodes watching the same door. A DPS closing event reports the closure at once.
- The countdown starts at the first opening seen, also when the door is already open at deploy. The alarm can arrive up to 5 seconds after the time set, plus the request time.
- `msg.details.monitor` holds the delay, the start time and the duration.
- A missing sensor reading or a console error goes to output 2 and restarts the countdown: it never becomes an alarm or a false closure.

## Doorbell

**Trigger Doorbell** and **Cancel Doorbell** appear for intercoms and readers that support them (for example UniFi Intercom and Reader Pro).

- **Trigger Doorbell** rings, as if a visitor had pressed the button. **Room Name** is the text shown for the call.
- **Cancel Doorbell** stops a ring in progress. It works only while the node knows of an active ring, from a live event or from its own *Trigger Doorbell*, for up to 3 minutes or until the call ends. Otherwise it does nothing and returns `msg.payload.skipped = true`. With the token permission `view:system_log` it also detects rings from the system log, within 25 seconds.

See the [intercom doorbell example](../examples/unifi-access-intercom-doorbell.json): it receives the ring, then rings and cancels the doorbell.

## Examples

- [Door control](../examples/unifi-access-door-control.json): door state, remote unlock, temporary lock rule.
- [Intercom doorbell](../examples/unifi-access-intercom-doorbell.json): receive the ring, trigger and cancel the doorbell.
- [Guided monitoring](../examples/unifi-guided-monitoring.json): door open too long.
