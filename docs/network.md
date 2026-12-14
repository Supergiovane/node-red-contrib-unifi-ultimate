# UniFi Network

<p align="left">
  <img src="../nodes/readme-assets/UniFi%20Network/UniFi%20Network%20Black.svg" alt="UniFi Network logo" width="380">
</p>

UniFi Network has four nodes:

| Node | Use it to |
| --- | --- |
| [**NETWORK**](#network-node) | Read and control a site, a UniFi device (switch, access point, gateway) or a client; monitor devices and the Internet connection. |
| [**Presence Detection**](#presence-detection) | Know whether a phone or another client is at home, or when clients join and leave a network. |
| [**Clients Control**](#clients-control) | Switch PoE, or enable and disable switch ports, on a list of ports at once. |
| [**Restart**](#restart) | Restart a list of devices, or power-cycle their PoE ports, at once. |

All of them need a **Unifi Network Config** connection with an API key: see [Credentials and connections](documentation.md). The nodes use the official UniFi Network integration API and, where it lacks a feature (port mapping, PoE and port control, Internet health), the console's local endpoints.

[← Back to UniFi Ultimate](documentation.md)

## NETWORK node

| Field | Description |
| --- | --- |
| **Connection** | The Network connection. |
| **Resource** | **Site**, **UniFi Device** or **Client**. |
| **Item** | The site, device or client, from the list read live from the console. The list can be searched. |
| **Action** | The actions available for that resource. Extra fields appear when the action needs them. |
| **Emit periodically** | For read actions: run the action at a fixed interval. |
| **Emit startup states and undefined payloads** | See [Startup states and missing readings](documentation.md#startup-states-and-missing-readings). |

### Site actions

| Action | `msg.payload` |
| --- | --- |
| **Read State**, **Read Details** | The site object. |
| **Read Application Info** | UniFi Network version and application data. |
| **Count Online Clients** | The number of connected clients. The lists are in `msg.details.clients` and `msg.details.onlineClients`. |
| **List Site Devices** | All adopted devices of the site. |
| **List Site Clients** | The connected clients. |
| **List Networks** | The configured networks (LAN, VLAN). |
| **List Wi-Fi Broadcasts** | The configured Wi-Fi networks (SSID). |
| **List WAN Interfaces** | The WAN interfaces. |
| **List VPN Servers**, **List Site-to-Site VPN Tunnels** | The VPN servers and site-to-site tunnels. |
| **List Guest Vouchers** | The existing Hotspot vouchers. |
| **Create Guest Voucher** | The voucher code (a string), or an array of codes when you create more than one. Set **Name**, **Duration (minutes)** and **How Many**. Full data in `msg.details.vouchers`. |
| **Monitor Internet and WAN** | Internet and WAN events. See [Monitor Internet and WAN](#monitor-internet-and-wan). |
| **Receive Events (Unofficial Stream)** | All the console's events. See [Unofficial event stream](#unofficial-event-stream). |

Example: create a guest voucher from a dashboard button and show the code.

```js
// NETWORK: Site → Create Guest Voucher, Name "Guest", Duration 1440, How Many 1
msg.payload = "12345-67890"
```

### UniFi Device actions

| Action | `msg.payload` |
| --- | --- |
| **Read State**, **Read Details** | The device object (name, model, state, firmware, ports…). |
| **Read Latest Statistics** | The device's latest statistics. |
| **Read CPU** | CPU use in % (a number). |
| **Read Memory** | Memory use in % (a number). |
| **Read Uptime** | Uptime in seconds (a number). |
| **Read Temperatures** | Temperature in °C, when the model has a sensor. Details in `msg.details.temperature`. |
| **Restart Device** | Restarts the device. |
| **Power Cycle Port** | Turns PoE off and on again on the port given in **Port Index**, to restart the device it powers. The port list shows what is connected to each port. |
| **Device Offline / Restored** | Device availability events. See [Device Offline / Restored](#device-offline--restored). |
| **Receive Events (Unofficial Stream)** | All the console's events. |

Statistics actions keep the full data in `msg.details.statistics`.

### Client actions

| Action | `msg.payload` |
| --- | --- |
| **Read State**, **Read Details** | The client object (name, IP, MAC, network, uplink…). |
| **Is Client Online** | `true` or `false`. Client data in `msg.details.client`. |
| **Authorize Guest Access** | Authorizes a guest client of the Hotspot, with optional **Time Limit (minutes)**, **Data Limit (MB)**, **Download Limit (Kbps)** and **Upload Limit (Kbps)**. |
| **Revoke Guest Access** | Revokes the guest's access and disconnects it. |
| **Receive Events (Unofficial Stream)** | All the console's events. |

To follow whether a client is at home, use the [Presence Detection](#presence-detection) node instead of polling *Is Client Online*: it handles reconnections and changing MAC addresses.

### Device Offline / Restored

**UniFi Device → Device Offline / Restored** watches a switch, access point or other adopted device and reports confirmed outages. It starts after deploy, with no inject.

| Field | Default | Description |
| --- | --- | --- |
| **Offline for (seconds)** | 60 | How long the console must report the device offline before the alert. |
| **Check every (seconds)** | 10 | How often the state is read. |

```js
msg.eventName = "deviceOffline"
msg.payload = { state: "offline", online: false, at: "2026-09-12T12:00:00.000Z" }
// when the device is back
msg.eventName = "deviceRestored"
msg.payload = { state: "online", online: true, at: "…" }
```

Only a device that the console explicitly reports offline counts. A failed request, a device missing from the list, or a device being adopted or updated never becomes an outage: those cases go to output 2 and restart the countdown.

### Monitor Internet and WAN

**Site → Monitor Internet and WAN** reports when the Internet connection is lost and restored, and the WAN changes reported by the gateway. It needs a UniFi gateway.

| Field | Default | Description |
| --- | --- | --- |
| **Outage delay (seconds)** | 30 | How long Internet must be down before the alert. |
| **Check every (seconds)** | 15 | How often the state is read. |

```js
msg.eventName = "internetOffline"   // then "internetRestored"
msg.payload = { state: "offline", online: false, at: "2026-09-12T12:00:00.000Z" }
// WAN changes, when the gateway reports them
msg.eventName = "wanFailover"       // or "wanActive", "wanInactive"
msg.payload = { state: "failover", interface: "eth9", at: "…" }
```

- Internet status comes from the gateway's Internet (WWW) health. One inactive WAN on a dual-WAN gateway is not reported as an Internet outage.
- WAN events are the gateway's own `EVT_GW_WANTransition` events; `interface` is the interface the gateway reports, and the node does not guess which one is the primary.
- These are local endpoints of the console. If it rejects the API key there, the node uses the connection's optional local account, which needs read access to the site.
- The last 100 events are read at each check, so a very busy site or a long interruption can leave gaps in the WAN history. If the WAN events cannot be read, output 2 says so and Internet monitoring continues.

### Monitor behavior

*Device Offline / Restored* and *Monitor Internet and WAN* share these rules:

- One alert and one recovery for each change. A healthy state at startup is silent; a device already offline at startup starts the countdown.
- Nodes watching the same target share the readings and use the shortest interval among them.
- An alert can arrive up to one check interval after the delay, plus the request time.
- Unknown states and connection errors go to output 2 and restart the countdown; repeated identical errors are reported once.
- `msg.details.monitor` holds the timing and the source; `msg.details.raw` the data read.
- Timers restart after a deploy or a Node-RED restart.

See the [guided monitoring example](../examples/unifi-guided-monitoring.json).

### Unofficial event stream

**Receive Events (Unofficial Stream)** opens the console's internal event WebSocket, which Ubiquiti does not document. It emits every event of the console (only **All** is available), so filter in your flow, for example with a **switch** on `msg.payload`. It is experimental and may change with a UniFi update.

## Presence Detection

The **Presence Detection** node watches the clients of the network in one of two modes, chosen in **Watch by**.

### Single client (presence)

Tells whether one client, for example a phone, is connected.

| Field | Default | Description |
| --- | --- | --- |
| **Client** | | The client to watch. The list shows the name given in UniFi, otherwise the host name, and includes offline clients marked *(offline)*. |
| **Identify by** | Client ID | **Client ID** follows the exact UniFi record. **Client name** looks for a connected client with that name at every check: use it for phones with a private (rotating) Wi-Fi address, which UniFi sees as new clients. Names are compared ignoring case; give each device a unique name. |
| **Poll (s)** | 10 | How often the console is checked. |
| **Connect Hysteresis (s)** | 15 | The client must stay connected this long before `true` is sent. |
| **Hysteresis (s)** | 30 | The client must stay disconnected this long before `false` is sent. Phones put Wi-Fi to sleep: raise it (for example to 300) to avoid false departures. |
| **Resend (s)** | 0 | Resend the last state at this interval, with `msg.eventName = "repeat"`. `0` is off. |

The node has no input and checks the client on its own.

```json
{
  "topic": "Massimo at home",
  "deviceName": "iPhone di Massimo",
  "eventName": "connected",
  "payload": true,
  "present": true
}
```

`msg.payload` and `msg.present` are `true` when the client is present and `false` when it is away; `msg.eventName` is `connected` or `disconnected`. The client data is in `msg.details.client`.

### Network (join/leave)

Reports every client that joins or leaves a network, for example the **Guest** network.

| Field | Description |
| --- | --- |
| **Network** | The network (VLAN) to watch, from the networks configured on the console. |
| **Emit current clients on start** | Off by default. When on, the deploy sends a `joined` message for each client already connected. |

Each client produces its own message:

```js
msg.eventName = "joined"         // or "left"
msg.deviceName = "Galaxy-S24"
msg.network = "Guest"
msg.payload = { event: "joined", deviceName: "Galaxy-S24", mac: "…", network: "Guest",
  networkId: "…", isGuest: true, isWired: false, ipAddress: "192.168.3.25" }
```

Any incoming message makes the node check at once. Separate joins from leaves with a **switch** on `msg.eventName`.

A new client can take up to about a minute to appear on its network in UniFi, especially on guest networks. UniFi may also show the same device joining and leaving several times (roaming between access points, band steering, weak signal, rotating Wi-Fi addresses). The node waits for a couple of checks before reporting, but it cannot remove all of this: if needed, add an **rbe** or **delay** (rate limit) node keyed on `msg.payload.mac`.

## Clients Control

The **Clients Control** node switches PoE, or enables and disables the switch port, on a list of targets at once, and returns one summary.

### Choose the ports

1. Choose **Control** (PoE, or Enable/Disable port) and **Action** (see below).
2. Tick the ports in the **Ports** list. It shows every port of every UniFi switch: with **Control** set to **PoE** only PoE ports are listed, with **Enable/Disable port** all of them.
   - Each connected client is shown with its kind in brackets, for example `Garage (Camera G4 Bullet)` or `Garage (Access point)`, so clients with the same name can be told apart. UniFi devices show what they are (access point, switch, gateway, Protect camera or NVR); other clients show their vendor, for example `Client · Apple`.
   - Type in the field above the list to filter by client, kind, switch or port (`port 5` or `p5`, `camera`).
   - **All**, **Selected** and **Not selected** choose which ports are shown.
   - **Client** shows each port by what is connected to it; **Switch + port** shows it by switch name and port number.
   - **Select all** and **Unselect all** act on the ports shown: filter first to tick a group at once.
   - The <i class="fa fa-power-off"></i> button on each port turns it on or off right away: PoE with **Control** set to **PoE**, the whole port with **Enable/Disable port**. The icon is green when the port is on.
   - **All on** and **All off** turn on or off right away every port shown in the list, ticked or not, after asking for confirmation. Filter the list first to switch only some ports. With **Enable/Disable port**, **All off** can also disable the uplink and cut off the network, Node-RED and the controller included.
   - Ports already on (or off) are left alone, and all the ports of one switch are changed in a single write, so each switch applies the change once.
   - Two changes on the same switch are at least 20 seconds apart, also when they come from different Clients Control nodes or from messages: a change that arrives sooner waits (the node status shows *Waiting …s: switch busy*), so the switch has finished applying the previous one. The 20 seconds count for each switch on its own: a change on another switch does not make it wait.
   - The queue of changes is always carried out to the end. A change that fails (for example the controller answers 502 while the switch applies the previous one) is tried again up to 3 times in all, 20 seconds apart, reading the switch again each time; meanwhile it keeps its place in the queue, so the changes stay in order. A change that still fails is reported as an error, and the next ones are made anyway. A change that never ends holds the queue for 10 minutes at most.
   - Turning PoE on puts back the port's own settings from before the node turned it off: see [PoE and the port's settings in UniFi](#poe-and-the-ports-settings-in-unifi).
   - These buttons act through the deployed node: deploy the node first. They do not change the node's targets or action, and the node emits no message.
   - The switch takes some seconds to apply a change. Meanwhile the port's button turns and the list is read again until the port reports the new state; if it has not changed after 45 seconds, a message names the port. Check it in UniFi (port profile, PoE budget of the switch).
   - A ticked port that is no longer on the controller, or that is not a PoE port while **Control** is **PoE**, stays in the list marked in red: untick it to remove it.

### Control and action

**Control** chooses what to switch:

- **PoE**: power over Ethernet. The device stays connected to the network but loses or gets power. Use it to restart access points, cameras, intercoms.
- **Enable/Disable port**: the whole port, like the *Port State* switch in UniFi. Disabling stops all traffic and PoE on that port. Enabling restores the port configuration it had before being disabled (VLAN and every other setting), which the node remembers even after a restart. A port the node has never seen enabled gets the site's default settings.

**Action** is applied to every target:

| Control | Actions |
| --- | --- |
| PoE | **POE controlled by msg.payload** (`true` on, `false` off), **Enable PoE**, **Disable PoE**, **Power Cycle**, **Emit Power Consumption** (one target only) |
| Enable/Disable port | **Port controlled by msg.payload** (`true` enables, `false` disables), **Enable port**, **Disable port** |

### PoE and the port's settings in UniFi

UniFi switches PoE only through the PoE mode in the port's own settings (in UniFi, the switch's **Port Manager**), and that setting wins over the port's Ethernet port profile. The node keeps it only while PoE is off:

- **Off** sets the port's PoE mode to **Off**. A port with no settings of its own gets only that, nothing else.
- **On**, after the node turned PoE off, puts the port's settings back as they were: it removes what the node added, or gives back the PoE mode set in UniFi (**Passthrough** on a UDB or an in-wall access point, **24V Passive**...). The node keeps the original settings in a file in the Node-RED user directory, so this works after a restart too. Settings changed in UniFi meanwhile are kept.
- **On**, on a port turned off elsewhere (in UniFi, or by its port profile), has to set a PoE mode: the one the port last had while giving power, or **Auto** if the node never saw it on. That setting stays on the port: remove it in UniFi if the port should follow its profile again.
- While the node keeps PoE off on a port, changing the PoE setting of that port's profile does not affect the port.
- **PoE passthrough ports** (the PoE out of an in-wall access point or a UDB) are in the list and work the same way: Off sets **Off**, On gives back **Passthrough**. A port whose passthrough cannot be turned off in UniFi reports an error on Off; the other ports are switched anyway.
- Ports switched by version 1.1.33 or earlier carry settings the node created, which also fixed STP, link negotiation and port security. They are removed the next time the node turns that port's PoE back on.
- **Power Cycle** changes no setting: it uses UniFi's own power cycle action.

### Result

One message after all targets have been processed. A target that fails does not stop the others: it is reported in the summary.

```json
{
  "topic": "Clients Control",
  "eventName": "request:DISABLE_POE",
  "payload": {
    "action": "DISABLE_POE",
    "total": 3, "ok": 2, "failed": 1,
    "results": [
      { "name": "Intercom → Switch p5", "portIdx": 5, "ok": true, "portName": "Port 5", "portPowerW": 4.1 },
      { "name": "Boiler p2", "portIdx": 2, "ok": true },
      { "name": "NAS p8", "portIdx": 8, "ok": false, "error": "PoE control request failed (504)." }
    ]
  }
}
```

**Emit Power Consumption** (one target) has no input: it reads the port at the **Power Poll (s)** interval of the connection (default 15 seconds) and emits `msg.payload.portPowerW` (the port's watts), `msg.payload.powerConsumptionSwitchTotal` (the whole switch's PoE watts) and `msg.payload.powerChanged`. The watt values are present only when the switch reports them.

Output 2 is used only when the node cannot start (no connection, empty list).

## Restart

The **Restart** node restarts several devices at once, or power-cycles their PoE ports.

| Field | Description |
| --- | --- |
| **Operation** | **Restart devices** restarts each selected device. **Power cycle PoE ports** turns off and on again every port that is delivering PoE on each selected device; devices without PoE in use are skipped. |
| **Devices** | All adopted devices. Switches and access points are selected by default; gateways, consoles and Cloud Keys are listed but not selected. Use **All**, **None** and the filter for long lists. |

Each incoming message runs the operation on the saved list. One summary comes out of output 1:

```js
msg.payload = {
  operation: "restartDevices",   // or "powerCyclePoe"
  total: 4, succeeded: 4, failed: 0,
  results: [ /* one entry per device, with ok and any error; per-port results for PoE */ ]
}
```

Output 2 is used only when the node cannot start (no connection, no device selected).
