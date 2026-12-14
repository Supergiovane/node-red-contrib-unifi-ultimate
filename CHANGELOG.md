# Changelog

## 1.1.36 Dec 2026

- **Clients Control, PoE:** two changes on the same switch are now at least 20 seconds apart. A change that arrives sooner, from a message, from the editor buttons or from another Clients Control node, waits (the node status shows *Waiting …s: switch busy*) and then reads the switch again before writing. Each change makes the switch apply its configuration again, and a change sent while it was still applying the previous one could go wrong. The 20 seconds count for each switch on its own: a change on another switch does not make it wait.
- **Clients Control, PoE:** the queue of changes on a switch is always carried out to the end, also after an error. Before, a change the controller refused (for example with 502 while the switch was applying the previous one) was lost, and its ports did not change. Now it is tried again up to 3 times in all, 20 seconds apart, reading the switch again each time, and keeps its place in the queue so the changes stay in order. If it still fails it is reported as an error and the next changes are made anyway. A change left hanging holds the queue for 10 minutes at most.

## 1.1.35 Dec 2026

- **Clients Control, fix:** a node switching the PoE of several ports could stop on some of them, for example **DISABLE_POE 5/6**, and the ports left out did not change. This happened when one message reached several Clients Control nodes at once. After its change, each node read the PoE power of its ports. That read also asked the controller for the details of every client the controller has ever seen, offline ones included. With three nodes that was over a thousand requests at the same moment. The controller then answered most of them with an error (502), and the other nodes' changes failed with it. The read now asks only for the clients connected to that switch. On a test controller with 108 clients online, reading 7 switches took 92 requests instead of over 3,000 (3 s instead of 37 s), and the data it gives is the same.
- **UniFi Network connection:** a connection sends at most 6 requests to the controller at the same time, for all the nodes that use it. A read the controller answers with 502, 503 or 504 is tried again, twice, after a short pause. A change (a write) is not sent again.
- **Clients Control:** a message with several ports reads the client list and the switches once for all of them. Before, it read them again for each port, about 5 seconds per port, so the node took about 30 seconds to report the result for 6 ports.
- **Clients Control editor:** the list of switch ports loads faster (on the same controller, 1.3 s instead of 7 s), for the same reason.

## 1.1.34 Dec 2026

- **Clients Control, PoE:** turning PoE back on now puts the port's own UniFi settings back as they were, instead of leaving a PoE mode on the port. That setting wins over the port's Ethernet port profile, so afterwards the profile no longer controlled the port's PoE. On removes the setting the node added on Off (or the whole port override, if the port had none), or gives back the PoE mode set in UniFi. Settings changed in UniFi meanwhile are kept. The original settings are kept on disk, so this works after a restart.
- **Clients Control, PoE:** turning PoE off on a port without its own settings adds only the PoE mode. Up to 1.1.33 it also fixed STP, link negotiation and port security on that port, over the port profile. Ports switched by earlier versions get these settings removed the next time the node turns their PoE back on.
- **Clients Control, PoE passthrough:** the PoE out port of an in-wall access point or a UDB now shows whether it is on (the green button) and follows a change in the editor; before it always looked off. Turning PoE on there gives back **Passthrough**, also on a port the node never saw on (before it wrote **Auto**, which UniFi does not offer on such a port). A port whose passthrough UniFi does not let you turn off reports an error on **Off**, without stopping the other ports.
- **UniFi Network 11:** checked on Network 11.1.61 with cameras on several switches. Network 11 no longer answers the request that reads a switch's saved port settings (added in 1.1.33); the node reads them from the switch status, which on Network 11 shows a change at once.
- **Clients Control, fix:** a port change made just before a redeploy or a Node-RED stop is now saved. Before, the change could be lost, and with it the port configuration that **Enable port** and PoE **On** put back.
- **Help:** the node help and the documentation explain what the node changes in the port's UniFi settings, and what stays.

## 1.1.33 Dec 2026

- **Clients Control, fix:** some ports did not change their PoE (or port) state when several were switched one after the other, with the port buttons or with messages close together. Each change read the switch's port settings from its status, which still showed the old settings while the switch was applying the previous change, so the next write undid it. The settings are now read from the controller's saved configuration, and the changes on one switch are made one at a time, also across several Clients Control nodes.
- **Clients Control editor:** after a port button, **All on** or **All off**, the list waits for the switch to apply the change: the port's button turns until the port reports the new state. If a port has not changed after 45 seconds, a message names it.

## 1.1.32 Dec 2026

