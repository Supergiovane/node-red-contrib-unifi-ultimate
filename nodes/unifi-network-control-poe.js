"use strict";

const {
    decodeScopedDeviceId,
    resolveScopedIdentifiers
} = require("./utils/unifi-network-device-registry");
const { extractNetworkData } = require("./utils/unifi-network-utils");
const {
    buildStatusTimestampText,
    appendStatusTimestamp,
    resolveNodeName,
    resolveDeviceName,
    extractDeviceNameFromPayload,
    attachDeviceNameToPayload,
    attachDetails,
    buildErrorOutputMessage,
    sendWithPayload
} = require("./utils/common-utils");
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
// How long a PoE "on" written by removing the port's poe_mode key is trusted
// over stat/device, which keeps reporting the old mode while the switch
// provisions.
const RECENT_POE_ON_TTL_MS = 90000;
// Ports whose PoE was turned on by removing the poe_mode key: `${mac}|${idx}`
// -> { mode, until }. Shared by every node: a MAC names one switch.
const recentPoeOn = new Map();

function normalizeString(value) {
    return String(value || "").trim();
}

function hasOwn(object, key) {
    return Boolean(object) && Object.prototype.hasOwnProperty.call(object, key);
}

// JSON with sorted keys, to compare two overrides whatever their key order.
function stableStringify(value) {
    if (Array.isArray(value)) {
        return `[${value.map(stableStringify).join(",")}]`;
    }
    if (value && typeof value === "object") {
        return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined)
            .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
    }
    return JSON.stringify(value === undefined ? null : value);
}

function findOverride(overrides, portIdx) {
    return (Array.isArray(overrides) ? overrides : []).find((port) => Number(port && port.port_idx) === portIdx) || null;
}

// Up to 1.1.33 turning PoE off on a port without an override created one
// with this fixed set of keys, which also pinned STP, link negotiation and
// port security over the port profile. Network 11 stores such an override
// with forward "all" and the site's default LAN as native network added
// (checked on 11.1.61). With those values only, the override was made by
// the node (UniFi's own editor writes many more keys), so the port had none
// before. Another native network is a real setting: not the node's.
const LEGACY_NODE_POE_OVERRIDE_KEYS = new Set([
    "port_idx", "portconf_id", "poe_mode", "port_security_mac_address", "stp_port_mode", "autoneg", "port_security_enabled",
    "forward", "native_networkconf_id"
]);

function isLegacyNodePoeOverride(override, defaultNativeId) {
    return Boolean(override)
        && Object.keys(override).every((key) => LEGACY_NODE_POE_OVERRIDE_KEYS.has(key))
        && hasOwn(override, "poe_mode")
        && override.stp_port_mode === true
        && override.autoneg === true
        && override.port_security_enabled === false
        && Array.isArray(override.port_security_mac_address)
        && override.port_security_mac_address.length === 0
        && (!hasOwn(override, "forward") || override.forward === "all")
        && (!hasOwn(override, "native_networkconf_id")
            || (Boolean(defaultNativeId) && override.native_networkconf_id === defaultNativeId));
}

// The bits of a port's poe_caps, as UniFi's own port editor reads them.
const POE_CAPS = {
    POE: 1,
    POE_PLUS: 2,
    PASSIVE_24V: 4,
    PASSTHROUGH_OPTIONAL: 8,
    PASSTHROUGH_ONLY: 16,
    POE_PLUS_PLUS: 32,
    POE_PLUS_PLUS_PLUS: 64
};

function hasPoeCap(port, bit) {
    return ((Number(port && port.poe_caps) || 0) & bit) === bit;
}

// UniFi offers "off" on every PoE port except those whose passthrough cannot
// be turned off.
function canTurnPoeOff(port) {
    return !hasPoeCap(port, POE_CAPS.PASSTHROUGH_ONLY);
}

// The mode PoE On writes when the node never saw the port giving power: the
// one UniFi offers on that port. A PoE passthrough port (the PoE out of an
// in-wall access point, of a UDB) has no "auto".
function defaultPoeOnMode(port) {
    const caps = Number(port && port.poe_caps) || 0;
    if (!caps || [POE_CAPS.POE, POE_CAPS.POE_PLUS, POE_CAPS.POE_PLUS_PLUS, POE_CAPS.POE_PLUS_PLUS_PLUS].some((bit) => hasPoeCap(port, bit))) {
        return "auto";
    }
    if (hasPoeCap(port, POE_CAPS.PASSTHROUGH_OPTIONAL) || hasPoeCap(port, POE_CAPS.PASSTHROUGH_ONLY)) {
        return "passthrough";
    }
    if (hasPoeCap(port, POE_CAPS.PASSIVE_24V)) {
        return "pasv24";
    }
    return "auto";
}

function recentPoeOnKey(deviceMac, portIdx) {
    const mac = normalizeString(deviceMac).toLowerCase();
    return mac ? `${mac}|${portIdx}` : "";
}

function noteRecentPoeOn(deviceMac, portIdx, mode) {
    const key = recentPoeOnKey(deviceMac, portIdx);
    if (key) {
        recentPoeOn.set(key, { mode: normalizeString(mode) || "auto", until: Date.now() + RECENT_POE_ON_TTL_MS });
    }
}

function getRecentPoeOn(deviceMac, portIdx) {
    const key = recentPoeOnKey(deviceMac, portIdx);
    const entry = key ? recentPoeOn.get(key) : null;
    if (!entry) {
        return "";
    }
    if (entry.until < Date.now()) {
        recentPoeOn.delete(key);
        return "";
    }
    return entry.mode;
}

// The PoE mode the controller's saved configuration gives the port: its own
// poe_mode key wins; without one, a port this node has just turned on by
// removing the key counts as on; otherwise the switch's report.
function configuredPoeMode(existing, sourcePort, deviceMac, portIdx) {
    const own = normalizeString(existing && existing.poe_mode);
    if (own) {
        return own;
    }
    return getRecentPoeOn(deviceMac, portIdx) || normalizeString(sourcePort && sourcePort.poe_mode);
}

function normalizeIdentifierKey(value) {
    const normalized = normalizeString(value).toLowerCase();
    return normalized ? normalized.replace(/[^a-z0-9]/g, "") : "";
}

function extractArrayPayload(payload) {
    const data = extractNetworkData(payload);
    if (Array.isArray(data)) {
        return data;
    }
    if (Array.isArray(payload)) {
        return payload;
    }
    if (payload && typeof payload === "object" && Array.isArray(payload.data)) {
        return payload.data;
    }
    return [];
}

function resolveDeviceId(configuredDeviceId) {
    return String(configuredDeviceId || "").trim();
}

function resolvePortIdx(configuredPortIdx) {
    const configured = Number(configuredPortIdx);
    if (Number.isFinite(configured) && configured >= 0) {
        return Math.trunc(configured);
    }

    return NaN;
}

function normalizeTargetEntry(entry) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return null;
    }
    const deviceId = String(entry.deviceId || "").trim();
    const portIdx = resolvePortIdx(entry.portIdx);
    if (!deviceId || !Number.isFinite(portIdx)) {
        return null;
    }
    return {
        deviceId,
        portIdx,
        clientId: String(entry.clientId || "").trim(),
        name: String(entry.name || "").trim()
    };
}

