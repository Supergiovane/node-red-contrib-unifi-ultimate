<p align="center">
  <img src="../img/logo-supervibe.png" alt="UniFi Ultimate - Max Supervibe" width="380">
</p>

## The most italian Ubiquiti UniFi nodes for Node-RED

Control and monitor your **UniFi Network**, **UniFi Protect** and **UniFi Access** devices directly from Node-RED.
UniFi Ultimate brings the Ubiquiti UniFi ecosystem to Node-RED: receive real-time events, read device state, switch PoE ports, unlock doors, arm the alarm, read license plates, detect who is at home, and build automations without writing code.

<br/>

[![NPM version][npm-version-image]][npm-url]
[![Node.js version][node-version-image]][npm-url]
[![Node-RED Flow Library][flows-image]][flows-url]
[![Docs][docs-image]][docs-url]
[![NPM downloads per month][npm-downloads-month-image]][npm-url]
[![NPM downloads total][npm-downloads-total-image]][npm-url]
[![MIT License][license-image]][license-url]
[![Youtube][youtube-image]][youtube-url]
[![Website](https://img.shields.io/badge/Website-maxsupervibe.com-0d4c70)](https://www.maxsupervibe.com)

<p align="center">
  <img src="../img/readmemain.png" alt="UniFi Ultimate for Node-RED — Max Supervibe" width="70%">
</p>

[View Changelog](../CHANGELOG.md) · <a href="https://youtube.com/playlist?list=PL9Yh1bjbLAYrWKtMlopN0swuQXbdJ8MFJ&si=4MmW1nNTCLrJtEHv">Watch news and tutorials on YouTube</a>

## Guides

This page explains installation, connections and the behavior shared by all nodes. Each UniFi application has its own detailed guide, with every action and event:

| Guide | Nodes | What it covers |
| --- | --- | --- |
| [UniFi Network](network.md) | **NETWORK**, **Presence Detection**, **Clients Control**, **Restart** | Sites, switches, access points, clients, PoE and port control, presence, guest Wi-Fi, Internet/WAN and device monitoring |
| [UniFi Protect](protect.md) | **PROTECT** | Cameras, sensors, lights, chimes, viewers, NVR, alarm, sirens, relays, key fobs, Alarm Hub, license plates (LPR), event photos |
| [UniFi Access](access.md) | **ACCESS** | Doors, readers and intercoms, door events, unlock, lock rules, emergency mode, doorbell, door-open-too-long alarm |

## Requirements

- **Node-RED** 3.1.1 or later and **Node.js** 18 or later.
- A UniFi console running the application you want to use: a UniFi OS console (Cloud Gateway, Dream Machine, Cloud Key, UNVR, UniFi OS Server…) for Network and Protect, and a UniFi Access controller for Access.
- The Node-RED host must reach the console on the local network: port `443` for Network and Protect (or the custom port of a UniFi OS Server, often `11443`), port `12445` for Access.
- An **API key** (Network, Protect) or an **API token** (Access) created on the console. See [Credentials](#credentials).

The nodes use the official local UniFi APIs, so they work without cloud access. A few features use local endpoints that Ubiquiti does not document; they are marked as such in the guides, because they may change with a UniFi update.

## Install

In Node-RED:

1. Open the menu and select **Manage palette**.
2. Open the **Install** tab.
3. Search for `node-red-contrib-unifi-ultimate`.
4. Click **Install**.

Or from the Node-RED user folder (usually `~/.node-red`):

```bash
npm install node-red-contrib-unifi-ultimate
```

Then restart Node-RED. The nodes appear in the **Unifi Ultimate** palette category.

## Quick start

1. Drag a **PROTECT**, **NETWORK** or **ACCESS** node into the flow and open it.
2. Next to **Connection**, click the pencil to create a connection (a configuration node): enter the console address and the API key or token, then click **Verify Connection**.
3. Choose the **Control** or **Resource** (the kind of device), then the **Device**.
4. Choose the **Action**. Fields specific to that action appear below it.
5. Connect a **debug** node to both outputs and click **Deploy**.
6. If the action is a request (for example *Read Device State*), send any message into the node, for example with an **inject** node. If it is an event action (for example *Receive Events*), the node has no input and starts listening on its own after deploy.

> **Tip:** the incoming message is only a trigger. The node always uses the device, action and options chosen in the editor, so you can trigger it with any message. The few exceptions, which read `msg.payload`, are listed in each guide (for example *POE controlled by msg.payload* and *Send POS Transaction*).

## Credentials

Each UniFi application authenticates the nodes with its own secret. Create it on the console, then paste it into the matching connection.

### API key for UniFi Network and UniFi Protect

1. Sign in to the console's local web interface (for example `https://192.168.1.1`) with an administrator account.
2. Open **Settings** → **Control Plane** → **Integrations** (on older versions the page is in the Network or Protect application settings, under **Integrations**).
3. Create an API key, give it a name such as `Node-RED`, and copy it: the console shows it only once.
4. Paste it into the **API Key** field of the **Unifi Network Config** or **Unifi Protect Config** connection.

The key acts with the permissions of the account that created it. Read actions work with a read-only account; actions that change something (PoE, restart, arm, PTZ…) need an account allowed to make that change.

### API token for UniFi Access

1. Open the UniFi Access application on the console.
2. In **Settings**, open the **API Token** page (in the advanced settings) and create a token.
3. Grant the permissions your flows need. For example: reading doors and devices, `view:space` for door position and *Door Open Too Long*, door unlock for *Unlock Door*, `view:system_log` for system logs and *Cancel Doorbell*.
4. Paste the token into the **API Token** field of the **Unifi Access Config** connection.

### Optional local account

The Protect, Network and Access connections also have **Local User** and **Local Password**. They are needed only by a few features that use local endpoints instead of the official API:

| Application | Used by | Account needs |
| --- | --- | --- |
| Protect | License plate text (LPR), **Receive Events with Photo**, **Read Recent Detections** | A local UniFi OS user allowed to view the cameras' recordings |
| Network | **Monitor Internet and WAN**, when the console rejects the API key on its health endpoints | A local UniFi OS user with read access to the site |
| Access | Nothing at the moment: the fields are stored only | — |

Leave both fields empty when you do not use these features. The API key or token is still required. Create a dedicated local account (not a Ubiquiti cloud account with two-factor authentication), with only the permissions it needs.

All secrets are kept in Node-RED's credential store, separately from the flow, so they are not included in flow exports or in output messages.

## Connections (configuration nodes)

Each UniFi application has one configuration node: **Unifi Network Config**, **Unifi Protect Config** and **Unifi Access Config**. All the nodes using the same connection share it: it makes every request, keeps the live event streams (one WebSocket per stream type) and runs the shared polling timers, so adding nodes does not add connections to the console.

| Field | Description |
| --- | --- |
| **Controller** | The console's IP address or host name, for example `192.168.1.1`. `host:port` is also accepted. |
| **Port** | Optional. Empty uses the default: `443` for Network and Protect, `12445` for Access. Set it for a UniFi OS Server or a custom port (for example `11443`). A port written in **Controller** wins over this field. |
| **API Key** / **API Token** | Required. See [Credentials](#credentials). |
| **Allow self-signed certificate** | Enabled by default, because UniFi consoles use a self-signed certificate. Disable it only if the console has a certificate from a trusted authority and you want strict verification. |
| **Local User**, **Local Password** | Optional. See [Optional local account](#optional-local-account). |
| **Power Poll (s)** | Network only. How often **Clients Control** reads PoE power with *Emit Power Consumption*. Default `15`. |
| **Name** | The name shown in the editor. |

### Verify Connection

Every connection has a **Verify Connection** button. It tests the values currently typed in the editor, before saving, from the Node-RED host: it checks that the console is reachable, that the certificate is accepted, that the key or token works and which read permissions it has. For Protect and Network it also checks the local account when both fields are filled in. It changes nothing on the console. The message explains what to fix: the address, the certificate option, the credentials or the permissions.

If you change the address of a connection whose password is already saved, type the password again before verifying.

## How the nodes work

### Requests and events

Actions are of two kinds:

- **Requests** (for example *Read Device State*, *Take Snapshot*, *Unlock Door*, *Restart Device*). The node has an input: each incoming message runs the action once, and the result comes out of output 1.
- **Events and monitors** (for example *Receive Events*, *Door Open Too Long*, *Monitor Internet and WAN*, the Presence node). The node has no input. It starts after deploy, keeps running, and emits a message every time something happens.

### Outputs

Every node has **two outputs**:

| Output | When it fires |
| --- | --- |
| **1 — result** | The action succeeded, or an event arrived. The result is in `msg.payload`. |
| **2 — error** | Something went wrong: console unreachable, timeout, wrong credentials, missing permission, unsupported action. `msg.payload` is `null` and the description is in `msg.error.message`. |

When an error occurs the node status turns red. Errors are also passed to **catch** nodes. Connect output 2 to a **debug** node while you build a flow, and later to your notifications.

### The output message

Output 1 messages share the same structure:

| Property | Content |
| --- | --- |
| `msg.payload` | The result: a value (`true`, a number, a string, a plate), an object, an array, or a Buffer for images. Each action's result is described in the guides. |
| `msg.topic` | The node name set in the editor. |
| `msg.deviceName` | The name of the device, door or client the message is about. |
| `msg.eventName` | What produced the message: an event name (`motion`, `door.unlock`, `joined`…), `request:<action>` for a request, `repeat` for a periodic resend. |
| `msg.details` | Supporting data: the full device (`msg.details.device`), the original event (`msg.details.raw`), and the node metadata (`msg.details.unifiProtect`, `msg.details.unifiNetwork`, `msg.details.unifiAccess`). |

Example, a Protect sensor watching **Contact Open/Closed**:

```json
{
  "topic": "Front door",
  "deviceName": "Front door contact",
  "eventName": "sensorOpened",
  "payload": true,
  "details": {
    "unifiProtect": { "deviceType": "sensor", "capability": "observe", "observable": "contact", "source": "events" }
  }
}
```

### Startup states and missing readings

The PROTECT, NETWORK and ACCESS nodes have an advanced option, **Emit startup states and undefined payloads**, disabled by default. While it is disabled:

- the state read when the node starts is not emitted, so a deploy does not trigger your automations;
- readings that are missing, `null` or `undefined` are not emitted.

`false` and `0` are real readings and are always emitted. Enable the option when you want the initial state after a deploy, for example to fill a dashboard. A node never repeats an old value in place of a reading that is not available.

### Emit periodically

Read actions (for example *Read CPU*, *Read Device State*, *Read Alarm State*) have **Emit periodically**: the node runs the action at the chosen interval, without an inject node. It is not offered for event actions or for actions that change something. The **Presence Detection** node has a similar **Resend (s)** field, which resends the last state at a fixed interval with `msg.eventName = "repeat"`.

### Saved selections

Device lists are read live from the console and can be searched. If a saved device is offline or temporarily missing, the editor keeps it and marks it as *saved; currently unavailable* instead of clearing it.

## Example flows

Import them from **Import → Examples → node-red-contrib-unifi-ultimate** in Node-RED, or from the `examples` folder:

| Flow | What it shows |
| --- | --- |
| [Guided monitoring](../examples/unifi-guided-monitoring.json) | Event photos, recent detections, door open too long, device offline, Internet and WAN monitoring |
| [Protect info](../examples/unifi-protect-info.json) | Read the state of a Protect camera |
| [Protect sensor events](../examples/unifi-protect-sensor-observe.json) | Motion, contact, temperature, humidity and other sensor events |
| [Protect camera actions](../examples/unifi-protect-camera-actions.json) | Snapshot, PTZ preset, doorbell message |
| [Protect LPR](../examples/unifi-protect-lpr.json) | License plate recognition with known plates |
| [Protect alarm state](../examples/unifi-protect-alarm-state.json) | Poll and follow the alarm state |
| [Access door control](../examples/unifi-access-door-control.json) | Door state, remote unlock, temporary lock rule |
| [Access intercom doorbell](../examples/unifi-access-intercom-doorbell.json) | Receive a ring, trigger and cancel the doorbell |

After importing, open each node and select your own connection and device.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| **Verify Connection** cannot reach the console | The address and port, and that the Node-RED host can reach the console (same network, firewall, VLAN rules). A UniFi OS Server often uses port `11443`. |
| Certificate error | Keep **Allow self-signed certificate** enabled. |
| HTTP 401 | The API key or token is wrong, expired or was deleted. Create a new one. |
| HTTP 403 | The key or token is valid but lacks the permission for that action. Check the account (Network, Protect) or the token's permissions (Access). |
| The device list is empty | The key has no access to that application or site, or the application is not installed on that console. |
| An event action never emits | Check that the event really happens in the UniFi app, choose **All** to see every event of the device, and enable **Emit startup states and undefined payloads** to see the initial state. |
| LPR, event photos or recent detections fail | The connection needs the optional local account, allowed to view recordings, and the camera must be recording. |
| A feature works on one console but not another | Some actions depend on the application version or on the device model. The editor shows only the actions the selected device supports. |

Errors in output 2 include the HTTP status and, when the console provides one, its message, in `msg.details.response`. Secrets are removed from these messages.

## Cerebrum Ultimate and KNX AI

When **Cerebrum Ultimate** is installed in the same Node-RED, every UniFi Network connection, Network presence node and UniFi Access connection is published to it automatically, read-only: network devices (online/offline) and clients, read on demand; home/away of the watched devices and clients joining or leaving the watched network; door position and Access events. UniFi Protect cameras are available too. Cerebrum can use them in chat, in its history and as triggers of JavaScript routines, and MCP clients such as Claude can read them through the Cerebrum MCP server. Nothing has to be configured, and nothing can be switched or changed from Cerebrum through this link. See the [Cerebrum Ultimate documentation](https://www.maxsupervibe.com/docs/cerebrum-ultimate/).

When **node-red-contrib-knx-ultimate** is installed, each Protect connection also publishes its cameras to the KNX AI chat: it can take snapshots, follow motion and smart-detection events and, with the optional local account, search recorded events. No extra node or wire is needed.

[npm-version-image]: https://img.shields.io/npm/v/node-red-contrib-unifi-ultimate.svg
[npm-url]: https://www.npmjs.com/package/node-red-contrib-unifi-ultimate
[node-version-image]: https://img.shields.io/node/v/node-red-contrib-unifi-ultimate.svg
[flows-image]: https://img.shields.io/badge/Node--RED-Flow%20Library-red
[flows-url]: https://flows.nodered.org/node/node-red-contrib-unifi-ultimate
[docs-image]: https://img.shields.io/badge/docs-documents-blue
[docs-url]: https://www.maxsupervibe.com/docs/unifi-ultimate/
[npm-downloads-month-image]: https://img.shields.io/npm/dm/node-red-contrib-unifi-ultimate.svg
[npm-downloads-total-image]: https://img.shields.io/npm/dt/node-red-contrib-unifi-ultimate.svg
[license-image]: https://img.shields.io/badge/license-MIT-green.svg
[license-url]: https://opensource.org/licenses/MIT
[youtube-image]: https://img.shields.io/badge/YouTube-Subscribe-red?logo=youtube&logoColor=white
[youtube-url]: https://youtube.com/playlist?list=PL9Yh1bjbLAYrWKtMlopN0swuQXbdJ8MFJ&si=4MmW1nNTCLrJtEHv