- **Clients Control, fix:** turning PoE on (**All on**, the port buttons, **Enable PoE** and `msg.payload` `true`) gives back the PoE mode the port had while it gave power, instead of always setting **Auto**. In 1.1.30 a **Passthrough** port (UDB, in-wall access points) or a **24V Passive** one was set to Auto and stopped powering its device. The mode is remembered for every port the node reads, and kept across restarts. If a port is already off because of 1.1.30, set its PoE mode again in UniFi once.
- **Clients Control, fix:** the ports of one switch are changed in a single write, and ports already in the wanted state are not written at all. Before, **All on** wrote the switch once per port, also for ports already on, and each write made the switch provision again, so PoE devices could restart. This applies to the editor buttons and to messages with many targets.

## 1.1.30 Dec 2026

- **Clients Control editor:** each port in the list has an on/off button that turns it on or off right away (PoE, or the whole port with **Enable/Disable port**); the icon is green when the port is on. **All on** and **All off** turn on or off every port shown in the list, ticked or not, after a confirmation. The buttons act through the deployed node, so deploy it first.

## 1.1.29 Dec 2026

- **Clients Control editor:** each client in the port list shows its kind in brackets, for example `Garage (Camera G4 Bullet)` or `Garage (Access point)`, so clients with the same name can be told apart. UniFi devices show what they are (access point, switch, gateway, Protect camera, NVR); other clients show their vendor. The filter also searches the kind.

## 1.1.28 Dec 2026

- **Clients Control editor:** choose **Control** and **Action** first, then tick the ports in one list of every switch port, instead of picking a switch, port or client and adding it to the list. With **PoE** the list shows only PoE ports. The list can be filtered by text, shown by client or by switch and port, limited to the selected or not selected ports, and has **Select all** / **Unselect all**. Each port is lightly colored by its state (on, idle, off, problem), a spinner shows while the ports load, and the PoE power of the selected ports is summed under the list. Existing nodes keep their ports; nodes saved with a single port no longer show as invalid in the editor.

## 1.1.27 Dec 2026

- **Protect API 7.4:** checked against Protect 7.4.114. The 7.3 API keeps working.
- **External Alarm Manager:** when the NVR uses UniFi OS's external Alarm Manager, the NVR offers **Read External Arm Profiles**, **Arm External Profile**, **Disarm External Profile**, **Create / Update / Delete External Arm Profile** and **Receive External Alarm Status**, which emits each profile's state (`disarmed`, `arming`, `armed`, `breaching`, `breached`) as it changes, through Protect's new `/v1/subscribe/updates` stream. In this mode **Read Alarm State** on the NVR reports an error instead of the stale local status, and the local alarm observation no longer emits it. The console may need a UniFi OS update before external arm profiles are available.
- **Speaker siren:** added **Speaker → Stop Speaker Siren**.
- **Sensor mounting:** added **Sensor → Receive Events → Mounted incorrectly**, shown when Protect reports `isMountedIncorrectly`.
- **Grouped updates:** Protect 7.4 can send one device update for several devices at once. Each device now receives its update; before, such updates were ignored.
- **Video mode:** the editor describes the new `antiFlicker` camera video mode.

## 1.1.25 Nov 2026