function parseConfiguredTargets(rawTargets, legacyDeviceId, legacyPortIdx, legacyName, legacyClientId) {
    let list = [];
    if (Array.isArray(rawTargets)) {
        list = rawTargets;
    } else if (typeof rawTargets === "string" && rawTargets.trim()) {
        try {
            const parsed = JSON.parse(rawTargets);
            list = Array.isArray(parsed) ? parsed : [];
        } catch (error) {
            list = [];
        }
    }

    const normalized = [];
    const seen = new Set();
    list.forEach((entry) => {
        const target = normalizeTargetEntry(entry);
        if (!target) {
            return;
        }
        const key = target.deviceId + "|" + target.portIdx;
        if (seen.has(key)) {
            return;
        }
        seen.add(key);
        normalized.push(target);
    });

    if (normalized.length === 0) {
        // Migrate a legacy single-target node into a one-entry list so existing
        // flows keep working after the upgrade to a clients list.
        const legacy = normalizeTargetEntry({
            deviceId: legacyDeviceId,
            portIdx: legacyPortIdx,
            name: legacyName,
            clientId: legacyClientId
        });
        if (legacy) {
            normalized.push(legacy);
        }
    }

    return normalized;
}

function resolveConfiguredAction(value) {
    const normalized = String(value || "").trim();
    const lower = normalized.toLowerCase();
    const upper = normalized.toUpperCase();

    if (["msgpayload", "payload", "poecontrolledbymsgpayload"].includes(lower)) {
        return {
            type: "poeModeFromPayload",
            payloadAction: "POE_CONTROLLED_BY_MSG_PAYLOAD"
        };
    }

    if (["emitpowerconsumption", "emit_power_consumption"].includes(lower)) {
        return {
            type: "observePower",
            payloadAction: "EMIT_POWER_CONSUMPTION"
        };
    }

    if (!upper || ["CYCLE", "POWER_CYCLE"].includes(upper)) {
        return {
            type: "powerCycle",
            payloadAction: "POWER_CYCLE"
        };
    }

    if (["ENABLE", "ON", "POWER_ON", "ENABLE_POE", "AUTO"].includes(upper)) {
        return {
            type: "poeMode",
            payloadAction: "ENABLE_POE",
            poeMode: "auto"
        };
    }

    if (["DISABLE", "OFF", "POWER_OFF", "DISABLE_POE"].includes(upper)) {
        return {
            type: "poeMode",
            payloadAction: "DISABLE_POE",
            poeMode: "off"
        };
    }

    return {
        type: "powerCycle",
        payloadAction: upper
    };
}

function resolveControlType(value) {
    return String(value || "poe").trim().toLowerCase() === "port" ? "port" : "poe";
}

function resolvePortConfiguredAction(value) {
    const normalized = String(value || "").trim();
    const lower = normalized.toLowerCase();
    const upper = normalized.toUpperCase();

    if (["msgpayload", "payload", "poecontrolledbymsgpayload", "portcontrolledbymsgpayload"].includes(lower)) {
        return {
            type: "portFromPayload",
            payloadAction: "PORT_CONTROLLED_BY_MSG_PAYLOAD"
        };
    }

    if (["DISABLE", "OFF", "POWER_OFF", "DISABLE_PORT"].includes(upper)) {
        return {
            type: "portForward",
            payloadAction: "DISABLE_PORT",
            forward: "disabled"
        };
    }

    // Anything else (Enable/On and the empty default) enables the port. Enabling
    // restores forwarding of all networks on the port override.
    return {
        type: "portForward",
        payloadAction: "ENABLE_PORT",
        forward: "all"
    };
}

function resolveEffectiveConfiguredAction(controlType, value) {
    return controlType === "port"
        ? resolvePortConfiguredAction(value)
        : resolveConfiguredAction(value);
}

function resolvePayloadBoolean(value) {
    if (typeof value === "boolean") {
        return value;
    }

    if (typeof value === "number") {
        if (value === 1) {
            return true;
        }
        if (value === 0) {
            return false;
        }
        return null;
    }

    if (typeof value === "string") {
        const normalized = value.trim().toLowerCase();
        if (["true", "1", "on", "enable", "enabled"].includes(normalized)) {
            return true;
        }
        if (["false", "0", "off", "disable", "disabled"].includes(normalized)) {
            return false;
        }
        return null;
    }

    return null;
}

function resolveNumericPortIndex(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.trunc(parsed) : NaN;
}

function summarizeSelectedPort(port) {
    const item = port && typeof port === "object" && !Array.isArray(port)
        ? port
        : null;
    if (!item) {
        return null;
    }

    const idx = resolveNumericPortIndex(item.idx);
    const power = Number(item.poePowerW);

    return {
        idx: Number.isFinite(idx) ? idx : undefined,
        name: normalizeString(item.name),
        state: normalizeString(item.state),
        poeState: normalizeString(item.poeState),
        poeEnabled: normalizeString(item.poeEnabled),
        poePowerW: Number.isFinite(power) ? power : undefined,
        connectedClientNames: Array.isArray(item.connectedClientNames)
            ? item.connectedClientNames.map((entry) => normalizeString(entry)).filter(Boolean)
            : undefined
    };
}