- **Cerebrum Ultimate:** UniFi Network (devices and clients, read on demand), the Network presence node (home/away, clients joining and leaving) and UniFi Access (door position and Access events) are published to Cerebrum Ultimate, read-only, when Cerebrum is installed in the same Node-RED. MCP clients can read them through the Cerebrum MCP server. No configuration is needed; nothing can be commanded through this link. See the [Cerebrum Ultimate documentation](https://www.maxsupervibe.com/docs/cerebrum-ultimate/).
- **Documentation:** README and documentation links now point to www.maxsupervibe.com.

## 1.1.24 Nov 2026

- **LPR delay:** Protect camera LPR no longer waits for the event to end when Protect reads the plate more than about 6 seconds after detecting the vehicle. While the event is open and no plate has been emitted, the node now checks once per second, for up to 60 seconds.
- **LPR partial updates:** event updates that carry only the changed fields (for example only `end`) are now accepted for an event the node is already tracking, so the final read is no longer skipped.

## 1.1.23 Oct 2026

- **Release:** publishes the 1.1.22 changes to npm. 1.1.22 was not published to npm. No other code changes.

## 1.1.22 Oct 2026

- **LPR plate text:** Protect camera LPR now emits the plate Protect matches across the whole vehicle track (`matchedName`, the plate shown in the Protect UI) instead of the single-frame OCR text, which was often truncated or misread (for example `4II0` instead of `ES950HD`) and broke exact plate comparisons in flows. Events without a matched plate still use the OCR text.

## 1.1.21 Oct 2026

- **Release:** publishes the 1.1.20 changes to npm. 1.1.20 was not published to npm. No other code changes.

## 1.1.20 Oct 2026

- **Protect API 7.3 events:** added **Camera → Receive Events → Digital Input** (ONVIF camera digital inputs, `true` when the circuit closes) and **Alarm Hub → Receive Events → Hub Tamper** (`true` when the hub enclosure is tampered, `false` when restored). Alarm Hub event help texts are now shown in the editor.
- **Sensor event list:** sensors that report feature flags (Protect 7.3 and later) show only the events they support. A saved event stays selectable; older Protect versions keep the full list.
- **Alarm Manager webhook:** added **NVR → Trigger Alarm Manager Webhook**, which triggers the alarms configured with the same webhook ID.
- **POS transactions:** added **Camera → Send POS Transaction**, which reads the transaction from `msg.payload`, validates the required fields and records it as a camera event overlaid on the footage.
- **Registry discovery:** `npm run registry:discover:*` resolves `latest` again now that the developer portal no longer serves a `latest` path.

## 1.1.19 Oct 2026

- **Network event stream per site:** the experimental Network WebSocket now connects to the site of each listening node instead of always using `default`, and delivers each event only to nodes of that site. A site that cannot be resolved still falls back to `default`; a site's stream closes when its last listener is removed.
- **Live stream resilience:** Protect, Access and Network WebSockets now send a heartbeat ping every 30 seconds and close connections that stop answering, so silently dropped streams reconnect. Reconnects back off from 5 to 60 seconds and reset after a successful connection. Access no longer schedules a reconnect after closing its stream on purpose.
- **Maintenance:** `npm test` syntax-checks every runtime JavaScript file automatically, and the unused `main` entry was removed from `package.json`.

## 1.1.18 Oct 2026

- **Protect alarm state:** added **Read Alarm State** for Alarm Hubs (boolean armed state) and NVRs (local Alarm Manager status string), with periodic reads and an updated importable example. Missing or unsupported state produces an error rather than a disarmed reading.
- **Protect live alarm state:** added **Armed** and **Alarm status (local)** observables; accept Alarm Hubs represented as Link Stations, merge partial state updates and avoid replaying alarm state for unrelated patches.
- **Protect API diagnostics:** errors expose HTTP status, method, endpoint and a bounded, redacted API message. Authentication and permission hints distinguish 401/403 from 400 responses; arm profile commands still require the local Alarm Manager.

## 1.1.17 Sept 2026

- **Startup and missing readings:** Protect, Access and Network device nodes now suppress initial state snapshots and missing, null or undefined payloads by default. The new advanced **Emit startup states and undefined payloads** checkbox explicitly enables these outputs; existing flows default to disabled. Valid false and zero readings remain enabled.
- **Key Fob and Protect observables:** missing readings no longer replay the previous value, and unrelated events no longer produce a fallback message for a selected observable.
- **Output filtering:** shared filtering also suppresses missing payloads from Presence, Clients Control and Restart result outputs. Added regression coverage for the default and opt-in behavior and documented the setting.

## 1.1.16 Sept 2026

- **Protect capabilities and events:** audited all Protect resource families against the current official API. Key Fob events now show Arm (1), Night (2), Disarm (3), Panic (4), Left, and Right; Camera, Sensor, Relay, and Alarm Hub selectors include their previously missing official event families; and Alarm Hub output triggering is available as a dedicated action. Changing **Control** now clears the previous device selection before loading the new device family.
- **Access capability selection:** changing **Connection** or **Control** now clears the previous device before loading the new inventory, and stale device-list responses can no longer overwrite the latest selection. Doorbell actions are filtered after every device selection and now recognize Intercom, Reader Pro, and G2/G3 Reader Pro model identifiers while continuing to exclude Intercom Viewer.
- **Faster LPR delivery:** OCR lookups start at vehicle detection and live OCR bypasses pending lookups; configured LPR sessions are prepared at deploy and reused across reads. The first available text is sent immediately, followed by bounded background refinements. Corrected text and increased OCR confidence emit a new message with the plate string in `msg.payload`; `confidence` and `isUpdate` remain supporting metadata.
- **Concise editor:** added a few short tips with a light-blue background for local credentials, known plates, history and alert thresholds. Protect actions needing local credentials show only the API-key permission sentence below Action; detailed guidance remains in HTML help.
- **Guided setup:** added **Verify Connection** to all three configurations, using current editor values and safe reuse of saved credentials. Results explain reachability, certificates, authentication and read permissions. Inline notes stay minimal; detailed requirements and examples are in the HTML help.
- **Protect detections:** added **Receive Events with Photo** for exact recorded-event thumbnails, **Read Recent Detections** with type/time filters and bounded pagination, and optional **Known plates** names across LPR, event photos and history. Queues and duplicate caches are bounded; late responses are discarded after close.
- **Access monitoring:** added **Door Open Too Long**, based on the physical DPS with shared 5-second polling, a configurable threshold and closure recovery. Missing sensors and controller errors never become open-door alerts.
- **Network monitoring:** added debounced **Device Offline / Restored** and **Monitor Internet and WAN**. Internet health and native WAN transitions stay distinct; reads are scoped to the selected site, shared per connection and active independently of WebSocket state. Local API limitations are explained in help and errors.
- **Examples:** added importable flows for LPR and guided monitoring, including named plates, event photos and recent detections, with separate result/error Debug outputs.
- **Optional local account:** Protect, Network, and Access configuration nodes now offer **Local User** and **Local Password**, with product-specific help. Protect shares the account for LPR and recorded-event operations while accepting complete per-request overrides. Network Internet/WAN monitoring can use a shared local session when the API key is rejected by local endpoints. Access continues to use its API token.
- **Protect LPR:** added **Camera → Receive Events → License Plate (LPR)** to emit recognized plate text, event details and available OCR confidence. Supports legacy and Protect 6 thumbnail metadata, multiple plates, delayed OCR and duplicate suppression within an event. The shared Protect connection's optional local account enables retrieval of text omitted by the official live event schema.
- **Protect event selection:** preserve camel-case observable IDs so smart-detection and sensor events match the editor's saved selection correctly.

## 1.1.14 Sept 2026

- **Access Cancel Doorbell:** fixed active calls being reported as `no ring` after 25 seconds when system-log polling overwrote WebSocket tracking. Live calls now retain their request ID and full tracking window. Logs are applied chronologically, and delayed entries cannot revive completed calls or clear newer ones.

## 1.1.13 Sept 2026

- **Protect recorded events for Cerebrum/KNX AI:** Protect config nodes can optionally use a dedicated local UniFi OS account to query recorded camera events and retrieve the JPEG thumbnail for an exact event. The shared provider exposes normalized, paginated history operations without leaking credentials, cookies, private URLs, or raw controller responses to the assistant.

## 1.1.9 Sept 2026

- **Protect Alarm Manager:** NVR controls can now list and select Protect Arm Profiles, then arm or disarm the local Alarm Manager through the official Protect API.

## 1.1.8 Aug 2026

- **Automatic KNX AI camera adapter:** Protect config nodes now register camera catalogs, connectivity state, supported object classifications, direct snapshots, and motion/smart-detection events through the vendor-neutral KNX AI runtime registry. KNX AI discovers the installed integration without camera-node wiring and can create generic person, animal, vehicle, face, license-plate and package watches as well as named line/zone notifications. Chat snapshots use standard quality by default; full-HD is requested only when the camera advertises support, with one automatic standard-quality retry on transient gateway errors. Protect's offline and rate-limit responses are reported explicitly instead of being reduced to a generic HTTP error.

## 1.1.6

- **Network unofficial event stream:** fixed WebSocket startup failing with `API_KEY_HEADER is not defined` after upgrading to 1.1.5 ([#19](https://github.com/Supergiovane/node-red-contrib-unifi-ultimate/issues/19)).

## 1.1.5

- **Protect configuration:** removed the advanced **API Header** field. UniFi Protect authentication now always uses the official `X-API-Key` header automatically, reducing configuration errors for end users. Existing flows continue to work without changes.
- **API authentication hardening:** Protect and Network request helpers now enforce the official `X-API-Key` header and prevent per-request options from accidentally replacing the configured API key.

## 1.1.4

- **Presence Detection:** added an **Identify by** choice. Existing flows continue to match the exact UniFi client ID, while the new **Client name** mode resolves active clients by alias/display name/hostname on every poll so devices using private or rotating MAC addresses can still be recognized. The selected name is shown in a read-only **Match name** field; the editable node **Name** field was removed to avoid ambiguity. The editor also preserves saved client and network selections when they are temporarily absent from the controller response instead of silently clearing them on save.
- **Editor selection safety:** Network Device, Protect Device, Access Device, and Restart now retain configured devices that are offline, temporarily unavailable, or missing during an API error. Missing entries are shown as <code>saved; currently unavailable</code> and remain persisted across editor saves.

## 1.1.3

- **Protect Device:** added Bridge, Link Station, Alarm Hub, Key Fob, Relay, Siren, and Speaker resources with state/event support. Added explicit siren play/stop/test, relay output control, and speaker sound-test actions.
- **Access Device:** added read-only Visitor, Access Policy, Schedule, Holiday Group, Door Group, and Recent System Log resources, plus door-group topology reads.

## 1.1.2

- **Network Device:** added read-only Site actions to list configured networks, Wi-Fi broadcasts, WAN interfaces, VPN servers, site-to-site VPN tunnels, and existing guest vouchers through the official Network integration API.

## 1.1.1

- **Docs:** new Max Supervibe README banner and app-icon logo.

## 1.1.0

- **Clients Control → Enable/Disable port**: fixed a bug where re-enabling a port that was on a non-default VLAN restored it to the default LAN (VLAN 1) instead of its original network. Disabling a port rewrites its native network and VLAN settings (mirroring the UniFi UI), which lost the port's configuration. The **config node** now keeps a persistent, always-refreshed cache of each switch port's _last known enabled_ override — seeded at startup by reading every site's devices, refreshed on **every** device read, and saved to disk (in the Node-RED user directory) so it survives restarts. Re-enabling a port restores that whole snapshot, so every property — the VLAN and anything else, including modifiable properties UniFi may add in the future — comes back exactly as it was. When the port had no override while enabled, re-enabling removes the override so the port reverts to its port-profile / device defaults. Only when the port has never been seen enabled (e.g. it was already disabled before this plugin ever ran) does it fall back to a best-effort revert with the site default native network. Verified against a live controller: disabling a port really does clear its `native_networkconf_id`, and writing back the remembered override restores the exact VLAN (and every other property). Fixes [#13](https://github.com/Supergiovane/node-red-contrib-unifi-ultimate/issues/13).

## 1.0.11

> ⚠️ **Breaking change.** The standalone **Client Watcher** node added in 1.0.10 has been **removed** and folded into the **Presence Detection** node as a new mode. If you placed a `unifi-network-client-watcher` node, recreate it as a Presence Detection node with **Watch by = Network (join/leave)** and select the same network.

- **Presence Detection → "Client Watcher"**: the node now has a **Watch by** selector:
  - `Single client (presence)` — the existing behaviour (one client, boolean present/away, hysteresis, resend).
  - `Network (join/leave)` — watches a network/VLAN (e.g. **Guest**) and emits a `joined`/`left` event per client, with the device name. This replaces the standalone Client Watcher node and shares the same polling engine as presence mode. Implements [#11](https://github.com/Supergiovane/node-red-contrib-unifi-ultimate/issues/11).
- Network mode applies an **automatic debounce**: a client must be seen present/absent for a couple of consecutive polls before an event fires. This absorbs the transient flapping UniFi shows while it classifies a freshly connected client onto its network, which previously caused **duplicated join/leave notifications**. Polling cadence and debounce use built-in defaults, so the only field to set is the network. Verified against a live controller: a new client can appear in the UniFi data with no network for ~30–60s before being classified, so a `joined` event can lag the physical connection — a controller-side limitation that cannot be avoided by polling (the real-time event websocket carries no usable data on the tested controller).

## 1.0.10

- New **Client Watcher** node (UniFi Network): watches a selected network/VLAN (for example the **Guest** network) and emits a message whenever a client **joins** or **leaves** it, including the device name. The network is picked from a dropdown of the networks configured on your controller. A **Watch by** selector keeps room for future watch criteria (today only `Network Join/Leave`). Output 1 carries the event (`msg.eventName` is `joined`/`left`, device name in `msg.deviceName`, full details in `msg.payload`); Output 2 is the error output. The poll interval is configurable, and an optional **Emit current clients on start** switch reports already-connected clients at deploy. Implements [#11](https://github.com/Supergiovane/node-red-contrib-unifi-ultimate/issues/11).

## 1.0.9

> ⚠️ **Breaking changes** — see the marked items below. The internal node type id is unchanged (`unifi-network-control-poe`), so existing nodes keep working and single-target nodes migrate automatically to a one-entry list, but the **POE node output shape changed** and the **client list contents changed**.

- **Control POE → renamed to "Clients Control"** and reworked to control a **list of targets** instead of a single one. Pick a target (a switch port, or a client whose uplink switch/port is resolved automatically) and use **Add to list**; the configured action runs on every target in the list. Existing single-target nodes are migrated automatically. The palette/editor label changes but the node type id is unchanged, so wiring is preserved.
- New **Control** selector on the Clients Control node:
  - `PoE` — the existing PoE actions (PoE controlled by `msg.payload`, Enable PoE, Disable PoE, Power Cycle, and Emit Power Consumption — the latter only with a single target).
  - `Enable/Disable port` — administratively enables or disables the whole switch port, exactly like the UniFi **Port State** toggle. Disabling cuts all traffic and PoE on the port. Implemented through the UniFi port override `forward` field (verified against the controller): Disable writes the same bundle as the UI (`forward=disabled` + VLAN block + native cleared + port security on); Enable reverts a disabled port and restores VLAN/native, leaving already-enabled ports untouched.
- 🔴 **Breaking — POE/port output is now a single summary message.** Output 1 emits `{ action, total, ok, failed, results[] }` (one entry per target, each with `ok` or `error`) instead of the raw API response. Flows that read fields such as `msg.payload.portIdx` from the old single-target node must be updated. The `Emit Power Consumption` action keeps its original per-port message shape.
- 🔴 **Breaking — Client list resolution rewritten.** The Client picker now resolves the attached switch and port from the authoritative UniFi uplink data (each device's own uplink, and each wired client's `sw_mac`/`sw_port`), mirroring the UniFi UI. As a result: UniFi devices (APs, downstream switches, LTE failover, …) are now listed **by name**; switches are no longer shown as bogus clients with wrong ports; entries show the user-defined name (or MAC when none). Wi‑Fi‑only clients (no switch port) are no longer listed, since they cannot be PoE/port controlled.
- UniFi Network **Restart**: fixed the **Devices** filter box, which did not filter the list (a CSS `!important` rule overrode jQuery's inline hide). Filtering now works, and the `All`/`None` buttons act only on the visible (matching) devices.
- Clients Control editor: grouped the target picker (Search by / Switch / Client / Port / Add) into a distinct boxed area, and the **Client** field now opens empty so reopening the node no longer triggers a pointless switch/port lookup.

## 1.0.7

- UniFi Network **Presence Detection**: added an optional **Resend (s)** field. When set above `0`, the node re-emits the last known presence value on that cadence even when it has not changed — useful to keep a dashboard or home-automation system in sync. Resent messages carry `msg.eventName = "repeat"` (and `source: "repeat"` in the metadata) so they can be told apart from real state changes. Leave it at `0` to disable (default), preserving the previous behaviour.

## 1.0.6

- New **Restart** node (UniFi Network): performs one of two mutually exclusive bulk actions on a saved, editable list of devices. **Restart devices** reboots every selected switch/AP; **Power cycle PoE ports** power-cycles every port currently delivering PoE on the selected switches. By default switches and access points are pre-selected (gateways/consoles/cloud keys are listed but unchecked); you can add or remove any device. The node emits a single summary message on Output 1 with per-device (and per-port) results.
- UniFi Network client lists now show the **user-defined name** (e.g. "iPhone di Massimo") instead of the device-reported hostname when an alias is set. This applies wherever clients are listed, including the **Presence Detection** and **Control POE** node editors.
- UniFi Network **Presence Detection**: the client selector now marks **offline** clients with an explicit `(offline)` label so known-but-disconnected devices are easier to spot when choosing a target.

## 1.0.5

- UniFi Network, Protect, and Access config: fixed self-signed certificate handling. The connection failed with `DEPTH_ZERO_SELF_SIGNED_CERT` (for example on UniFi OS / UXG controllers) because the **Security** option was easy to misread. The checkbox is now **Allow self-signed certificate**, enabled by default — matching the way UniFi controllers normally present their certificate. Uncheck it only when your controller uses a CA-signed certificate and you want strict verification. Existing nodes keep their previous behaviour (the setting is still stored as `rejectUnauthorized`). (#10)

## 1.0.4

- UniFi Network, Protect, and Access config: added an optional **Port** field so you can connect to controllers that listen on a custom port instead of the default (for example UniFi OS server on `11443`). Leave it empty to keep the previous default (`443` for Network/Protect, `12445` for Access). A port written directly in the Controller field (`host:port`) still takes precedence. (#10)

## 1.0.3

- All nodes now have a **second output for errors**. When something goes wrong — connection problem, action not supported, timeout — the error message comes out of the second output instead of silently failing. Connect it to a debug node to see what happened, or wire it to a notification in your flow.

## 1.0.2

- UI: removed per-node `Timeout` fields and standardized request timeouts internally
- Config editors: aligned progressive field visibility with Node-RED stored node values on reopen
- UniFi Network, Protect, and Access Device: added optional periodic emission for read-only actions, hidden for event streams and write actions
- UniFi Network config: made the global PoE power polling interval optional and defaulted it to 15 seconds for existing nodes
- UniFi Network Device: added simple end-user actions for `Is Client Online`, `Count Online Clients`, `Read CPU`, `Read Memory`, `Read Uptime`, and `Create Guest Voucher`
- UniFi Network Device: added `Read Temperatures`, which normalizes switch/device thermal readings when the controller exposes them and falls back to legacy device stats where available
- UniFi Protect Sensor: added numeric observables for `Temperature`, `Humidity`, `Light Level`, and `Battery Level` (in addition to existing event-based observables)
- UniFi Access: expanded `Receive Events` with official event filters (doorbell, unlock, DPS, emergency, schedule, temporary unlock, visitor status, and remote-view families) while keeping `All` for full stream passthrough

## 1.0.0

- release stable `1.0.0`
- hardening runtime Node-RED: nel polling doorbell di UniFi Access sono state aggiunte protezioni esplicite sulle Promise async (`.catch(...)`) per evitare unhandled rejections e ridurre il rischio di crash del runtime
- migliorata la resilienza del bootstrap polling iniziale doorbell con gestione errori dedicata e logging tramite `node.warn(...)`

## 0.1.11

- Network config/runtime: added automatic fallback from official local `/v1` endpoints to legacy local Network endpoints when official routes are unavailable (improves compatibility with older local controller releases, including 7.x-era setups)
- editor UX: renamed capability field label from `Observable` to `Event` across Access, Network, and Protect device nodes for clearer terminology
- editor UX: normalized searchable selector widths and refresh-button alignment across device/client selectors in Access, Network Device, Network Presence, Network Control POE, and Protect nodes
- editor UX: removed the visual `Action options` row label from device-node forms while preserving dynamic capability fields behavior
- editor UX: updated help/info tip layout so capability help boxes span the full action-options row width
- editor styling: introduced `unifi-ultimate-info-tip` with blue palette styling for capability help boxes to match node branding
- node help text: updated wording to match the new UI labels and dynamic-field behavior

## 0.1.10

- added YouTube tutorial links with icon to README and every node help/editor panel
- simplified editor layouts with progressive field disclosure so each node reveals the next fields only after the previous main selection is made
- removed editor summary/detail cards from runtime nodes to keep node configuration panels cleaner
- removed connection preview cards from config node editors
- added a blocking wait popup while the Network Control POE editor loads and resolves client-based targets

## 0.1.9

- fixed HTTP response parsing so explicitly non-text payloads (including Protect camera snapshots) are returned as raw `Buffer` data instead of being coerced to utf8 strings
- centralized shared response body parsing in `nodes/utils/http-response-utils.js` for Access, Network, and Protect utilities
- improved JSON detection for `application/json` and `+json` media types while preserving JSON-shape fallback for unknown/text responses

## 0.1.8

- centralized UniFi Network observation logic in `unifi-network-config` (single shared timers/schedulers and event fan-out to runtime nodes)
- aligned runtime nodes to subscribe via config-node client registry (`addClient/removeClient`) instead of opening their own event channels
- Network Control POE: simplified actions to a single `Emit Power Consumption` observer mode with global poll interval from Network config
- fixed POE power reporting in Client search mode and improved fallback power extraction when official port power is missing
- updated node help HTML across touched nodes to reflect centralized fetch/event architecture and global POE polling
- added status timestamp formatting to runtime/config node statuses (`<status> (day X, HH:MM:SS)`)
- removed dead code paths tied to deprecated POE observe modes (`change` vs `interval`)

## 0.1.7

- Network Control POE: added `POE controlled by msg.payload` action and set it as the default for new nodes (`true` enables PoE, `false` disables PoE)
- editor UX: when client lists are loading/not populated, dependent derived fields stay disabled to prevent invalid selections
- fixed refresh-button spinner behavior so only the refresh icon spins (not the full button container)
- added accessibility labels (`title` and `aria-label`) to refresh buttons in node editors
- moved shared editor styles into `resources/editor/unifi-ultimate-editor-common.css` and aligned node HTML templates to use it
- refreshed README and node editor branding assets to official UniFi SVG logos
- updated Node-RED palette icons to the UniFi `U-logo-light` set with product badges (`N`, `A`, `P`), including a softer badge color palette

## 0.1.6

- added `msg.topic` (node name) across runtime node outputs
- replaced `msg.friendlyName` with `msg.deviceName` (remembered/observed client or device name)
- replaced `payload.friendlyName` with `payload.deviceName` when `msg.payload` is an object
- added `msg.eventName` across runtime node outputs with the trigger/event name that produced each message
- UniFi Protect: when an observable matches an incoming event, the same event is now also propagated to the events output pin
- Protect/Access/Network editor: input pin visibility is now driven by registry stream capabilities (hidden only for actions that open event streams)
- BREAKING CHANGE: Protect and Access device nodes now use a single output pin (state and events share output 1)
- Presence Detection: input pin removed; polling/listening is always automatic
- removed the `"(OffLine)"` suffix from Network editor selectors to keep item names clean
- updated editor auto-name behavior so node `Name` changes only on manual list selection (not during list loading or programmatic value changes)
- updated README output documentation for `topic`, `deviceName`, and `eventName`
- stream-based `Receive Events` actions now expose an explicit `All` option so nodes can emit every event for the selected device/client
- Network Device: added experimental `Receive Events (Unofficial Stream)` capability (non-official websocket endpoint, emits all events with `All` only)
- Network Control POE: added power-observe actions (`Emit Power Consumption at change` and `Emit Power Consumption at fixed intervals`) with minimum interval 5 seconds and hidden input pin in observe mode
- Network Control POE: added `msg.payload.portPowerW`, `msg.payload.powerConsumptionSwitchTotal`, and aligned power metadata in `msg.details.unifiNetworkPoe.*`
- README/Help: added beta notice (< 1.0.0), output payload examples, and guaranteed vs optional power-field documentation

## 0.1.5

- BREAKING CHANGE: runtime nodes no longer read or apply input message properties to override the configured target, action, payload, query, headers, parameters, or capability options. Incoming messages now only trigger the action configured in the node editor.
- improved editor usability with searchable device/client selectors and automatic node `Name` updates when selecting an item
- updated UniFi Network PoE handling, including client-based targeting and switch/port resolution where UniFi exposes attachment data
- enriched UniFi Network port selectors with connected client names when available
- added registry discovery scripts and report suggestions for maintainers
- refreshed README and node help text to reflect the current user-facing behavior

## 0.1.4

- fixed ring handling for UniFi Access doorbell trigger/cancel

## 0.1.2

- UniFi Protect: added `Read Application Info` capability on NVR (`GET /v1/meta/info`)
- UniFi Protect: added Sensor observable `Extreme Values` mapped to `sensorExtremeValues` events
- UniFi Network: added site capability `Read Application Info` (`GET /v1/info`)
- UniFi Access: updated temporary lock rule editor/payload for current `custom` duration (`interval`) with legacy `ended_time` fallback
- UniFi Access editor UX: temporary lock rule inputs now adapt to selected rule type, with contextual help text and auto-refresh of dependent fields
- refreshed README and node help text to include the new capabilities
- updated Protect and Network node help HTML with the new action/observable details

## 0.1.1

- bumped package patch version from `0.1.0` to `0.1.1`
- updated README badges with npm/node/flows/docs/download/license coverage
- added YouTube badge to README using the same channel link as related project docs

## 0.1.0

- improved runtime hardening to reduce the risk of unhandled exceptions and Node-RED crashes, including safer async timer flows and websocket initialization guards
- added defensive fallback handling for `done` in node input handlers, with explicit `node.error(...)` fallback when `done` is not available
- restored node editor lists to standard selects (non-searchable) to remove listbox interaction flapping issues
- added automatic preselection of an existing `-config` node when dropping a new node with an empty connection field
- expanded inline code comments across runtime nodes, config nodes, registries, utils, and editor files for easier maintenance

## 0.1.0-pre.5

- added ready-to-import example flows for Protect sensor observe, Protect camera actions, Access door control, and Access intercom doorbell handling
- updated node help and README to match the current runtime behavior and capability labels
- confirmed `Receive Events` subscriptions start at deploy time for both Protect and Access nodes
- increased the shared UniFi Access safe-cancel ring tracking timeout from 60 seconds to 180 seconds

## 0.1.0-pre.2

- added first UniFi Access support with shared config node, door and Access device handling, notification events, and doorbell actions
- added controller-level safe cancel tracking for UniFi Access doorbells with a 60 second timeout
- filtered UniFi Access capabilities using the selected real device, hiding doorbell actions on unsupported devices such as Viewers
- filtered UniFi Protect capabilities using the selected real device, including PTZ, doorbell, and microphone-related actions
- improved dynamic editor behavior so device-specific capabilities and options reload coherently when the selected device changes
- simplified UniFi Access doorbell options to manual room name entry only
- refreshed node help, README, and package logo