module.exports = function(RED) {
    function UnifiNetworkControlPoeNode(config) {
        RED.nodes.createNode(this, config);

        const node = this;
        node.name = config.name;
        node.server = RED.nodes.getNode(config.server);
        // The node now controls a list of targets (deviceId + portIdx). Legacy
        // single-target nodes are migrated into a one-entry list.
        node.targets = parseConfiguredTargets(
            config.targets,
            config.deviceId,
            config.portIdx,
            config.deviceName,
            config.clientLookupId
        );
        const primaryTarget = node.targets[0] || null;
        // Keep deviceId/portIdx pointing at the first target so the existing
        // single-port power-observation path keeps working unchanged.
        node.deviceId = primaryTarget ? primaryTarget.deviceId : (config.deviceId || "");
        node.portIdx = primaryTarget ? primaryTarget.portIdx : config.portIdx;
        node.deviceName = resolveDeviceName(primaryTarget ? primaryTarget.name : config.deviceName);
        node.controlType = resolveControlType(config.controlType);
        node.action = config.action || "msgPayload";
        node.timeout = DEFAULT_REQUEST_TIMEOUT_MS;
        node.isPowerObserving = false;
        node.lastObservedPowerW = undefined;
        node.hasObservedPower = false;

        function setNodeStatus(status) {
            if (!status || typeof status !== "object" || Array.isArray(status)) {
                return;
            }
            node.status({
                ...status,
                text: appendStatusTimestamp(status.text)
            });
        }

        function resolvePowerObservationIntervalSeconds() {
            const configured = Number(node.server && node.server.powerObservationIntervalSeconds);
            if (Number.isFinite(configured) && configured >= 1) {
                return Math.trunc(configured);
            }
            return 15;
        }

        function resolveOutputDeviceName(payload) {
            const extracted = extractDeviceNameFromPayload(payload);
            if (extracted) {
                node.deviceName = extracted;
                return extracted;
            }

            return resolveDeviceName(node.deviceName);
        }

        function decorateOutputMessage(outputMsg, payload, eventName) {
            const nodeName = resolveNodeName(node.name);
            const resolvedDeviceName = resolveOutputDeviceName(payload);
            outputMsg.topic = nodeName;
            outputMsg.deviceName = resolvedDeviceName || undefined;
            outputMsg.eventName = String(eventName || "").trim() || undefined;
            outputMsg.payload = attachDeviceNameToPayload(outputMsg.payload, resolvedDeviceName);
        }

        function buildMetadata(deviceId, payloadAction, portIdx, extra) {
            // The emitted metadata keeps both the scoped ids and the exact action
            // that ended up being accepted by the controller.
            const scoped = decodeScopedDeviceId(deviceId);
            const nodeName = resolveNodeName(node.name);
            const resolvedDeviceName = resolveOutputDeviceName(null);
            return {
                nodeType: "poe-control",
                name: nodeName || undefined,
                deviceName: resolvedDeviceName || undefined,
                deviceId,
                siteId: scoped.siteId || undefined,
                resourceId: scoped.resourceId || undefined,
                action: payloadAction,
                portIdx,
                ...(extra || {})
            };
        }

        function actionOpensPowerObservation(action) {
            return action && action.type === "observePower";
        }

        function resolveActionFromMessage(action, msg) {
            if (!action) {
                return action;
            }

            const payload = msg && typeof msg === "object" ? msg.payload : undefined;

            if (action.type === "poeModeFromPayload") {
                const payloadBoolean = resolvePayloadBoolean(payload);
                if (payloadBoolean === true) {
                    return { type: "poeMode", payloadAction: "ENABLE_POE", poeMode: "auto" };
                }
                if (payloadBoolean === false) {
                    return { type: "poeMode", payloadAction: "DISABLE_POE", poeMode: "off" };
                }
                throw new Error("When action is 'POE controlled by msg.payload', msg.payload must be true/false.");
            }

            if (action.type === "portFromPayload") {
                const payloadBoolean = resolvePayloadBoolean(payload);
                if (payloadBoolean === true) {
                    return { type: "portForward", payloadAction: "ENABLE_PORT", forward: "all" };
                }
                if (payloadBoolean === false) {
                    return { type: "portForward", payloadAction: "DISABLE_PORT", forward: "disabled" };
                }
                throw new Error("When action is 'Port controlled by msg.payload', msg.payload must be true/false.");
            }

            return action;
        }

        function formatPowerText(powerW) {
            const numeric = Number(powerW);
            if (!Number.isFinite(numeric)) {
                return "n/a";
            }
            return String(Math.round(numeric * 1000) / 1000);
        }

        function hasPowerChanged(previousPowerW, nextPowerW) {
            const previous = Number(previousPowerW);
            const next = Number(nextPowerW);
            if (!Number.isFinite(previous) && !Number.isFinite(next)) {
                return false;
            }
            if (!Number.isFinite(previous) || !Number.isFinite(next)) {
                return true;
            }
            return Math.abs(previous - next) >= 0.001;
        }

        // `shared` lets the targets of one message read the client list and
        // the site's devices once, instead of once per target.
        async function fetchSelectedPortSummary(deviceId, portIdx, shared) {
            if (!node.server || typeof node.server.fetchDevicePorts !== "function") {
                return {
                    selectedPort: null,
                    powerConsumptionSwitchTotal: undefined
                };
            }

            try {
                const ports = await node.server.fetchDevicePorts(deviceId, shared);
                if (!Array.isArray(ports)) {
                    return {
                        selectedPort: null,
                        powerConsumptionSwitchTotal: undefined
                    };
                }

                const wantedIdx = resolveNumericPortIndex(portIdx);
                const selected = ports.find((entry) => resolveNumericPortIndex(entry && entry.idx) === wantedIdx);
                const totalPower = ports.reduce((sum, entry) => {
                    const power = Number(entry && entry.poePowerW);
                    if (!Number.isFinite(power)) {
                        return sum;
                    }
                    return sum + power;
                }, 0);
                const totalPowerCount = ports.reduce((count, entry) => {
                    const power = Number(entry && entry.poePowerW);
                    return Number.isFinite(power) ? count + 1 : count;
                }, 0);
                const normalizedTotal = Math.round(totalPower * 1000) / 1000;
                return {
                    selectedPort: summarizeSelectedPort(selected),
                    powerConsumptionSwitchTotal: totalPowerCount > 0 && Number.isFinite(normalizedTotal)
                        ? normalizedTotal
                        : undefined
                };
            } catch (error) {
                return {
                    selectedPort: null,
                    powerConsumptionSwitchTotal: undefined
                };
            }
        }

        async function fetchLegacySiteName(siteId) {
            const normalizedSiteId = normalizeString(siteId);
            if (!normalizedSiteId || typeof node.server.executeLegacyNetworkRequest !== "function") {
                return "";
            }

            const response = await node.server.executeLegacyNetworkRequest({
                path: "/api/self/sites",
                method: "GET",
                timeout: node.timeout
            });
            if (response.statusCode < 200 || response.statusCode >= 300) {
                throw new Error(`Unable to load UniFi legacy sites (${response.statusCode}).`);
            }

            const sites = extractArrayPayload(response.payload);
            const matched = sites.find((site) => {
                return [
                    site && site.external_id,
                    site && site._id,
                    site && site.id,
                    site && site.name,
                    site && site.desc
                ].some((value) => normalizeString(value) === normalizedSiteId);
            });

            return normalizeString(matched && matched.name);
        }

        async function fetchOfficialDevice(scoped) {
            const response = await node.server.executeNetworkRequest({
                path: `/v1/sites/${encodeURIComponent(scoped.siteId)}/devices/${encodeURIComponent(scoped.resourceId)}`,
                method: "GET",
                timeout: node.timeout
            });
            if (response.statusCode < 200 || response.statusCode >= 300) {
                return null;
            }

            const data = extractNetworkData(response.payload);
            return data && typeof data === "object" && !Array.isArray(data)
                ? data
                : null;
        }

        async function fetchLegacyDevices(legacySiteName) {
            const response = await node.server.executeLegacyNetworkRequest({
                path: `/api/s/${encodeURIComponent(legacySiteName)}/stat/device`,
                method: "GET",
                timeout: node.timeout
            });
            if (response.statusCode < 200 || response.statusCode >= 300) {
                throw new Error(`Unable to load UniFi legacy devices (${response.statusCode}).`);
            }

            return extractArrayPayload(response.payload);
        }

        function findLegacyDevice(devices, scoped, officialDevice) {
            const wantedKeys = new Set();
            [
                scoped.resourceId,
                officialDevice && officialDevice.id,
                officialDevice && officialDevice.deviceId,
                officialDevice && officialDevice.device_id,
                officialDevice && officialDevice.macAddress,
                officialDevice && officialDevice.mac_address,
                officialDevice && officialDevice.mac
            ].forEach((value) => {
                const key = normalizeIdentifierKey(value);
                if (key) {
                    wantedKeys.add(key);
                }
            });

            return devices.find((device) => {
                return [
                    device && device._id,
                    device && device.id,
                    device && device.device_id,
                    device && device.mac
                ].some((value) => wantedKeys.has(normalizeIdentifierKey(value)));
            }) || null;
        }

        function buildPortOverrides(device, portIdx, patch, commits, errors) {
            const sourceOverrides = Array.isArray(device && device.port_overrides)
                ? device.port_overrides
                : [];
            const portOverrides = sourceOverrides.map((port) => ({ ...port }));
            const existing = portOverrides.find((port) => Number(port && port.port_idx) === portIdx);

            const sourcePort = Array.isArray(device && device.port_table)
                ? device.port_table.find((port) => Number(port && port.port_idx) === portIdx)
                : null;

            // `patch` may be a function so callers can decide the change based on
            // the current override (e.g. only re-enable a port that is actually
            // disabled, without clobbering its VLAN/forward configuration). The
            // live port_table entry and the whole device are passed too so callers
            // can read state the override does not carry (e.g. the device MAC used
            // to look up the remembered pre-disable override).
            let resolvedPatch = typeof patch === "function" ? patch(existing || null, sourcePort || null, device) : patch;
            // `__commit` runs once the write is saved (or when nothing had to be
            // written): it receives the saved port overrides. `__minimalNew`
            // creates a missing override with only port_idx (and the port's
            // profile), so it pins nothing else over the port profile.
            // `__error` refuses the change for this port only.
            let minimalNew = false;
            if (resolvedPatch && typeof resolvedPatch === "object") {
                const { __commit, __minimalNew, __error, ...rest } = resolvedPatch;
                if (__error) {
                    if (errors instanceof Map) {
                        errors.set(portIdx, __error);
                    }
                    return portOverrides;
                }
                if (typeof __commit === "function" && Array.isArray(commits)) {
                    commits.push(__commit);
                }
                minimalNew = __minimalNew === true;
                resolvedPatch = rest;
            }
            if (!resolvedPatch || Object.keys(resolvedPatch).length === 0) {
                return portOverrides;
            }

            // Wholesale restore: replace the entire override for this port with the
            // provided snapshot (used to bring a port back to its exact pre-disable
            // config). Falls back to a plain push when there was no override yet.
            if (resolvedPatch.__replaceOverride) {
                const replacement = { ...resolvedPatch.__replaceOverride, port_idx: portIdx };
                if (existing) {
                    portOverrides[portOverrides.indexOf(existing)] = replacement;
                } else {
                    portOverrides.push(replacement);
                }
                return portOverrides;
            }

            // Wholesale removal: drop the override entirely so the port reverts to
            // its port-profile / device defaults (used when the port had no
            // override before this node disabled it).
            if (resolvedPatch.__removeOverride) {
                return portOverrides.filter((port) => Number(port && port.port_idx) !== portIdx);
            }

            if (existing) {
                Object.assign(existing, resolvedPatch);
                return portOverrides;
            }

            if (minimalNew) {
                portOverrides.push({
                    port_idx: portIdx,
                    ...(sourcePort && sourcePort.portconf_id ? { portconf_id: sourcePort.portconf_id } : {}),
                    ...resolvedPatch
                });
                return portOverrides;
            }

            portOverrides.push({
                port_idx: portIdx,
                portconf_id: sourcePort && sourcePort.portconf_id,
                port_security_mac_address: [],
                stp_port_mode: true,
                autoneg: true,
                port_security_enabled: false,
                ...resolvedPatch
            });
            return portOverrides;
        }

        async function applyLegacyPortOverridePatch(deviceId, scoped, portIdx, patch, statusText, metaExtra) {
            const result = await applyLegacyPortOverridePatches(deviceId, scoped, [{ portIdx, patch }], statusText, metaExtra);
            if (result.failed && result.failed.has(portIdx)) {
                throw new Error(result.failed.get(portIdx));
            }
            return result;
        }

        // Shared path for the legacy REST device update used by both PoE mode
        // and port enable/disable: they only differ in the override patch.
        // Every port of one switch goes in ONE write: each write makes the
        // switch provision again, and a write per port (as "All on" did in
        // 1.1.30) made it provision once per port, dropping PoE meanwhile.
        // Ports already in the wanted state are left out; with none to change
        // nothing is written. `changed` lists the port indexes really written.
        async function applyLegacyPortOverridePatches(deviceId, scoped, items, statusText, metaExtra) {
            if (typeof node.server.runDeviceExclusive === "function") {
                return node.server.runDeviceExclusive(deviceId,
                    () => writeLegacyPortOverridePatchesWithRetry(deviceId, scoped, items, statusText, metaExtra));
            }
            return writeLegacyPortOverridePatchesWithRetry(deviceId, scoped, items, statusText, metaExtra);
        }

        // A change that fails (the controller answers 502 while the switch
        // provisions, a read times out...) is tried again, up to
        // WRITE_ATTEMPTS times in all, after the pause between two writes on
        // the switch (deviceWriteGapMs, 20 s). It keeps its place in the
        // switch's queue meanwhile, so the changes stay in order. Every
        // attempt reads the switch again: a write the controller had applied
        // despite the error is not sent twice (nothing is left to change).
        const WRITE_ATTEMPTS = 3;
        async function writeLegacyPortOverridePatchesWithRetry(deviceId, scoped, items, statusText, metaExtra) {
            for (let attempt = 1; ; attempt += 1) {
                try {
                    return await writeLegacyPortOverridePatches(deviceId, scoped, items, statusText, metaExtra);
                } catch (error) {
                    if (attempt >= WRITE_ATTEMPTS || typeof node.server.executeLegacyNetworkRequest !== "function") {
                        throw error;
                    }
                    const gapMs = Number(node.server.deviceWriteGapMs);
                    const pauseMs = Number.isFinite(gapMs) && gapMs >= 0 ? gapMs : 0;
                    setNodeStatus({ fill: "yellow", shape: "ring", text: `Retry ${attempt + 1}/${WRITE_ATTEMPTS} in ${Math.ceil(pauseMs / 1000)}s: ${error.message}` });
                    await new Promise((resolve) => setTimeout(resolve, pauseMs));
                }
            }
        }

        // The port overrides as saved in the controller's configuration
        // (rest/device). stat/device reports the switch's state, and right
        // after a write it can still list the old overrides until the switch
        // has provisioned: writing on top of that list undid the previous
        // change. Falls back to stat/device when rest/device cannot be read:
        // Network 11 answers 404 to this GET (the PUT still works), and its
        // stat/device lists a write's overrides at once (checked on 11.1.61).
        async function fetchSavedPortOverrides(legacySiteName, legacyDevice) {
            try {
                const response = await node.server.executeLegacyNetworkRequest({
                    path: `/api/s/${encodeURIComponent(legacySiteName)}/rest/device/${encodeURIComponent(legacyDevice._id)}`,
                    method: "GET",
                    timeout: node.timeout
                });
                if (response.statusCode >= 200 && response.statusCode < 300) {
                    const saved = extractArrayPayload(response.payload)[0];
                    if (saved && Array.isArray(saved.port_overrides)) {
                        return saved.port_overrides;
                    }
                }
            } catch (error) {
            }
            return Array.isArray(legacyDevice.port_overrides) ? legacyDevice.port_overrides : [];
        }

        async function writeLegacyPortOverridePatches(deviceId, scoped, items, statusText, metaExtra) {
            if (typeof node.server.executeLegacyNetworkRequest !== "function") {
                throw new Error("This action requires the UniFi Network legacy API helper.");
            }

            const legacySiteName = await fetchLegacySiteName(scoped.siteId);
            if (!legacySiteName) {
                throw new Error("Unable to resolve UniFi legacy site name.");
            }

            const officialDevice = await fetchOfficialDevice(scoped);
            const legacyDevices = await fetchLegacyDevices(legacySiteName);
            const statDevice = findLegacyDevice(legacyDevices, scoped, officialDevice);
            if (!statDevice || !statDevice._id) {
                throw new Error("Unable to resolve UniFi legacy device id.");
            }
            const legacyDevice = {
                ...statDevice,
                port_overrides: await fetchSavedPortOverrides(legacySiteName, statDevice)
            };

            // Feed the just-fetched (still authoritative) device into the config
            // node's port-override cache before we change anything. This keeps the
            // "last known enabled" snapshot fresh so a later re-enable can restore
            // the exact pre-disable configuration.
            if (typeof node.server.ingestPortOverridesFromDevice === "function") {
                try {
                    node.server.ingestPortOverridesFromDevice(legacyDevice);
                } catch (error) {
                    // Cache maintenance is best-effort; never block the actual action.
                }
            }

            const path = `/api/s/${encodeURIComponent(legacySiteName)}/rest/device/${encodeURIComponent(legacyDevice._id)}`;
            let portOverrides = Array.isArray(legacyDevice.port_overrides) ? legacyDevice.port_overrides.map((port) => ({ ...port })) : [];
            const changed = [];
            const commits = [];
            // Port index -> why that port was left out (`failed`).
            const failed = new Map();
            const overrideOf = (list, idx) => JSON.stringify(list.find((port) => Number(port && port.port_idx) === idx) || null);
            for (const item of items) {
                const next = buildPortOverrides({ ...legacyDevice, port_overrides: portOverrides }, item.portIdx, item.patch, commits, failed);
                if (overrideOf(next, item.portIdx) !== overrideOf(portOverrides, item.portIdx)) {
                    changed.push(item.portIdx);
                }
                portOverrides = next;
            }
            const runCommits = (savedOverrides) => {
                commits.forEach((commit) => {
                    try {
                        commit(savedOverrides);
                    } catch (error) {
                        // Bookkeeping only; the write itself succeeded.
                    }
                });
            };
            const meta = (extra) => buildMetadata(deviceId, undefined, items.length === 1 ? items[0].portIdx : undefined, {
                source: "legacy-port-overrides",
                method: extra ? "NONE" : "PUT",
                path,
                ports: items.map((item) => item.portIdx),
                changedPorts: changed,
                ...(metaExtra || {})
            });
            if (changed.length === 0) {
                runCommits(portOverrides);
                return { response: { statusCode: 200, payload: null }, metadata: meta(true), changed, failed };
            }

            // The previous write on this switch was less than 20 seconds ago:
            // wait, then read the switch again and work out the change anew.
            const waitMs = Number(callServer("deviceWriteWaitMs", deviceId)) || 0;
            if (waitMs > 0) {
                setNodeStatus({ fill: "yellow", shape: "ring", text: `Waiting ${Math.ceil(waitMs / 1000)}s: switch busy` });
                await new Promise((resolve) => setTimeout(resolve, waitMs));
                return writeLegacyPortOverridePatches(deviceId, scoped, items, statusText, metaExtra);
            }
            setNodeStatus({ fill: "blue", shape: "dot", text: statusText });
            callServer("noteDeviceWrite", deviceId);

            const response = await node.server.executeLegacyNetworkRequest({
                path,
                method: "PUT",
                payload: {
                    port_overrides: portOverrides
                },
                timeout: node.timeout
            });

            if (response.statusCode < 200 || response.statusCode >= 300) {
                const errorPayload = response.payload && typeof response.payload === "object" && !Array.isArray(response.payload)
                    ? response.payload
                    : {};
                const errorDetail = String(errorPayload.message || errorPayload.code || "").trim();
                throw new Error(`Port override request failed (${response.statusCode})${errorDetail ? `: ${errorDetail}` : ""}.`);
            }

            // The controller answers with the saved device; fall back to what
            // was sent when the answer does not carry it.
            const savedDevice = extractArrayPayload(response.payload)[0];
            runCommits(savedDevice && Array.isArray(savedDevice.port_overrides) ? savedDevice.port_overrides : portOverrides);

            return { response, metadata: meta(false), changed, failed };
        }

        function callServer(method, ...args) {
            if (node.server && typeof node.server[method] === "function") {
                try {
                    return node.server[method](...args);
                } catch (error) {
                    return undefined;
                }
            }
            return undefined;
        }

        // The PoE patch for one port. UniFi has no other way to switch PoE than
        // a poe_mode key in the port's override, and that key wins over the
        // port profile, so the node leaves it there only while PoE is off:
        // - Off: sets poe_mode "off". A port without an override gets one with
        //   only port_idx and poe_mode. The port's own settings from before
        //   (override or not, poe_mode key or not) are kept, persisted.
        // - On after the node's Off: puts those settings back: removes the
        //   override the node created, or the poe_mode key it added, or gives
        //   back the poe_mode the user had set.
        // - On a port turned off elsewhere (in UniFi, by its profile): writes
        //   the mode the port last had while giving power (passthrough,
        //   pasv24...); when it was never seen on, the mode UniFi offers on
        //   it ("auto", "passthrough" on a PoE passthrough port). That key stays.
        // - Off where UniFi does not offer it (fixed passthrough) fails for
        //   that port only.
        // A port already in the wanted state gets no patch. `defaultNativeId`
        // (the site's default LAN) tells an override of 1.1.33 or earlier.
        function poePatch(action, portIdx, defaultNativeId) {
            return (existing, sourcePort, device) => {
                const mac = normalizeString(device && device.mac).toLowerCase();
                const current = configuredPoeMode(existing, sourcePort, mac, portIdx);
                if (action.poeMode === "off") {
                    if (current === "off") {
                        return {};
                    }
                    if (!canTurnPoeOff(sourcePort)) {
                        return { __error: "UniFi does not allow turning PoE off on this port (fixed PoE passthrough)." };
                    }
                    // An override created by 1.1.33 or earlier counts as none.
                    const userOverride = existing && !isLegacyNodePoeOverride(existing, defaultNativeId) ? existing : null;
                    const record = {
                        hadOverride: Boolean(userOverride),
                        hadPoeMode: hasOwn(userOverride, "poe_mode"),
                        poeMode: hasOwn(userOverride, "poe_mode") ? userOverride.poe_mode : undefined,
                        mode: current || "auto"
                    };
                    return {
                        poe_mode: "off",
                        __minimalNew: true,
                        __commit: (savedOverrides) => {
                            if (!record.hadOverride) {
                                // What the node wrote, to recognize it untouched later.
                                record.written = findOverride(savedOverrides, portIdx);
                            }
                            callServer("rememberPoeOriginal", mac, portIdx, record);
                        }
                    };
                }

                const turnedOn = (mode) => () => {
                    callServer("forgetPoeOriginal", mac, portIdx);
                    noteRecentPoeOn(mac, portIdx, mode);
                };
                if (current && current !== "off") {
                    // Already on, maybe turned on in UniFi: its settings stay
                    // as they are, and an older record is dropped.
                    return { __commit: () => callServer("forgetPoeOriginal", mac, portIdx) };
                }
                const original = mac ? callServer("getPoeOriginal", mac, portIdx) : null;
                if (original && existing) {
                    if (!original.hadOverride && original.written && stableStringify(existing) === stableStringify(original.written)) {
                        return { __removeOverride: true, __commit: turnedOn(original.mode) };
                    }
                    // Changed in UniFi meanwhile, or the user's own override:
                    // only the poe_mode key goes back as it was.
                    const restored = { ...existing };
                    if (original.hadPoeMode) {
                        restored.poe_mode = original.poeMode;
                    } else {
                        delete restored.poe_mode;
                    }
                    const leftover = Object.keys(restored).filter((key) => key !== "port_idx" && key !== "portconf_id");
                    if (!original.hadOverride && leftover.length === 0) {
                        return { __removeOverride: true, __commit: turnedOn(original.mode) };
                    }
                    return { __replaceOverride: restored, __commit: turnedOn(normalizeString(restored.poe_mode) || original.mode) };
                }
                const remembered = mac ? normalizeString(callServer("getLastPoeMode", mac, portIdx)) : "";
                if (!original && isLegacyNodePoeOverride(existing, defaultNativeId)) {
                    // Turned off by 1.1.33 or earlier: the port had no override.
                    return { __removeOverride: true, __commit: turnedOn(remembered) };
                }
                const mode = remembered || defaultPoeOnMode(sourcePort);
                return { poe_mode: mode, __minimalNew: true, __commit: turnedOn(mode) };
            };
        }

        async function invokePoeMode(deviceId, scoped, portIdx, action) {
            return applyLegacyPortOverridePatch(
                deviceId,
                scoped,
                portIdx,
                poePatch(action, portIdx, await fetchDefaultNativeNetworkId(scoped)),
                `${action.poeMode} p${portIdx}`,
                {
                    action: action.payloadAction,
                    requestedAction: action.payloadAction,
                    poeMode: action.poeMode
                }
            );
        }

        async function fetchDefaultNativeNetworkId(scoped) {
            // The UniFi UI clears a port's native network when disabling it and
            // restores the site default LAN when re-enabling. Mirror that so a
            // UI-disabled port recovers correctly. The default LAN is the
            // corporate network flagged attr_hidden_id="LAN".
            try {
                const legacySiteName = await fetchLegacySiteName(scoped.siteId);
                if (!legacySiteName) {
                    return "";
                }
                const response = await node.server.executeLegacyNetworkRequest({
                    path: `/api/s/${encodeURIComponent(legacySiteName)}/rest/networkconf`,
                    method: "GET",
                    timeout: node.timeout
                });
                if (response.statusCode < 200 || response.statusCode >= 300) {
                    return "";
                }
                const networks = extractArrayPayload(response.payload);
                const defaultLan = networks.find((network) => normalizeString(network && network.attr_hidden_id).toUpperCase() === "LAN")
                    || networks.find((network) => normalizeString(network && network.purpose) === "corporate" && network && network.attr_no_delete === true);
                return normalizeString(defaultLan && defaultLan._id);
            } catch (error) {
                return "";
            }
        }

        async function portForwardPatch(scoped, portIdx, action) {
            const disabling = action.forward === "disabled";
            let patch;
            if (disabling) {
                // Mirror exactly what the UI "Port State: Disabled" toggle writes
                // (verified against the controller). forward=disabled alone can be
                // rejected/ineffective while the native network and VLANs are still
                // set, so apply the full bundle: block VLANs, clear the native
                // network and turn on port security. The port's pre-disable config
                // has already been captured into the config-node cache by
                // applyLegacyPortOverridePatch (before this patch runs), so enabling
                // can restore it later.
                patch = {
                    forward: "disabled",
                    tagged_vlan_mgmt: "block_all",
                    native_networkconf_id: "",
                    port_security_enabled: true
                };
            } else {
                // Enable only acts on a disabled port (never clobbers an enabled
                // one). If the config node remembers the port's last known enabled
                // override, restore it wholesale so every property (VLAN and
                // anything else, now or in the future) comes back exactly as it was.
                // Otherwise fall back to a best-effort revert (used when we have no
                // record of the port at all): undo the UI hardening and restore the
                // site default native network.
                const defaultNativeId = await fetchDefaultNativeNetworkId(scoped);
                const lookupRemembered = (device) => {
                    if (!device || typeof node.server.getEnabledPortOverride !== "function") {
                        return null;
                    }
                    try {
                        return node.server.getEnabledPortOverride(device.mac, portIdx);
                    } catch (error) {
                        return null;
                    }
                };
                patch = (existing, _sourcePort, device) => {
                    if (!existing || String(existing.forward) !== "disabled") {
                        return {};
                    }
                    const remembered = lookupRemembered(device);
                    if (remembered && remembered.__noOverride) {
                        // The port had no override while enabled — remove the one we
                        // added on disable so it reverts to its profile/defaults.
                        return { __removeOverride: true };
                    }
                    if (remembered) {
                        return { __replaceOverride: remembered };
                    }
                    const recover = {
                        forward: "all",
                        tagged_vlan_mgmt: "auto",
                        port_security_enabled: false
                    };
                    if (defaultNativeId && !normalizeString(existing.native_networkconf_id)) {
                        recover.native_networkconf_id = defaultNativeId;
                    }
                    return recover;
                };
            }
            return patch;
        }

        async function invokePortForward(deviceId, scoped, portIdx, action) {
            const disabling = action.forward === "disabled";
            return applyLegacyPortOverridePatch(
                deviceId,
                scoped,
                portIdx,
                await portForwardPatch(scoped, portIdx, action),
                `${disabling ? "disable" : "enable"} port p${portIdx}`,
                {
                    action: action.payloadAction,
                    requestedAction: action.payloadAction,
                    forward: disabling ? "disabled" : "all"
                }
            );
        }

        async function invokePowerCycle(deviceId, scoped, portIdx, action) {
            const path = `/v1/sites/${encodeURIComponent(scoped.siteId)}/devices/${encodeURIComponent(scoped.resourceId)}/interfaces/ports/${encodeURIComponent(String(portIdx))}/actions`;
            setNodeStatus({ fill: "blue", shape: "dot", text: `${action.payloadAction} p${portIdx}` });

            const response = await node.server.executeNetworkRequest({
                path,
                method: "POST",
                payload: {
                    action: action.payloadAction
                },
                timeout: node.timeout
            });

            if (response.statusCode < 200 || response.statusCode >= 300) {
                const errorPayload = response.payload && typeof response.payload === "object" && !Array.isArray(response.payload)
                    ? response.payload
                    : {};
                const errorDetail = String(errorPayload.message || errorPayload.code || "").trim();
                throw new Error(`PoE control request failed (${response.statusCode})${errorDetail ? `: ${errorDetail}` : ""}.`);
            }

            return {
                response,
                metadata: buildMetadata(deviceId, action.payloadAction, portIdx, {
                    source: "request",
                    requestedAction: action.payloadAction,
                    method: "POST",
                    path
                })
            };
        }

        async function emitPowerObservation(send, action, source) {
            if (!node.server) {
                throw new Error("Unifi Network configuration is missing.");
            }

            const deviceId = resolveDeviceId(node.deviceId);
            if (!deviceId) {
                throw new Error("Missing switch device id.");
            }

            const portIdx = resolvePortIdx(node.portIdx);
            if (!Number.isFinite(portIdx)) {
                throw new Error("Missing port index.");
            }

            const powerSnapshot = await fetchSelectedPortSummary(deviceId, portIdx);
            const selectedPort = powerSnapshot.selectedPort;
            if (!selectedPort) {
                setNodeStatus({ fill: "yellow", shape: "ring", text: `port ${portIdx} unavailable` });
                return;
            }

            const currentPowerW = Number(selectedPort.poePowerW);
            const powerW = Number.isFinite(currentPowerW) ? currentPowerW : undefined;
            const powerChanged = hasPowerChanged(node.lastObservedPowerW, powerW);

            node.lastObservedPowerW = powerW;
            node.hasObservedPower = true;

            const output = {
                payload: {
                    portIdx: selectedPort.idx !== undefined ? selectedPort.idx : portIdx,
                    portName: selectedPort.name || `Port ${portIdx}`,
                    portPowerW: powerW,
                    powerConsumptionSwitchTotal: powerSnapshot.powerConsumptionSwitchTotal,
                    powerChanged,
                    source
                }
            };
            attachDetails(output, {
                unifiNetworkPoe: {
                    ...buildMetadata(deviceId, action.payloadAction, portIdx, {
                        source,
                        intervalSeconds: resolvePowerObservationIntervalSeconds()
                    }),
                    portPowerW: powerW,
                    powerConsumptionSwitchTotal: powerSnapshot.powerConsumptionSwitchTotal,
                    selectedPort
                }
            });
            decorateOutputMessage(
                output,
                output.payload,
                "power-consumption-interval"
            );

            setNodeStatus({
                fill: "green",
                shape: "dot",
                text: `p${portIdx} ${formatPowerText(powerW)}W`
            });
            sendWithPayload(send, output);
        }

        function handlePowerObservationEvent(send, action, event) {
            const deviceId = resolveDeviceId(node.deviceId);
            const configuredPortIdx = resolvePortIdx(node.portIdx);
            const observedPortIdx = resolvePortIdx(event && event.portIdx);
            const portIdx = Number.isFinite(observedPortIdx)
                ? observedPortIdx
                : configuredPortIdx;
            const selectedPort = event && event.selectedPort && typeof event.selectedPort === "object"
                ? event.selectedPort
                : null;
            const powerW = Number(event && event.portPowerW);
            const normalizedPowerW = Number.isFinite(powerW) ? powerW : undefined;
            const source = String(event && event.source || "poll");
            if (!selectedPort || event.available === false) {
                setNodeStatus({ fill: "yellow", shape: "ring", text: `port ${portIdx} unavailable` });
                return;
            }

            const output = {
                payload: {
                    portIdx: selectedPort.idx !== undefined ? selectedPort.idx : portIdx,
                    portName: selectedPort.name || `Port ${portIdx}`,
                    portPowerW: normalizedPowerW,
                    powerConsumptionSwitchTotal: event.powerConsumptionSwitchTotal,
                    powerChanged: event.powerChanged === true,
                    source
                }
            };
            attachDetails(output, {
                unifiNetworkPoe: {
                    ...buildMetadata(deviceId, action.payloadAction, portIdx, {
                        source,
                        intervalSeconds: Number.isFinite(Number(event && event.intervalSeconds))
                            ? Math.trunc(Number(event.intervalSeconds))
                            : resolvePowerObservationIntervalSeconds()
                    }),
                    portPowerW: normalizedPowerW,
                    powerConsumptionSwitchTotal: event.powerConsumptionSwitchTotal,
                    selectedPort
                }
            });
            decorateOutputMessage(
                output,
                output.payload,
                "power-consumption-interval"
            );

            setNodeStatus({
                fill: "green",
                shape: "dot",
                text: `p${portIdx} ${formatPowerText(normalizedPowerW)}W`
            });
            sendWithPayload(send, output);
        }

        function stopPowerObservation() {
            node.isPowerObserving = false;
            if (node.server && typeof node.server.refreshPowerObservationScheduler === "function") {
                node.server.refreshPowerObservationScheduler();
            }
        }

        function startPowerObservation() {
            const action = resolveEffectiveConfiguredAction(node.controlType, node.action);
            if (!actionOpensPowerObservation(action) || node.isPowerObserving) {
                return;
            }
            if (!node.server || !resolveDeviceId(node.deviceId) || !Number.isFinite(resolvePortIdx(node.portIdx))) {
                return;
            }

            node.isPowerObserving = true;
            node.hasObservedPower = false;
            node.lastObservedPowerW = undefined;
            setNodeStatus({
                fill: "blue",
                shape: "ring",
                text: `observe every ${resolvePowerObservationIntervalSeconds()}s`
            });
            if (node.server && typeof node.server.refreshPowerObservationScheduler === "function") {
                node.server.refreshPowerObservationScheduler();
            }
        }

        async function applyActionToTarget(target, effectiveAction) {
            const deviceId = resolveDeviceId(target.deviceId);
            if (!deviceId) {
                throw new Error("Missing switch device id.");
            }

            const scoped = resolveScopedIdentifiers("device", deviceId);
            if (!scoped.siteId || !scoped.resourceId) {
                throw new Error("Target selection is invalid. Re-add the target from the editor.");
            }

            const portIdx = resolvePortIdx(target.portIdx);
            if (!Number.isFinite(portIdx)) {
                throw new Error("Missing port index.");
            }

            if (effectiveAction.type === "poeMode") {
                return invokePoeMode(deviceId, scoped, portIdx, effectiveAction);
            }
            if (effectiveAction.type === "portForward") {
                return invokePortForward(deviceId, scoped, portIdx, effectiveAction);
            }
            return invokePowerCycle(deviceId, scoped, portIdx, effectiveAction);
        }

        // Applies the action to many targets: the ports of one switch go in one
        // write (PoE mode, port enable/disable); a power cycle stays one request
        // per port. Returns one { target, ok, result | error } per target, in order.
        async function applyActionToTargets(targets, effectiveAction) {
            const outcomes = targets.map((target) => ({ target, ok: false }));
            const batched = effectiveAction && (effectiveAction.type === "poeMode" || effectiveAction.type === "portForward");
            if (!batched) {
                for (const outcome of outcomes) {
                    try {
                        outcome.result = await applyActionToTarget(outcome.target, effectiveAction);
                        outcome.ok = true;
                    } catch (error) {
                        outcome.error = error;
                    }
                }
                return outcomes;
            }
            const groups = new Map();
            for (const outcome of outcomes) {
                try {
                    const deviceId = resolveDeviceId(outcome.target.deviceId);
                    if (!deviceId) {
                        throw new Error("Missing switch device id.");
                    }
                    const scoped = resolveScopedIdentifiers("device", deviceId);
                    if (!scoped.siteId || !scoped.resourceId) {
                        throw new Error("Target selection is invalid. Re-add the target from the editor.");
                    }
                    const portIdx = resolvePortIdx(outcome.target.portIdx);
                    if (!Number.isFinite(portIdx)) {
                        throw new Error("Missing port index.");
                    }
                    if (!groups.has(deviceId)) {
                        groups.set(deviceId, { scoped, items: [] });
                    }
                    groups.get(deviceId).items.push({ outcome, portIdx });
                } catch (error) {
                    outcome.error = error;
                }
            }
            for (const [deviceId, group] of groups) {
                try {
                    const items = [];
                    const defaultNativeId = effectiveAction.type === "poeMode"
                        ? await fetchDefaultNativeNetworkId(group.scoped)
                        : "";
                    for (const entry of group.items) {
                        items.push({
                            portIdx: entry.portIdx,
                            patch: effectiveAction.type === "poeMode"
                                ? poePatch(effectiveAction, entry.portIdx, defaultNativeId)
                                : await portForwardPatch(group.scoped, entry.portIdx, effectiveAction)
                        });
                    }
                    const ports = group.items.map((entry) => `p${entry.portIdx}`).join(",");
                    const statusText = effectiveAction.type === "poeMode"
                        ? `${effectiveAction.poeMode} ${ports}`
                        : `${effectiveAction.forward === "disabled" ? "disable" : "enable"} port ${ports}`;
                    const result = await applyLegacyPortOverridePatches(deviceId, group.scoped, items, statusText, {
                        action: effectiveAction.payloadAction,
                        requestedAction: effectiveAction.payloadAction,
                        ...(effectiveAction.type === "poeMode"
                            ? { poeMode: effectiveAction.poeMode }
                            : { forward: effectiveAction.forward === "disabled" ? "disabled" : "all" })
                    });
                    group.items.forEach((entry) => {
                        if (result.failed && result.failed.has(entry.portIdx)) {
                            entry.outcome.error = new Error(result.failed.get(entry.portIdx));
                            return;
                        }
                        entry.outcome.ok = true;
                        entry.outcome.result = result;
                        entry.outcome.changed = result.changed.includes(entry.portIdx);
                    });
                } catch (error) {
                    group.items.forEach((entry) => {
                        entry.outcome.error = error;
                    });
                }
            }
            return outcomes;
        }

        // Turn ports on or off from the editor's list buttons, whatever the
        // node's configured targets and action. The ports are changed one at a
        // time: each change rewrites the switch's port overrides, so two at
        // once on the same switch would overwrite each other.
        node.switchPortsFromEditor = async (targets, on, controlType) => {
            if (!node.server) {
                throw new Error("Unifi Network configuration is missing.");
            }
            const type = controlType === "port" ? "port" : "poe";
            const effectiveAction = resolveActionFromMessage(
                resolveEffectiveConfiguredAction(type, "msgPayload"),
                { payload: on === true }
            );
            const results = (await applyActionToTargets(targets, effectiveAction)).map((outcome) => (outcome.ok
                ? { deviceId: outcome.target.deviceId, portIdx: outcome.target.portIdx, ok: true, changed: outcome.changed !== false }
                : {
                    deviceId: outcome.target.deviceId,
                    portIdx: outcome.target.portIdx,
                    ok: false,
                    error: outcome.error && outcome.error.message ? outcome.error.message : String(outcome.error || "unknown error")
                }));
            const okCount = results.filter((entry) => entry.ok).length;
            setNodeStatus({
                fill: okCount === results.length ? "green" : (okCount === 0 ? "red" : "yellow"),
                shape: "dot",
                text: `${effectiveAction.payloadAction} ${okCount}/${results.length} (editor)`
            });
            return {
                action: effectiveAction.payloadAction,
                total: results.length,
                ok: okCount,
                failed: results.length - okCount,
                results
            };
        };

        function buildTargetResult(target, effectiveAction, ok, runOutput, error) {
            const entry = {
                name: target.name || undefined,
                clientId: target.clientId || undefined,
                deviceId: target.deviceId,
                portIdx: target.portIdx,
                action: effectiveAction.payloadAction,
                ok
            };

            if (ok && runOutput) {
                const selectedPort = runOutput.powerSnapshot && runOutput.powerSnapshot.selectedPort;
                entry.statusCode = runOutput.result.response.statusCode;
                if (selectedPort) {
                    entry.portName = selectedPort.name || undefined;
                    if (selectedPort.poePowerW !== undefined) {
                        entry.portPowerW = selectedPort.poePowerW;
                    }
                }
                if (runOutput.powerSnapshot && runOutput.powerSnapshot.powerConsumptionSwitchTotal !== undefined) {
                    entry.powerConsumptionSwitchTotal = runOutput.powerSnapshot.powerConsumptionSwitchTotal;
                }
            } else if (!ok) {
                entry.error = error && error.message ? error.message : String(error || "unknown error");
            }

            return entry;
        }

        async function invoke(msg, send) {
            if (!node.server) {
                throw new Error("Unifi Network configuration is missing.");
            }

            const action = resolveEffectiveConfiguredAction(node.controlType, node.action);
            // Power observation is a single-port stream; it always runs against
            // the first (and, per the editor, only) configured target.
            if (actionOpensPowerObservation(action)) {
                await emitPowerObservation(send, action, "manual");
                return;
            }

            const targets = Array.isArray(node.targets) ? node.targets : [];
            if (targets.length === 0) {
                throw new Error("No client targets configured. Add at least one target in the editor.");
            }

            // Resolve the payload-driven action up front so a misuse (non
            // boolean payload) surfaces on the error output instead of being
            // recorded as a per-target failure.
            const effectiveAction = resolveActionFromMessage(action, msg);

            const results = [];
            const sharedLookups = {};
            for (const outcome of await applyActionToTargets(targets, effectiveAction)) {
                if (!outcome.ok) {
                    results.push(buildTargetResult(outcome.target, effectiveAction, false, null, outcome.error));
                    continue;
                }
                let powerSnapshot = null;
                try {
                    powerSnapshot = await fetchSelectedPortSummary(resolveDeviceId(outcome.target.deviceId), resolvePortIdx(outcome.target.portIdx), sharedLookups);
                } catch (error) {
                    // The action succeeded; the power reading is only extra detail.
                }
                results.push(buildTargetResult(outcome.target, effectiveAction, true, { result: outcome.result, powerSnapshot }, null));
            }

            const okCount = results.filter((entry) => entry.ok).length;
            const failedCount = results.length - okCount;

            const output = {
                payload: {
                    action: effectiveAction.payloadAction,
                    total: results.length,
                    ok: okCount,
                    failed: failedCount,
                    results
                },
                topic: resolveNodeName(node.name),
                eventName: `request:${effectiveAction.payloadAction}`
            };
            attachDetails(output, {
                unifiNetworkPoe: {
                    nodeType: "poe-control",
                    name: resolveNodeName(node.name) || undefined,
                    action: effectiveAction.payloadAction,
                    total: results.length,
                    ok: okCount,
                    failed: failedCount
                }
            });

            if (failedCount === 0) {
                setNodeStatus({ fill: "green", shape: "dot", text: `${effectiveAction.payloadAction} ${okCount}/${results.length}` });
            } else if (okCount === 0) {
                setNodeStatus({ fill: "red", shape: "ring", text: `${effectiveAction.payloadAction} 0/${results.length}` });
            } else {
                setNodeStatus({ fill: "yellow", shape: "dot", text: `${effectiveAction.payloadAction} ${okCount}/${results.length}` });
            }

            sendWithPayload(send, output);
        }

        node.on("input", async function(msg, send, done) {
            send = send || function() {
                node.send.apply(node, arguments);
            };

            try {
                await invoke(msg, send);
                if (typeof done === "function") {
                    done();
                }
            } catch (error) {
                setNodeStatus({ fill: "red", shape: "ring", text: "error" });
                node.send([null, buildErrorOutputMessage(error, node.name)]);
                if (typeof done === "function") {
                    done(error);
                } else {
                    node.error(error);
                }
            }
        });

        node.getNetworkPoePowerObservationDescriptor = () => {
            if (!node.isPowerObserving) {
                return null;
            }
            const action = resolveEffectiveConfiguredAction(node.controlType, node.action);
            if (!actionOpensPowerObservation(action)) {
                return null;
            }
            const deviceId = resolveDeviceId(node.deviceId);
            const portIdx = resolvePortIdx(node.portIdx);
            if (!deviceId || !Number.isFinite(portIdx)) {
                return null;
            }

            return {
                deviceId,
                portIdx
            };
        };

        node.handleNetworkPoePowerObservationUpdate = (event) => {
            try {
                if (!node.isPowerObserving) {
                    return;
                }
                const action = resolveEffectiveConfiguredAction(node.controlType, node.action);
                if (!actionOpensPowerObservation(action)) {
                    return;
                }
                handlePowerObservationEvent(node.send.bind(node), action, event);
            } catch (error) {
            }
        };

        if (!node.server) {
            setNodeStatus({ fill: "red", shape: "ring", text: "no config" });
        } else if (node.targets.length === 0) {
            setNodeStatus({ fill: "grey", shape: "ring", text: "set targets" });
        } else {
            if (typeof node.server.addClient === "function") {
                node.server.addClient(node);
            }
            const action = resolveEffectiveConfiguredAction(node.controlType, node.action);
            if (actionOpensPowerObservation(action)) {
                startPowerObservation();
            } else {
                setNodeStatus({ fill: "grey", shape: "ring", text: "ready" });
            }
        }

        node.on("close", function(done) {
            try {
                if (node.server && typeof node.server.removeClient === "function") {
                    node.server.removeClient(node);
                }
                stopPowerObservation();
            } catch (error) {
            } finally {
                if (typeof done === "function") {
                    done();
                }
            }
        });
    }

    RED.nodes.registerType("unifi-network-control-poe", UnifiNetworkControlPoeNode);

    // The editor's on/off buttons. They act through the deployed node, so the
    // node (and its connection) must be deployed first.
    RED.httpAdmin.post("/unifiNetwork/clients-control/:id/switch", RED.auth.needsPermission("unifi-network-control-poe.write"), async (req, res) => {
        try {
            const node = RED.nodes.getNode(String(req.params.id || ""));
            if (!node || typeof node.switchPortsFromEditor !== "function") {
                res.status(404).json({ error: "Deploy this node first, then use the buttons." });
                return;
            }
            const body = req.body && typeof req.body === "object" ? req.body : {};
            const targets = (Array.isArray(body.targets) ? body.targets : [])
                .map((entry) => ({
                    deviceId: normalizeString(entry && entry.deviceId),
                    portIdx: resolvePortIdx(entry && entry.portIdx)
                }))
                .filter((entry) => entry.deviceId && Number.isFinite(entry.portIdx));
            if (targets.length === 0) {
                res.status(400).json({ error: "No ports to switch." });
                return;
            }
            if (typeof body.on !== "boolean") {
                res.status(400).json({ error: "Missing on (true/false)." });
                return;
            }
            res.json(await node.switchPortsFromEditor(targets, body.on, body.controlType));
        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    });
};
