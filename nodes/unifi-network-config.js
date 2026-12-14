"use strict";

const { registerConnectionCheck } = require("./utils/unifi-connection-check");
const { actionGuidance } = require("./utils/unifi-action-guidance");

const { installNetworkMonitorReads } = require("./utils/unifi-network-monitor");
const { createUnifiNetworkCerebrum } = require("./utils/unifiCerebrum");
const { installSimpleMonitorScheduler } = require("./utils/unifi-simple-monitor");
const { attachHeartbeat, stopHeartbeat, createReconnectBackoff } = require("./utils/unifi-websocket-resilience");

const fs = require("fs");
const os = require("os");
const path = require("path");
const {
    buildBaseUrlFromHost,
    normalizePort,
    applyPortToHost,
    buildQueryString,
    doRequest,
    createRequestGate,
    buildRequestHeaders,
    buildRequestBody,
    extractNetworkData,
    normalizeNetworkCollection
} = require("./utils/unifi-network-utils");
const {
    decodeScopedDeviceId,
    encodeScopedDeviceId,
    getCapabilitiesForType,
    getCapabilityOptions,
    getDeviceTypeDefinition,
    getDeviceTypes,
    resolveScopedIdentifiers,
    summarizeDevice
} = require("./utils/unifi-network-device-registry");
const {
    normalizePresenceMatchBy,
    normalizeClientMatchName,
    findActiveClientsByName,
    resolveClientResourceId
} = require("./utils/unifi-network-presence-utils");

module.exports = function(RED) {
    registerConnectionCheck(RED, "network");
    const MIN_POWER_OBSERVER_INTERVAL_SECONDS = 5;
    const DEFAULT_POWER_OBSERVER_INTERVAL_SECONDS = 15;
    const POWER_OBSERVER_SCHEDULER_TICK_MS = 1000;
    const PORT_OVERRIDE_CACHE_VERSION = 1;
    const PORT_OVERRIDE_CACHE_SAVE_DEBOUNCE_MS = 1000;
    // Short name of the site used by the legacy event stream when a subscriber
    // has no resolvable site.
    const UNOFFICIAL_NETWORK_DEFAULT_SITE = "default";
    // Sentinel stored for a port that was enabled but had no override at all, so
    // re-enabling knows to remove the override we added (instead of restoring one).
    const PORT_OVERRIDE_NONE = { __noOverride: true };
    // Requests one connection sends to the controller at the same time. In
    // 1.1.34 three Clients Control nodes reading their switches' ports
    // together sent over a thousand at once, and UniFi OS answered 502 to
    // most of them, the reads of a PoE change included.
    const MAX_PARALLEL_REQUESTS = 6;
    // UniFi OS answers 502/503/504 for a moment when the Network application
    // is busy: a read (GET) is tried again after these pauses.
    const RETRYABLE_READ_STATUS = new Set([502, 503, 504]);
    const READ_RETRY_DELAYS_MS = [300, 1000];

    function portOverrideCacheKey(deviceMac, portIdx) {
        const mac = String(deviceMac || "").trim().toLowerCase();
        const idx = Number(portIdx);
        if (!mac || !Number.isFinite(idx)) {
            return "";
        }
        return `${mac}|${Math.trunc(idx)}`;
    }

    function resolvePortOverrideCacheFile(nodeId) {
        const dir = (RED.settings && RED.settings.userDir)
            ? RED.settings.userDir
            : os.tmpdir();
        const safeId = String(nodeId || "shared").replace(/[^a-z0-9._-]/gi, "_");
        return path.join(dir, `unifi-ultimate-portcache-${safeId}.json`);
    }

    function normalizePowerObserverIntervalSeconds(value) {
        const parsed = Number(value);
        if (!Number.isFinite(parsed)) {
            return DEFAULT_POWER_OBSERVER_INTERVAL_SECONDS;
        }
        const integer = Math.trunc(parsed);
        if (integer < MIN_POWER_OBSERVER_INTERVAL_SECONDS) {
            return MIN_POWER_OBSERVER_INTERVAL_SECONDS;
        }
        return integer;
    }

    function resolveObservedPortIdx(value) {
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed < 0) {
            return NaN;
        }
        return Math.trunc(parsed);
    }

    function hasObservedPowerChanged(previousPowerW, nextPowerW) {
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

    function buildStatusTimestampText() {
        const now = new Date();
        const time = now.toTimeString().split(" ")[0];
        return `(day ${now.getDate()}, ${time})`;
    }

    function appendStatusTimestamp(text) {
        const normalized = String(text === undefined || text === null ? "" : text).trim();
        const suffix = buildStatusTimestampText();
        return normalized ? `${normalized} ${suffix}` : suffix;
    }

    function UnifiNetworkConfigNode(config) {
        RED.nodes.createNode(this, config);

        const node = this;
        node.name = config.name;
        node.host = String(config.host || "").trim();
        node.port = normalizePort(config.port);
        node.baseUrl = buildBaseUrlFromHost(node.host, node.port);
        // UniFi controllers almost always use self-signed certificates, so accept
        // them unless the user explicitly opted into strict verification.
        node.rejectUnauthorized = config.rejectUnauthorized === true || config.rejectUnauthorized === "true";
        node.powerObservationIntervalSeconds = normalizePowerObserverIntervalSeconds(config.powerObservationIntervalSeconds);
        node.nodeClients = [];
        // Legacy site name -> socket; the unofficial stream is scoped per site.
        node.wsNetworkEvents = new Map();
        node.unofficialNetworkSiteNames = new Map();
        node.unofficialNetworkSync = Promise.resolve();
        node.reconnectTimer = null;
        node.reconnectBackoff = createReconnectBackoff();
        node.isClosing = false;
        node.powerObserverNodeState = new Map();
        node.powerObserverTimer = null;
        node.powerObserverPollInProgress = false;
        node.presenceObserverNodeState = new Map();
        node.presenceObserverTimer = null;
        node.presenceObserverPollInProgress = false;
        node.unofficialPollObserverNodeState = new Map();
        node.unofficialPollObserverTimer = null;
        node.unofficialPollObserverPollInProgress = false;

        // Persistent mirror of each switch port's "last known enabled" override.
        // Disabling a port destroys its VLAN/native-network config on the
        // controller, so we cannot read it back to re-enable the port correctly.
        // Instead we snapshot every port's override while it is still enabled —
        // seeded at startup, refreshed on every device read, and persisted to disk
        // so it survives Node-RED restarts. Keyed by `${mac}|${portIdx}`; the value
        // is either the override object or PORT_OVERRIDE_NONE (enabled, no override).
        node.portOverrideCache = new Map();
        node.portOverrideCacheFile = resolvePortOverrideCacheFile(node.id);
        node.portOverrideCacheSaveTimer = null;

        function loadPortOverrideCache() {
            try {
                const raw = fs.readFileSync(node.portOverrideCacheFile, "utf8");
                const data = JSON.parse(raw);
                const entries = data && typeof data === "object" ? data.entries : null;
                if (entries && typeof entries === "object") {
                    Object.keys(entries).forEach((key) => {
                        node.portOverrideCache.set(key, entries[key]);
                    });
                }
            } catch (error) {
                // No cache file yet (or unreadable) — start empty.
            }
        }

        function savePortOverrideCacheNow() {
            try {
                const entries = {};
                node.portOverrideCache.forEach((value, key) => {
                    entries[key] = value;
                });
                fs.writeFileSync(
                    node.portOverrideCacheFile,
                    JSON.stringify({ version: PORT_OVERRIDE_CACHE_VERSION, entries }),
                    "utf8"
                );
            } catch (error) {
                // Persistence is best-effort; the in-memory cache still works.
            }
        }

        function schedulePortOverrideCacheSave() {
            if (node.portOverrideCacheSaveTimer || node.isClosing) {
                return;
            }
            node.portOverrideCacheSaveTimer = setTimeout(() => {
                node.portOverrideCacheSaveTimer = null;
                savePortOverrideCacheNow();
            }, PORT_OVERRIDE_CACHE_SAVE_DEBOUNCE_MS);
            if (typeof node.portOverrideCacheSaveTimer.unref === "function") {
                node.portOverrideCacheSaveTimer.unref();
            }
        }

        // Store the last known ENABLED override for a port. `override` is the raw
        // override object, or null when the enabled port had no override at all.
        node.rememberEnabledPortOverride = (deviceMac, portIdx, override) => {
            const key = portOverrideCacheKey(deviceMac, portIdx);
            if (!key) {
                return;
            }
            const value = override
                ? JSON.parse(JSON.stringify(override))
                : { ...PORT_OVERRIDE_NONE };
            node.portOverrideCache.set(key, value);
            schedulePortOverrideCacheSave();
        };

        // The last PoE mode seen on a port while it was giving power. Kept in the
        // same persisted cache under `${mac}|${portIdx}|poe`.
        node.rememberPoeMode = (deviceMac, portIdx, poeMode) => {
            const key = portOverrideCacheKey(deviceMac, portIdx);
            const mode = normalizeString(poeMode);
            if (!key || !mode || mode === "off") {
                return;
            }
            const current = node.portOverrideCache.get(`${key}|poe`);
            if (current && current.poeMode === mode) {
                return;
            }
            node.portOverrideCache.set(`${key}|poe`, { poeMode: mode });
            schedulePortOverrideCacheSave();
        };

        // One change at a time per switch, for every node using this
        // connection: a port change reads the switch's port overrides and
        // writes the whole list back, so two changes at once on the same
        // switch would overwrite each other.
        // A change that fails does not stop the queue: the next one runs
        // anyway. A change that never ends (a request left hanging) holds the
        // queue for at most deviceTaskMaxMs, then the next one runs.
        const deviceLocks = new Map();
        node.deviceTaskMaxMs = 10 * 60 * 1000;
        node.runDeviceExclusive = (key, task) => {
            const lockKey = normalizeString(key) || "_";
            const previous = deviceLocks.get(lockKey) || Promise.resolve();
            const run = previous.catch(() => {}).then(task);
            const settled = run.catch(() => {});
            let watchdog = null;
            const tail = Promise.race([
                settled,
                new Promise((resolve) => {
                    watchdog = setTimeout(() => {
                        node.warn(`UniFi: a port change on ${lockKey} did not end after ${Math.round(node.deviceTaskMaxMs / 1000)}s; the next changes on this switch go ahead.`);
                        resolve();
                    }, node.deviceTaskMaxMs);
                })
            ]);
            settled.then(() => clearTimeout(watchdog));
            deviceLocks.set(lockKey, tail);
            tail.then(() => {
                if (deviceLocks.get(lockKey) === tail) {
                    deviceLocks.delete(lockKey);
                }
            });
            return run;
        };

        // At least 20 seconds between two writes on the same switch, for
        // every node using this connection: each write makes the switch
        // provision again, and a write sent while it still provisions the
        // previous one could be lost or undo it. `deviceWriteWaitMs` says how
        // long a write must still wait; `noteDeviceWrite` is called when a
        // write is sent. Used inside `runDeviceExclusive`, so the writes
        // queue up one after the other.
        node.deviceWriteGapMs = 20000;
        const deviceLastWrite = new Map();
        node.deviceWriteWaitMs = (key) => {
            const last = deviceLastWrite.get(normalizeString(key) || "_");
            return last ? Math.max(0, last + node.deviceWriteGapMs - Date.now()) : 0;
        };
        node.noteDeviceWrite = (key) => {
            deviceLastWrite.set(normalizeString(key) || "_", Date.now());
        };

        node.getLastPoeMode = (deviceMac, portIdx) => {
            const key = portOverrideCacheKey(deviceMac, portIdx);
            const value = key ? node.portOverrideCache.get(`${key}|poe`) : null;
            return value && value.poeMode ? value.poeMode : "";
        };

        // The port's own settings from before a Clients Control node turned
        // its PoE off: whether it had an override, and its poe_mode key. Turning
        // PoE on puts them back (removing what the node added) instead of
        // leaving a PoE mode on the port, which would win over its port
        // profile. Kept under `${mac}|${portIdx}|poeorig`, persisted.
        node.rememberPoeOriginal = (deviceMac, portIdx, record) => {
            const key = portOverrideCacheKey(deviceMac, portIdx);
            if (!key || !record || typeof record !== "object") {
                return;
            }
            node.portOverrideCache.set(`${key}|poeorig`, JSON.parse(JSON.stringify(record)));
            schedulePortOverrideCacheSave();
        };

        node.getPoeOriginal = (deviceMac, portIdx) => {
            const key = portOverrideCacheKey(deviceMac, portIdx);
            const value = key ? node.portOverrideCache.get(`${key}|poeorig`) : null;
            return value && typeof value === "object" ? JSON.parse(JSON.stringify(value)) : null;
        };

        node.forgetPoeOriginal = (deviceMac, portIdx) => {
            const key = portOverrideCacheKey(deviceMac, portIdx);
            if (key && node.portOverrideCache.delete(`${key}|poeorig`)) {
                schedulePortOverrideCacheSave();
            }
        };

        // Refresh the cache from a freshly fetched legacy device. Only ports that
        // are currently enabled update the cache; a disabled port keeps whatever
        // enabled snapshot we already have, so its VLAN can be restored later.
        node.ingestPortOverridesFromDevice = (device) => {
            if (!device || typeof device !== "object") {
                return;
            }
            const mac = normalizeString(device.mac);
            if (!mac) {
                return;
            }
            const overridesByIdx = new Map();
            (Array.isArray(device.port_overrides) ? device.port_overrides : []).forEach((override) => {
                const idx = Number(override && override.port_idx);
                if (Number.isFinite(idx)) {
                    overridesByIdx.set(Math.trunc(idx), override);
                }
            });
            const indices = new Set();
            (Array.isArray(device.port_table) ? device.port_table : []).forEach((port) => {
                const idx = Number(port && port.port_idx);
                if (Number.isFinite(idx)) {
                    indices.add(Math.trunc(idx));
                }
            });
            overridesByIdx.forEach((_override, idx) => indices.add(idx));
            const tableByIdx = new Map();
            (Array.isArray(device.port_table) ? device.port_table : []).forEach((port) => {
                const idx = Number(port && port.port_idx);
                if (Number.isFinite(idx)) {
                    tableByIdx.set(Math.trunc(idx), port);
                }
            });
            indices.forEach((idx) => {
                const override = overridesByIdx.get(idx) || null;
                // Remember the port's PoE mode while it gives power (auto,
                // passthrough, pasv24...), so turning PoE back on restores it.
                const sourcePort = tableByIdx.get(idx) || null;
                const poeMode = normalizeString((override && override.poe_mode) || (sourcePort && sourcePort.poe_mode));
                if (poeMode && poeMode !== "off") {
                    node.rememberPoeMode(mac, idx, poeMode);
                }
                const forward = override ? normalizeString(override.forward) : "";
                if (forward === "disabled") {
                    // Keep the last known enabled snapshot instead of overwriting it.
                    return;
                }
                node.rememberEnabledPortOverride(mac, idx, override);
            });
        };

        // Return the remembered enabled override for a port (a deep clone so callers
        // cannot mutate the cache), PORT_OVERRIDE_NONE when the enabled port had no
        // override, or null when the port is unknown.
        node.getEnabledPortOverride = (deviceMac, portIdx) => {
            const key = portOverrideCacheKey(deviceMac, portIdx);
            if (!key) {
                return null;
            }
            const value = node.portOverrideCache.get(key);
            if (!value) {
                return null;
            }
            if (value.__noOverride) {
                return { ...PORT_OVERRIDE_NONE };
            }
            return JSON.parse(JSON.stringify(value));
        };

        // Best-effort startup seed: read every site's devices once so the cache is
        // populated with the current enabled configuration before any disable.
        node.seedPortOverrideCache = async () => {
            if (!String(node.getApiKey() || "").trim()) {
                return;
            }
            let sites;
            try {
                sites = await node.fetchSites();
            } catch (error) {
                return;
            }
            for (const site of (Array.isArray(sites) ? sites : [])) {
                if (node.isClosing) {
                    return;
                }
                const siteId = String(site && site.id || "").trim();
                if (!siteId) {
                    continue;
                }
                try {
                    const devices = await fetchLegacyDevices(siteId);
                    (Array.isArray(devices) ? devices : []).forEach((device) => {
                        node.ingestPortOverridesFromDevice(device);
                    });
                } catch (error) {
                    // Skip sites we cannot read; the cache still warms up on demand.
                }
            }
        };

        loadPortOverrideCache();

        function setNodeStatus(status) {
            if (!status || typeof status !== "object" || Array.isArray(status)) {
                return;
            }
            node.status({
                ...status,
                text: appendStatusTimestamp(status.text)
            });
        }

        node.getApiKey = () => node.credentials && node.credentials.apiKey;

        // Every request of this connection (official and legacy API) goes
        // through one gate, so all the nodes using it together never send
        // more than MAX_PARALLEL_REQUESTS at once.
        const requestGate = createRequestGate(MAX_PARALLEL_REQUESTS);
        async function sendToController(method, send) {
            let response = await requestGate(send);
            if (method !== "GET") {
                return response;
            }
            for (const delayMs of READ_RETRY_DELAYS_MS) {
                if (!RETRYABLE_READ_STATUS.has(response && response.statusCode) || node.isClosing) {
                    break;
                }
                await new Promise((resolve) => setTimeout(resolve, delayMs));
                response = await requestGate(send);
            }
            return response;
        }

        node.apiRequest = async ({
            path,
            method = "GET",
            query,
            headers,
            payload,
            timeout = 15000
        }) => {
            if (!node.baseUrl) {
                throw new Error("The configured host is empty or invalid.");
            }

            const apiKey = node.getApiKey();
            if (!apiKey) {
                throw new Error("The UniFi Network API key is missing.");
            }

            // All Network requests go through the official integration proxy, so
            // callers only provide relative API paths plus optional query/payload.
            const queryString = buildQueryString(query);
            const normalizedPath = String(path || "").startsWith("/") ? String(path || "") : `/${String(path || "")}`;
            const requestUrl = new URL(`${node.baseUrl}${normalizedPath}${queryString}`);
            const requestMethod = String(method || "GET").toUpperCase();
            const requestHeaders = buildRequestHeaders(apiKey, headers);
            const requestBody = buildRequestBody(requestHeaders, requestMethod, payload);

            return sendToController(requestMethod, () => doRequest(
                requestUrl,
                {
                    method: requestMethod,
                    headers: requestHeaders,
                    timeout,
                    rejectUnauthorized: node.rejectUnauthorized
                },
                requestBody
            ));
        };

        // Leaf nodes must delegate outbound UniFi calls to the config node.
        node.executeNetworkRequest = async (request) => node.apiRequest(request || {});

        node.legacyApiRequest = async ({
            path,
            method = "GET",
            query,
            headers,
            payload,
            timeout = 15000
        }) => {
            if (!node.baseUrl) {
                throw new Error("The configured host is empty or invalid.");
            }

            const apiKey = node.getApiKey();
            if (!apiKey) {
                throw new Error("The UniFi Network API key is missing.");
            }

            const queryString = buildQueryString(query);
            const normalizedPath = String(path || "").startsWith("/") ? String(path || "") : `/${String(path || "")}`;
            const legacyBaseUrl = node.baseUrl.replace(/\/integration\/?$/, "");
            const requestUrl = new URL(`${legacyBaseUrl}${normalizedPath}${queryString}`);
            const requestMethod = String(method || "GET").toUpperCase();
            const requestHeaders = buildRequestHeaders(apiKey, headers);
            const requestBody = buildRequestBody(requestHeaders, requestMethod, payload);

            return sendToController(requestMethod, () => doRequest(
                requestUrl,
                {
                    method: requestMethod,
                    headers: requestHeaders,
                    timeout,
                    rejectUnauthorized: node.rejectUnauthorized
                },
                requestBody
            ));
        };

        // Leaf nodes must delegate outbound UniFi legacy calls to the config node.
        node.executeLegacyNetworkRequest = async (request) => node.legacyApiRequest(request || {});

        node.fetchPagedCollection = async ({
            path,
            baseQuery,
            timeout = 15000,
            pageSize = 200
        }) => {
            // UniFi Network collection endpoints are paged. This helper keeps
            // loading pages until the API itself proves the dataset is complete.
            const collected = [];
            let offset = 0;
            let pageCount = 0;
            const maxPages = 1000;

            while (true) {
                if (pageCount >= maxPages) {
                    throw new Error("Failed to load collection: pagination did not converge.");
                }
                pageCount += 1;

                const response = await node.apiRequest({
                    path,
                    method: "GET",
                    query: {
                        ...(baseQuery || {}),
                        offset,
                        limit: pageSize
                    },
                    timeout
                });

                if (response.statusCode < 200 || response.statusCode >= 300) {
                    const statusError = new Error(`Failed to load collection (${response.statusCode})`);
                    statusError.statusCode = response.statusCode;
                    throw statusError;
                }

                const payload = response.payload && typeof response.payload === "object" && !Array.isArray(response.payload)
                    ? response.payload
                    : {};
                const items = normalizeNetworkCollection(response.payload);
                collected.push(...items);

                // Different controller versions expose pagination hints with
                // slightly different fields, so evaluate all known variants.
                const totalCount = Number(payload.totalCount);
                const count = Number(payload.count);
                const responseLimit = Number(payload.limit);
                const effectiveLimit = Number.isFinite(responseLimit) && responseLimit > 0
                    ? Math.trunc(responseLimit)
                    : pageSize;
                const pageItems = items.length;

                if (pageItems === 0) {
                    break;
                }

                if (Number.isFinite(totalCount) && totalCount >= 0) {
                    if (collected.length >= totalCount) {
                        break;
                    }
                } else if (Number.isFinite(count) && count >= 0 && count < effectiveLimit) {
                    break;
                } else if (pageItems < effectiveLimit) {
                    break;
                }

                offset += pageItems;
            }

            return collected;
        };

        function getResponseStatusFromError(error) {
            const directStatus = Number(error && error.statusCode);
            if (Number.isFinite(directStatus)) {
                return Math.trunc(directStatus);
            }

            const message = String(error && error.message || "");
            const match = message.match(/\((\d{3})\)/);
            if (!match) {
                return NaN;
            }

            const parsed = Number(match[1]);
            return Number.isFinite(parsed) ? Math.trunc(parsed) : NaN;
        }

        function shouldUseLegacyNetworkFallback(error) {
            const statusCode = getResponseStatusFromError(error);
            if (!Number.isFinite(statusCode)) {
                return false;
            }

            // Older local Network releases may not expose the official
            // integration endpoints and return explicit route/method errors.
            return [403, 404, 405, 410, 501].includes(statusCode);
        }

        function mapLegacySiteToNormalizedShape(site) {
            const item = site && typeof site === "object" && !Array.isArray(site)
                ? site
                : {};
            const siteName = normalizeString(item.name || item.desc || "default");
            const siteId = normalizeString(
                item.external_id
                || item.id
                || item._id
                || item.name
            );

            if (!siteId) {
                return null;
            }

            return {
                ...item,
                id: siteId,
                siteId,
                name: siteName || siteId,
                displayName: normalizeString(item.desc || item.displayName || siteName || siteId)
            };
        }

        node.fetchLegacySites = async () => {
            const response = await node.legacyApiRequest({
                path: "/api/self/sites",
                method: "GET"
            });
            if (response.statusCode < 200 || response.statusCode >= 300) {
                const statusError = new Error(`Failed to load legacy sites (${response.statusCode})`);
                statusError.statusCode = response.statusCode;
                throw statusError;
            }

            const sites = normalizeNetworkCollection(response.payload)
                .map((site) => mapLegacySiteToNormalizedShape(site))
                .filter(Boolean);

            const dedupById = new Map();
            sites.forEach((site) => {
                const key = normalizeString(site && site.id);
                if (key && !dedupById.has(key)) {
                    dedupById.set(key, site);
                }
            });
            return Array.from(dedupById.values());
        };

        node.fetchSites = async () => {
            // Sites are the root scope for nearly all other Network resources.
            try {
                return await node.fetchPagedCollection({
                    path: "/v1/sites"
                });
            } catch (error) {
                if (!shouldUseLegacyNetworkFallback(error)) {
                    throw error;
                }
                return node.fetchLegacySites();
            }
        };

        node.fetchDevices = async (deviceType) => {
            const definition = getDeviceTypeDefinition(deviceType);
            if (!definition) {
                throw new Error(`Unsupported device type: ${deviceType}`);
            }

            if (definition.type === "site") {
                return node.fetchSites();
            }

            const sites = await node.fetchSites();
            const results = await Promise.all(sites.map(async (site) => {
                const siteId = String(site && site.id || "").trim();
                if (!siteId) {
                    return [];
                }

                // The official API is site-scoped, so cross-site discovery is
                // implemented by querying each site and flattening the results.
                const siteName = String(site.name || site.displayName || siteId).trim();
                const listPath = definition.listPath.replace(/\{siteId\}/g, encodeURIComponent(siteId));
                try {
                    const items = await node.fetchPagedCollection({
                        path: listPath
                    });
                    return items.map((item) => ({
                        ...item,
                        siteId,
                        siteName
                    }));
                } catch (error) {
                    if (!shouldUseLegacyNetworkFallback(error)) {
                        return [];
                    }
                    try {
                        if (definition.type === "device") {
                            const legacyDevices = await fetchLegacyDevices(siteId);
                            return legacyDevices.map((item) => ({
                                ...item,
                                id: firstNonEmptyString([
                                    item && item.id,
                                    item && item.device_id,
                                    item && item._id,
                                    item && item.mac
                                ]),
                                siteId,
                                siteName
                            }));
                        }

                        if (definition.type === "client") {
                            const legacyClients = await fetchLegacyKnownClients(siteId);
                            return legacyClients.map((item) => ({
                                ...item,
                                id: firstNonEmptyString([
                                    item && item.id,
                                    item && item.clientId,
                                    item && item.client_id,
                                    item && item.user_id,
                                    item && item._id,
                                    item && item.macAddress,
                                    item && item.mac
                                ]),
                                clientId: firstNonEmptyString([
                                    item && item.clientId,
                                    item && item.id,
                                    item && item.client_id,
                                    item && item.user_id,
                                    item && item._id,
                                    item && item.macAddress,
                                    item && item.mac
                                ]),
                                siteId,
                                siteName
                            }));
                        }
                    } catch (legacyError) {
                        return [];
                    }

                    return [];
                }
            }));

            const flat = results.flat();
            const dedupMap = new Map();

            flat.forEach((item) => {
                // De-duplicate defensively in case the controller returns the
                // same object more than once across refreshes or aliases.
                const id = String(item && item.id || "").trim();
                const siteId = String(item && item.siteId || "").trim();
                const key = id && siteId
                    ? `${siteId}::${id}`
                    : JSON.stringify(item);
                if (!dedupMap.has(key)) {
                    dedupMap.set(key, item);
                }
            });

            const discoveredItems = Array.from(dedupMap.values());

            if (definition.type !== "client") {
                return discoveredItems;
            }

            const knownClients = [];
            await Promise.all(sites.map(async (site) => {
                const siteId = String(site && site.id || "").trim();
                if (!siteId) {
                    return;
                }
                try {
                    const legacyClients = await fetchLegacyKnownClients(siteId);
                    knownClients.push(...legacyClients);
                } catch (error) {
                }
            }));

            const clientsByKey = new Map();
            function addClientCandidate(client, preferExisting) {
                const item = client && typeof client === "object" && !Array.isArray(client)
                    ? client
                    : null;
                if (!item) {
                    return;
                }

                const summary = summarizeDevice("client", item);
                const key = normalizeIdentifierKey(item.macAddress)
                    || normalizeIdentifierKey(item.mac)
                    || normalizeIdentifierKey(item.mac_address)
                    || normalizeIdentifierKey(summary.raw && summary.raw.macAddress)
                    || normalizeIdentifierKey(summary.raw && summary.raw.mac)
                    || normalizeIdentifierKey(summary.id)
                    || normalizeIdentifierKey(item.id);
                if (!key) {
                    return;
                }

                if (preferExisting && clientsByKey.has(key)) {
                    const existing = clientsByKey.get(key);
                    const itemIsOffline = item.offline === true
                        || item.isOnline === false
                        || item.online === false
                        || String(item.state || "").trim().toLowerCase() === "offline";
                    const itemIsOnline = item.isOnline === true
                        || item.online === true
                        || String(item.state || "").trim().toLowerCase() === "online";
                    if (itemIsOffline || itemIsOnline) {
                        const merged = {
                            ...existing,
                            ...item,
                            id: existing.id || item.id,
                            clientId: existing.clientId || item.clientId,
                            siteId: existing.siteId || item.siteId,
                            siteName: existing.siteName || item.siteName,
                            macAddress: existing.macAddress || item.macAddress || item.mac
                        };
                        clientsByKey.set(key, {
                            ...merged,
                            ...(itemIsOffline
                                ? { isOnline: false, online: false, offline: true, state: "offline" }
                                : { isOnline: true, online: true, offline: false })
                        });
                    }
                    return;
                }

                clientsByKey.set(key, item);
            }

            discoveredItems.forEach((client) => addClientCandidate({
                ...client,
                isOnline: client && client.isOnline !== false,
                online: client && client.online !== false
            }, false));
            knownClients.forEach((client) => addClientCandidate(client, true));

            return Array.from(clientsByKey.values());
        };

        node.fetchDeviceByTypeAndId = async (deviceType, deviceId) => {
            const definition = getDeviceTypeDefinition(deviceType);
            if (!definition) {
                throw new Error(`Unsupported device type: ${deviceType}`);
            }

            if (definition.type === "site") {
                const sites = await node.fetchSites();
                const selectedId = String(deviceId || "").trim();
                return sites.find((site) => String(site.id || "").trim() === selectedId) || null;
            }

            const scoped = resolveScopedIdentifiers(deviceType, deviceId);
            if (!scoped.siteId || !scoped.resourceId) {
                throw new Error("This selection requires both site and item id.");
            }

            // Detail paths differ for devices and clients, but both are already
            // encoded in the registry definition through detailPath.
            const detailPath = String(definition.detailPath || "")
                .replace(/\{siteId\}/g, encodeURIComponent(scoped.siteId))
                .replace(/\{deviceId\}/g, encodeURIComponent(scoped.resourceId))
                .replace(/\{clientId\}/g, encodeURIComponent(scoped.resourceId));

            let response;
            try {
                response = await node.apiRequest({
                    path: detailPath,
                    method: "GET"
                });
            } catch (error) {
                if (!shouldUseLegacyNetworkFallback(error)) {
                    throw error;
                }
            }

            if (!response || response.statusCode < 200 || response.statusCode >= 300) {
                const statusError = new Error(`Failed to load ${deviceType} ${scoped.resourceId} (${response && response.statusCode ? response.statusCode : "n/a"})`);
                statusError.statusCode = response && response.statusCode ? response.statusCode : undefined;
                if (!shouldUseLegacyNetworkFallback(statusError)) {
                    throw statusError;
                }

                if (definition.type === "device") {
                    const legacyDevices = await fetchLegacyDevices(scoped.siteId);
                    return legacyDevices.find((legacyDevice) => {
                        const candidates = [
                            legacyDevice && legacyDevice.id,
                            legacyDevice && legacyDevice.device_id,
                            legacyDevice && legacyDevice._id,
                            legacyDevice && legacyDevice.mac
                        ];
                        return candidates.some((candidate) => normalizeIdentifierKey(candidate) === normalizeIdentifierKey(scoped.resourceId));
                    }) || null;
                }

                if (definition.type === "client") {
                    const legacyClients = await fetchLegacyKnownClients(scoped.siteId);
                    return legacyClients.find((legacyClient) => {
                        const candidates = [
                            legacyClient && legacyClient.id,
                            legacyClient && legacyClient.clientId,
                            legacyClient && legacyClient.client_id,
                            legacyClient && legacyClient.user_id,
                            legacyClient && legacyClient._id,
                            legacyClient && legacyClient.macAddress,
                            legacyClient && legacyClient.mac
                        ];
                        return candidates.some((candidate) => normalizeIdentifierKey(candidate) === normalizeIdentifierKey(scoped.resourceId));
                    }) || null;
                }

                throw statusError;
            }

            const payload = extractNetworkData(response.payload);
            if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
                return payload;
            }

            return {
                ...payload,
                siteId: payload.siteId || scoped.siteId
            };
        };

        node.fetchCapabilityOptions = async (deviceType, deviceId, capabilityId, capabilityConfig) => {
            // Dynamic option builders may need the live selected device to infer
            // supported actions, fields or value ranges.
            const selectedDevice = deviceId
                ? await node.fetchDeviceByTypeAndId(deviceType, deviceId)
                : null;

            const result = await getCapabilityOptions(deviceType, capabilityId, {
                deviceId,
                device: selectedDevice,
                capabilityConfig,
                fetchDevices: node.fetchDevices,
                fetchDevice: node.fetchDeviceByTypeAndId,
                fetchDevicePorts: node.fetchDevicePorts
            });
            return { ...result, requirements: actionGuidance("network", capabilityId, capabilityConfig, selectedDevice, node.credentials) };
        };

        node.fetchCapabilities = async (deviceType, deviceId) => {
            const selectedDevice = deviceId
                ? await node.fetchDeviceByTypeAndId(deviceType, deviceId)
                : null;

            return getCapabilitiesForType(deviceType, selectedDevice);
        };

        node.buildUnofficialNetworkWebSocketUrl = (siteName = UNOFFICIAL_NETWORK_DEFAULT_SITE) => {
            const normalizedHost = applyPortToHost(
                String(node.host || "")
                    .trim()
                    .replace(/^https?:\/\//i, "")
                    .replace(/\/.*$/, ""),
                node.port
            );
            if (!normalizedHost) {
                throw new Error("The configured host is empty or invalid.");
            }

            const normalizedSiteName = normalizeString(siteName) || UNOFFICIAL_NETWORK_DEFAULT_SITE;
            const url = new URL(`https://${normalizedHost}/proxy/network/wss/s/${encodeURIComponent(normalizedSiteName)}/events`);
            url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
            return url.toString();
        };

        const isUnofficialNetworkStreamSubscriber = (client) => {
            try {
                return Boolean(client && typeof client.shouldReceiveUnofficialNetworkEvents === "function" && client.shouldReceiveUnofficialNetworkEvents());
            } catch (error) {
                return false;
            }
        };

        const getUnofficialNetworkSubscriberSiteId = (client) => {
            try {
                return client && typeof client.getUnofficialNetworkSiteId === "function"
                    ? normalizeString(client.getUnofficialNetworkSiteId())
                    : "";
            } catch (error) {
                return "";
            }
        };

        // The legacy event stream is scoped to one site by its short name, so
        // a subscriber without a known site falls back to the default site.
        const getUnofficialNetworkSubscriberSiteName = (client) => {
            const siteId = getUnofficialNetworkSubscriberSiteId(client);
            if (!siteId) {
                return UNOFFICIAL_NETWORK_DEFAULT_SITE;
            }
            return node.unofficialNetworkSiteNames.get(siteId) || UNOFFICIAL_NETWORK_DEFAULT_SITE;
        };

        node.hasUnofficialNetworkStreamSubscribers = () => node.nodeClients.some(isUnofficialNetworkStreamSubscriber);
        node.isUnofficialNetworkWebSocketConnected = () => node.wsNetworkEvents.size > 0
            && Array.from(node.wsNetworkEvents.values()).every((socket) => (
                socket
                && typeof socket.readyState === "number"
                && socket.readyState === 1
            ));

        node.broadcastUnofficialNetworkEvent = (eventPayload, siteName) => {
            node.nodeClients.forEach((client) => {
                try {
                    if (!client || typeof client.handleNetworkEventUpdate !== "function") {
                        return;
                    }
                    if (siteName && getUnofficialNetworkSubscriberSiteName(client) !== siteName) {
                        return;
                    }
                    client.handleNetworkEventUpdate(eventPayload);
                } catch (error) {
                }
            });
        };

        node.scheduleNetworkReconnect = () => {
            if (node.isClosing || node.reconnectTimer || !node.hasUnofficialNetworkStreamSubscribers()) {
                return;
            }

            node.reconnectTimer = setTimeout(() => {
                node.reconnectTimer = null;
                node.ensureUnofficialNetworkWebSocket();
            }, node.reconnectBackoff.nextDelay());
        };

        async function resolveUnofficialNetworkSiteName(siteId) {
            if (!siteId) {
                return UNOFFICIAL_NETWORK_DEFAULT_SITE;
            }
            if (node.unofficialNetworkSiteNames.has(siteId)) {
                return node.unofficialNetworkSiteNames.get(siteId);
            }

            let siteName = "";
            try {
                siteName = await fetchLegacySiteName(siteId);
            } catch (error) {
                // Not cached, so the next reconnect or subscriber retries.
                node.warn(`Unable to resolve UniFi Network site '${siteId}' for the event stream, using '${UNOFFICIAL_NETWORK_DEFAULT_SITE}': ${error && error.message ? error.message : error}`);
                return UNOFFICIAL_NETWORK_DEFAULT_SITE;
            }

            if (!siteName) {
                node.warn(`UniFi Network site '${siteId}' was not found for the event stream, using '${UNOFFICIAL_NETWORK_DEFAULT_SITE}'.`);
                siteName = UNOFFICIAL_NETWORK_DEFAULT_SITE;
            }
            node.unofficialNetworkSiteNames.set(siteId, siteName);
            return siteName;
        }

        function openUnofficialNetworkSiteSocket(siteName) {
            let WebSocket;
            const apiKey = String(node.getApiKey() || "").trim();
            if (!apiKey) {
                return;
            }

            try {
                ({ WebSocket } = require("ws"));
            } catch (error) {
                node.warn("The 'ws' dependency is not installed. Experimental UniFi Network event stream is disabled until dependencies are installed.");
                return;
            }

            let ws;
            try {
                ws = new WebSocket(node.buildUnofficialNetworkWebSocketUrl(siteName), {
                    headers: buildRequestHeaders(apiKey),
                    rejectUnauthorized: node.rejectUnauthorized
                });
            } catch (error) {
                node.warn(`Unable to open Network websocket: ${error && error.message ? error.message : error}`);
                node.scheduleNetworkReconnect();
                return;
            }

            ws.on("open", () => {
                node.reconnectBackoff.reset();
            });
            attachHeartbeat(ws);

            ws.on("message", (rawData) => {
                try {
                    const text = Buffer.isBuffer(rawData) ? rawData.toString("utf8") : String(rawData);
                    if (!text) {
                        return;
                    }
                    try {
                        node.broadcastUnofficialNetworkEvent(JSON.parse(text), siteName);
                    } catch (error) {
                        node.broadcastUnofficialNetworkEvent({ raw: text }, siteName);
                    }
                } catch (error) {
                }
            });

            ws.on("close", () => {
                try {
                    // A socket closed on purpose has already been detached and
                    // must not schedule a reconnect.
                    if (node.wsNetworkEvents.get(siteName) === ws) {
                        node.wsNetworkEvents.delete(siteName);
                        node.scheduleNetworkReconnect();
                    }
                } catch (error) {
                }
            });

            ws.on("error", () => {
                try {
                    ws.close();
                } catch (error) {
                }
            });

            node.wsNetworkEvents.set(siteName, ws);
        }

        function closeUnofficialNetworkSiteSocket(siteName) {
            const socket = node.wsNetworkEvents.get(siteName);
            if (!socket) {
                return;
            }
            node.wsNetworkEvents.delete(siteName);
            stopHeartbeat(socket);
            try {
                socket.close();
            } catch (error) {
            }
        }

        async function syncUnofficialNetworkWebSockets() {
            if (node.isClosing) {
                return;
            }

            const siteIds = new Set(node.nodeClients
                .filter(isUnofficialNetworkStreamSubscriber)
                .map(getUnofficialNetworkSubscriberSiteId));
            const wantedSiteNames = new Set();
            for (const siteId of siteIds) {
                wantedSiteNames.add(await resolveUnofficialNetworkSiteName(siteId));
            }
            if (node.isClosing) {
                return;
            }

            Array.from(node.wsNetworkEvents.keys())
                .filter((siteName) => !wantedSiteNames.has(siteName))
                .forEach(closeUnofficialNetworkSiteSocket);
            wantedSiteNames.forEach((siteName) => {
                if (!node.wsNetworkEvents.has(siteName)) {
                    openUnofficialNetworkSiteSocket(siteName);
                }
            });
        }

        // Opens one stream per subscribed site and closes streams no longer
        // needed. Calls are serialized so overlapping requests cannot open
        // duplicate sockets while a site name is being resolved.
        node.ensureUnofficialNetworkWebSocket = () => {
            node.unofficialNetworkSync = node.unofficialNetworkSync
                .then(syncUnofficialNetworkWebSockets)
                .catch((error) => {
                    node.warn(`Unable to initialize Network websocket: ${error && error.message ? error.message : error}`);
                });
            return node.unofficialNetworkSync;
        };

        node.closeUnofficialNetworkWebSocket = () => {
            if (node.reconnectTimer) {
                clearTimeout(node.reconnectTimer);
                node.reconnectTimer = null;
            }

            Array.from(node.wsNetworkEvents.keys()).forEach(closeUnofficialNetworkSiteSocket);
        };

        function parsePowerNumber(value) {
            if (typeof value === "number" && Number.isFinite(value)) {
                return value;
            }
            if (typeof value === "string") {
                const parsed = Number.parseFloat(value.replace(",", "."));
                if (Number.isFinite(parsed)) {
                    return parsed;
                }
            }
            return undefined;
        }

        function roundPowerWatts(value) {
            const parsed = parsePowerNumber(value);
            if (!Number.isFinite(parsed)) {
                return undefined;
            }
            return Math.round(parsed * 1000) / 1000;
        }

        function extractPortPoePowerWatts(normalizedPort, poe) {
            const directWattsCandidates = [
                poe && poe.powerW,
                poe && poe.power_w,
                poe && poe.power,
                poe && poe.powerConsumption,
                poe && poe.power_consumption,
                poe && poe.consumption,
                poe && poe.currentPowerW,
                poe && poe.currentPower,
                poe && poe.outputPower,
                poe && poe.output_power,
                normalizedPort && normalizedPort.poePowerW,
                normalizedPort && normalizedPort.poe_power_w,
                normalizedPort && normalizedPort.poe_power,
                normalizedPort && normalizedPort.powerW,
                normalizedPort && normalizedPort.power_w,
                normalizedPort && normalizedPort.power,
                normalizedPort && normalizedPort.powerConsumption,
                normalizedPort && normalizedPort.power_consumption
            ];
            for (const candidate of directWattsCandidates) {
                const watts = roundPowerWatts(candidate);
                if (Number.isFinite(watts)) {
                    return watts;
                }
            }

            const milliWattsCandidates = [
                poe && poe.powerMilliwatts,
                poe && poe.power_mw,
                poe && poe.powerMw,
                poe && poe.consumption_mw,
                normalizedPort && normalizedPort.poePowerMilliwatts,
                normalizedPort && normalizedPort.poe_power_mw,
                normalizedPort && normalizedPort.power_mw
            ];
            for (const candidate of milliWattsCandidates) {
                const milliWatts = parsePowerNumber(candidate);
                if (Number.isFinite(milliWatts)) {
                    return roundPowerWatts(milliWatts / 1000);
                }
            }

            return undefined;
        }

        function extractLegacyPortPoePowerWatts(legacyPort) {
            const item = legacyPort && typeof legacyPort === "object" && !Array.isArray(legacyPort)
                ? legacyPort
                : {};
            const nestedPoe = item.poe && typeof item.poe === "object" ? item.poe : {};

            const wattsCandidates = [
                item.poe_power,
                item.poePower,
                item.poe_power_w,
                item.poe_power_watts,
                item.poe_watts,
                item.poe_current_power,
                item.poe_power_consumption,
                item.power,
                item.power_w,
                item.power_watts,
                nestedPoe.power,
                nestedPoe.powerW,
                nestedPoe.power_w,
                nestedPoe.powerConsumption,
                nestedPoe.outputPower,
                nestedPoe.output_power
            ];
            for (const candidate of wattsCandidates) {
                const watts = roundPowerWatts(candidate);
                if (Number.isFinite(watts)) {
                    return watts;
                }
            }

            const milliWattsCandidates = [
                item.poe_power_mw,
                item.poe_mw,
                item.power_mw,
                nestedPoe.power_mw,
                nestedPoe.powerMilliwatts
            ];
            for (const candidate of milliWattsCandidates) {
                const milliWatts = parsePowerNumber(candidate);
                if (Number.isFinite(milliWatts)) {
                    return roundPowerWatts(milliWatts / 1000);
                }
            }

            return undefined;
        }

        function extractDevicePorts(device) {
            // Switch port information moves around depending on hardware family
            // and firmware version, so probe several common shapes.
            const item = device && typeof device === "object" && !Array.isArray(device)
                ? device
                : {};

            const candidates = [
                item.interfaces && item.interfaces.ports,
                item.interfaces && item.interfaces.ethernet && item.interfaces.ethernet.ports,
                item.ports,
                item.port_table,
                item.portTable
            ].filter((entry) => Array.isArray(entry));

            const ports = candidates.length > 0 ? candidates[0] : [];

            return ports
                .map((port, index) => {
                    const normalized = port && typeof port === "object" ? port : {};
                    const rawIdx = normalized.idx ?? normalized.index ?? normalized.portIdx ?? normalized.port_index ?? normalized.id;
                    const idxNumeric = Number(rawIdx);
                    const idx = Number.isFinite(idxNumeric) ? Math.trunc(idxNumeric) : index + 1;
                    const poe = normalized.poe && typeof normalized.poe === "object" ? normalized.poe : {};
                    const poeEnabled = poe.enabled;
                    const poePowerW = extractPortPoePowerWatts(normalized, poe);
                    // The official API adds the optional "poe" object only to
                    // PoE-capable ports; the legacy port_table uses port_poe/poe_caps.
                    const poeCapable = Object.keys(poe).length > 0
                        || normalized.port_poe === true
                        || Number(normalized.poe_caps) > 0;

                    return {
                        idx,
                        name: String(normalized.name || normalized.portName || `Port ${idx}`),
                        state: String(normalized.state || normalized.status || ""),
                        poeState: String(poe.state || normalized.poe_state || ""),
                        poeEnabled: poeEnabled === true
                            ? "on"
                            : poeEnabled === false
                                ? "off"
                                : "",
                        poePowerW,
                        poeCapable,
                        connectedClientNames: extractPortClientNamesFromRawPort(normalized)
                    };
                })
                .filter((port) => Number.isInteger(port.idx) && port.idx >= 0)
                .sort((a, b) => a.idx - b.idx);
        }

        function normalizeString(value) {
            return String(value || "").trim();
        }

        function stripOfflineTag(value) {
            return String(value || "")
                .replace(/\s*\(\s*offline\s*\)\s*/ig, " ")
                .replace(/\s{2,}/g, " ")
                .trim();
        }

        function normalizeIdentifierKey(value) {
            const normalized = normalizeString(value).toLowerCase();
            return normalized ? normalized.replace(/[^a-z0-9]/g, "") : "";
        }

        function addIdentifierKeys(set, value) {
            const normalized = normalizeString(value).toLowerCase();
            const compact = normalizeIdentifierKey(value);
            if (normalized) {
                set.add(normalized);
            }
            if (compact) {
                set.add(compact);
            }
        }

        function firstNonEmptyString(values) {
            for (const value of values) {
                const normalized = normalizeString(value);
                if (normalized) {
                    return normalized;
                }
            }
            return "";
        }

        function parsePortIndex(value) {
            if (value === undefined || value === null || value === "") {
                return undefined;
            }

            if (typeof value === "number" && Number.isFinite(value)) {
                const normalized = Math.trunc(value);
                return normalized >= 0 ? normalized : undefined;
            }

            const normalizedText = normalizeString(value);
            if (!normalizedText) {
                return undefined;
            }

            const direct = Number(normalizedText);
            if (Number.isFinite(direct)) {
                const parsedDirect = Math.trunc(direct);
                return parsedDirect >= 0 ? parsedDirect : undefined;
            }

            const match = normalizedText.match(/(\d+)/);
            if (!match) {
                return undefined;
            }

            const parsed = Number(match[1]);
            if (!Number.isFinite(parsed)) {
                return undefined;
            }

            const normalized = Math.trunc(parsed);
            return normalized >= 0 ? normalized : undefined;
        }

        function extractClientNameFromEntry(entry) {
            if (!entry) {
                return "";
            }

            if (typeof entry === "string" || typeof entry === "number") {
                return normalizeString(entry);
            }

            if (typeof entry !== "object" || Array.isArray(entry)) {
                return "";
            }

            return stripOfflineTag(firstNonEmptyString([
                entry.name,
                entry.hostname,
                entry.displayName,
                entry.display_name,
                entry.clientName,
                entry.client_name,
                entry.alias,
                entry.macAddress,
                entry.mac,
                entry.ipAddress,
                entry.ip
            ]));
        }

        function extractPortClientNamesFromRawPort(port) {
            const normalizedPort = port && typeof port === "object" && !Array.isArray(port)
                ? port
                : {};
            const values = [];

            const directCollections = [
                normalizedPort.clients,
                normalizedPort.connectedClients,
                normalizedPort.connected_clients,
                normalizedPort.users,
                normalizedPort.user_list,
                normalizedPort.hosts,
                normalizedPort.devices,
                normalizedPort.client_list
            ];

            directCollections.forEach((collection) => {
                if (Array.isArray(collection)) {
                    collection.forEach((entry) => {
                        values.push(extractClientNameFromEntry(entry));
                    });
                }
            });

            values.push(extractClientNameFromEntry(normalizedPort.client));
            values.push(extractClientNameFromEntry(normalizedPort.user));
            values.push(extractClientNameFromEntry(normalizedPort.connectedClient));
            values.push(extractClientNameFromEntry(normalizedPort.connected_client));

            const dedupe = new Set();
            return values
                .map((value) => normalizeString(value))
                .filter((value) => {
                    if (!value || dedupe.has(value)) {
                        return false;
                    }
                    dedupe.add(value);
                    return true;
                });
        }

        function resolveClientUplinkAttachment(client, fallbackClientId) {
            const item = client && typeof client === "object" && !Array.isArray(client)
                ? client
                : {};
            const normalizedClientId = normalizeString(fallbackClientId);

            const uplinkCandidates = [
                item.uplink,
                item.connection && item.connection.uplink,
                item.wiredConnection,
                item.wired && item.wired.uplink,
                item.radio && item.radio.uplink
            ].filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry));
            const uplink = uplinkCandidates.length > 0 ? uplinkCandidates[0] : {};

            const clientScoped = resolveScopedIdentifiers("client", normalizedClientId, item);
            const parsedDeviceCandidate = resolveScopedIdentifiers(
                "device",
                firstNonEmptyString([
                    item.uplinkDeviceId,
                    item.uplink_device_id,
                    item.connectedDeviceId,
                    item.connected_device_id,
                    item.networkDeviceId,
                    item.network_device_id,
                    item.switchId,
                    item.switch_id,
                    item.sw_mac,
                    item.switch_mac,
                    item.uplink_mac,
                    item.uplinkDeviceMac,
                    item.uplink_device_mac,
                    item.accessPointId,
                    item.access_point_id,
                    item.apId,
                    item.ap_id,
                    uplink.deviceId,
                    uplink.device_id,
                    uplink.id,
                    uplink.remoteDeviceId,
                    uplink.remote_device_id,
                    uplink.parentDeviceId,
                    uplink.parent_device_id,
                    uplink.device && uplink.device.id,
                    uplink.remoteDevice && uplink.remoteDevice.id,
                    uplink.parentDevice && uplink.parentDevice.id
                ])
            );

            const siteId = firstNonEmptyString([
                parsedDeviceCandidate.siteId,
                item.siteId,
                item.site_id,
                clientScoped.siteId
            ]);
            const resourceId = firstNonEmptyString([
                parsedDeviceCandidate.resourceId,
                item.uplinkDeviceId,
                item.uplink_device_id,
                item.connectedDeviceId,
                item.connected_device_id,
                item.networkDeviceId,
                item.network_device_id,
                item.switchId,
                item.switch_id,
                item.accessPointId,
                item.access_point_id,
                item.apId,
                item.ap_id,
                uplink.deviceId,
                uplink.device_id,
                uplink.id,
                uplink.remoteDeviceId,
                uplink.remote_device_id,
                uplink.parentDeviceId,
                uplink.parent_device_id,
                uplink.device && uplink.device.id,
                uplink.remoteDevice && uplink.remoteDevice.id,
                uplink.parentDevice && uplink.parentDevice.id
            ]);

            const portIdx = [
                item.uplinkPortIdx,
                item.uplink_port_idx,
                item.uplinkPort,
                item.uplink_port,
                item.switchPort,
                item.switch_port,
                item.switch_port_idx,
                item.portIdx,
                item.port_idx,
                item.port,
                item.swPort,
                item.sw_port,
                item.wiredPort,
                item.wired_port,
                uplink.portIdx,
                uplink.port_index,
                uplink.port,
                uplink.remotePort,
                uplink.remotePortIdx,
                uplink.remote_port,
                uplink.remote_port_idx,
                uplink.devicePort,
                uplink.device_port,
                uplink.localPort,
                uplink.local_port,
                uplink.portNumber,
                uplink.port_number,
                uplink.port && uplink.port.idx,
                uplink.port && uplink.port.index
            ]
                .map((value) => parsePortIndex(value))
                .find((value) => Number.isInteger(value) && value >= 0);

            if (!siteId || !resourceId || !Number.isInteger(portIdx)) {
                return null;
            }

            return {
                siteId,
                resourceId,
                portIdx
            };
        }

        async function fetchLegacySiteName(siteId) {
            const normalizedSiteId = normalizeString(siteId);
            if (!normalizedSiteId) {
                return "";
            }

            node.legacySiteNameById = node.legacySiteNameById || new Map();
            if (node.legacySiteNameById.has(normalizedSiteId)) {
                return node.legacySiteNameById.get(normalizedSiteId);
            }

            const response = await node.legacyApiRequest({
                path: "/api/self/sites",
                method: "GET"
            });

            if (response.statusCode < 200 || response.statusCode >= 300) {
                throw new Error(`Failed to load legacy sites (${response.statusCode})`);
            }

            const sites = normalizeNetworkCollection(response.payload);
            sites.forEach((site) => {
                const siteName = normalizeString(site && site.name);
                [
                    site && site.external_id,
                    site && site._id,
                    site && site.id,
                    site && site.name,
                    site && site.desc
                ].forEach((candidate) => {
                    const key = normalizeString(candidate);
                    if (key && siteName) {
                        node.legacySiteNameById.set(key, siteName);
                    }
                });
            });

            return node.legacySiteNameById.get(normalizedSiteId) || "";
        }

        async function fetchLegacySiteCollection(siteId, collectionPath, timeout) {
            const legacySiteName = await fetchLegacySiteName(siteId);
            if (!legacySiteName) {
                return [];
            }

            const response = await node.legacyApiRequest({
                path: `/api/s/${encodeURIComponent(legacySiteName)}${collectionPath}`,
                method: "GET",
                timeout: Number(timeout) > 0 ? Number(timeout) : 15000
            });

            if (response.statusCode < 200 || response.statusCode >= 300) {
                return [];
            }

            return normalizeNetworkCollection(response.payload);
        }

        async function fetchLegacyClients(siteId, timeout) {
            const clients = await fetchLegacySiteCollection(siteId, "/stat/sta", timeout);
            return clients.map((client) => ({
                ...client,
                __unifiUltimateOnline: true,
                siteId
            }));
        }

        async function fetchLegacyKnownClients(siteId) {
            const [activeClients, allUsers, restUsers] = await Promise.all([
                fetchLegacySiteCollection(siteId, "/stat/sta"),
                fetchLegacySiteCollection(siteId, "/stat/alluser"),
                fetchLegacySiteCollection(siteId, "/rest/user")
            ]);
            const activeKeys = new Set();
            activeClients.forEach((client) => {
                [
                    client && client.mac,
                    client && client.macAddress,
                    client && client.mac_address,
                    client && client._id,
                    client && client.user_id
                ].forEach((value) => {
                    const key = normalizeIdentifierKey(value);
                    if (key) {
                        activeKeys.add(key);
                    }
                });
            });

            const clientsByKey = new Map();
            function addKnownClient(client, online) {
                const item = client && typeof client === "object" && !Array.isArray(client)
                    ? client
                    : null;
                if (!item) {
                    return;
                }

                const key = normalizeIdentifierKey(item.mac)
                    || normalizeIdentifierKey(item.macAddress)
                    || normalizeIdentifierKey(item.mac_address)
                    || normalizeIdentifierKey(item._id)
                    || normalizeIdentifierKey(item.user_id);
                if (!key) {
                    return;
                }

                const isOnline = online || activeKeys.has(key);
                if (clientsByKey.has(key) && !isOnline) {
                    return;
                }

                clientsByKey.set(key, {
                    ...item,
                    __unifiUltimateOnline: isOnline,
                    siteId
                });
            }

            activeClients.forEach((client) => addKnownClient(client, true));
            allUsers.forEach((client) => addKnownClient(client, false));
            restUsers.forEach((client) => addKnownClient(client, false));

            return Array.from(clientsByKey.values()).map((client) => buildLegacyClientSummary(client, siteId));
        }

        async function fetchLegacyDevices(siteId) {
            const devices = await fetchLegacySiteCollection(siteId, "/stat/device");
            const mapped = devices.map((device) => ({
                ...device,
                siteId
            }));
            // Every device read is an opportunity to keep the port-override cache
            // aligned with the controller, so enable/disable can restore VLANs.
            try {
                mapped.forEach((device) => node.ingestPortOverridesFromDevice(device));
            } catch (error) {
                // Cache maintenance must never break the actual device fetch.
            }
            return mapped;
        }

        // What a UniFi network device is, from the legacy stat/device "type".
        function describeUnifiDeviceKind(device) {
            const type = normalizeString(device && device.type).toLowerCase();
            const kinds = {
                uap: "Access point",
                usw: "Switch",
                ugw: "Gateway",
                uxg: "Gateway",
                udm: "Gateway",
                ucg: "Gateway",
                ubb: "Bridge",
                uck: "Cloud Key",
                uph: "Phone"
            };
            return kinds[type] || "UniFi device";
        }

        // What a client is, so that clients with the same name can be told
        // apart in the editor. The official API has no category: Ubiquiti
        // products (Protect cameras, doorbells, NVRs...) carry their product
        // line in the legacy stat/sta entry; other clients show their vendor.
        function describeClientKind(client) {
            const item = client && typeof client === "object" ? client : {};
            const info = [item.unifi_device_info_from_ucore, item.unifi_device_info]
                .find((entry) => entry && typeof entry === "object") || {};
            const productLine = normalizeString(info.product_line || info.productLine).toLowerCase();
            const model = firstNonEmptyString([
                info.product_shortname,
                info.computed_model,
                info.model_name,
                info.name
            ]);
            if (productLine || model) {
                let kind = "UniFi device";
                if (productLine === "protect") {
                    kind = /nvr|cloud\s*key|\bck\b|vault/i.test(model) ? "NVR" : "Camera";
                } else if (productLine === "access") {
                    kind = "Access device";
                } else if (productLine === "talk") {
                    kind = "Phone";
                }
                return model && model.toLowerCase() !== kind.toLowerCase() ? kind + " " + model : kind;
            }
            const vendor = normalizeString(item.oui || item.vendor || item.manufacturer)
                .replace(/[,(].*$/, "")
                .replace(/\s+(co|inc|ltd|llc|corp|corporation|gmbh|s\.?p\.?a|technology|technologies)\.?(\s.*)?$/i, "")
                .trim();
            const shortVendor = vendor.length > 24 ? vendor.slice(0, 25).replace(/\s+\S*$/, "") : vendor;
            return shortVendor ? "Client · " + shortVendor : "Client";
        }

        function buildLegacyClientSummary(client, siteId) {
            const item = client && typeof client === "object" && !Array.isArray(client)
                ? client
                : {};
            const macAddress = firstNonEmptyString([
                item.macAddress,
                item.mac_address,
                item.mac
            ]);
            const id = firstNonEmptyString([
                item.id,
                item.clientId,
                item.client_id,
                item.user_id,
                item._id,
                macAddress
            ]);

            return {
                ...item,
                id,
                clientId: id,
                siteId,
                macAddress,
                isOnline: item.__unifiUltimateOnline === true,
                online: item.__unifiUltimateOnline === true,
                offline: item.__unifiUltimateOnline === false,
                state: item.__unifiUltimateOnline === false ? "offline" : "online",
                name: stripOfflineTag(firstNonEmptyString([
                    item.name,
                    item.hostname,
                    item.displayName,
                    item.display_name,
                    macAddress,
                    id
                ])),
                ipAddress: firstNonEmptyString([
                    item.ipAddress,
                    item.ip_address,
                    item.ip,
                    item.last_ip
                ])
            };
        }

        function resolveLegacyClientAttachment(client, siteId) {
            const item = client && typeof client === "object" && !Array.isArray(client)
                ? client
                : {};
            const resourceId = firstNonEmptyString([
                item.sw_mac,
                item.switch_mac,
                item.uplink_mac,
                item.uplinkDeviceMac,
                item.uplink_device_mac,
                item.uplinkDeviceId,
                item.uplink_device_id
            ]);
            const portIdx = [
                item.sw_port,
                item.switch_port,
                item.switchPort,
                item.uplink_port,
                item.uplinkPort,
                item.port_idx,
                item.portIdx,
                item.port
            ]
                .map((value) => parsePortIndex(value))
                .find((value) => Number.isInteger(value) && value >= 0);

            if (!siteId || !resourceId || !Number.isInteger(portIdx)) {
                return null;
            }

            return {
                siteId,
                resourceId,
                portIdx
            };
        }

        function parseTemperatureNumber(value) {
            if (typeof value === "number" && Number.isFinite(value)) {
                return value;
            }
            if (typeof value === "string") {
                const normalized = value.trim().replace(",", ".");
                if (!normalized) {
                    return undefined;
                }
                const parsed = Number.parseFloat(normalized);
                if (Number.isFinite(parsed)) {
                    return parsed;
                }
            }
            return undefined;
        }

        function normalizeTemperatureCelsius(value, unit) {
            const parsed = parseTemperatureNumber(value);
            if (!Number.isFinite(parsed)) {
                return undefined;
            }

            const normalizedUnit = normalizeString(unit).toLowerCase();
            let celsius = parsed;
            if (["f", "fahrenheit"].includes(normalizedUnit)) {
                celsius = (parsed - 32) * 5 / 9;
            } else if (["k", "kelvin"].includes(normalizedUnit)) {
                celsius = parsed - 273.15;
            }

            return Math.round(celsius * 10) / 10;
        }

        function normalizeTemperatureLabel(key, fallbackLabel) {
            const explicit = normalizeString(fallbackLabel);
            const raw = explicit || normalizeString(key) || "temperature";
            const compact = raw
                .replace(/([a-z])([A-Z])/g, "$1 $2")
                .replace(/[_-]+/g, " ")
                .replace(/\b(temp|temperature|celsius|fahrenheit|kelvin)\b/ig, " ")
                .replace(/\s{2,}/g, " ")
                .trim();

            if (!compact) {
                return "Temperature";
            }

            return compact
                .split(" ")
                .map((part) => {
                    const upper = part.toUpperCase();
                    if (["CPU", "PHY", "SFP", "PSU", "PCB"].includes(upper)) {
                        return upper;
                    }
                    return part.charAt(0).toUpperCase() + part.slice(1);
                })
                .join(" ");
        }

        function isTemperatureKey(key) {
            const normalized = normalizeString(key);
            return /(^|[_\-.])temp(erature)?($|[_\-.])/i.test(normalized)
                || /Temperature$/.test(normalized)
                || /^temp(erature)?$/i.test(normalized);
        }

        function collectTemperatureReadings(source, sourceName) {
            const readings = [];
            const seen = new Set();

            function addReading(name, rawValue, unit, key, path) {
                const valueC = normalizeTemperatureCelsius(rawValue, unit);
                if (!Number.isFinite(valueC)) {
                    return;
                }

                const label = normalizeTemperatureLabel(key, name);
                const normalizedPath = normalizeString(path || key || label);
                const dedupeKey = `${sourceName}:${label.toLowerCase()}:${valueC}:${normalizedPath.toLowerCase()}`;
                if (seen.has(dedupeKey)) {
                    return;
                }
                seen.add(dedupeKey);
                readings.push({
                    name: label,
                    valueC,
                    unit: "C",
                    source: sourceName,
                    key: normalizedPath || undefined
                });
            }

            function walk(value, path, depth) {
                if (!value || typeof value !== "object" || depth > 5) {
                    return;
                }

                if (Array.isArray(value)) {
                    value.forEach((entry, index) => walk(entry, `${path}[${index}]`, depth + 1));
                    return;
                }

                const objectName = firstNonEmptyString([
                    value.name,
                    value.label,
                    value.type,
                    value.sensor,
                    value.description
                ]);
                const objectDescriptor = firstNonEmptyString([
                    value.type,
                    value.sensor,
                    value.category,
                    value.metric,
                    value.kind,
                    objectName
                ]);
                const objectUnit = firstNonEmptyString([
                    value.unit,
                    value.units,
                    value.scale
                ]);
                if ((objectName && isTemperatureKey(objectName)) || isTemperatureKey(objectDescriptor) || isTemperatureKey(path)) {
                    [
                        value.value,
                        value.current,
                        value.currentValue,
                        value.temperature,
                        value.temp
                    ].forEach((candidate) => addReading(objectName || objectDescriptor, candidate, objectUnit, objectDescriptor || objectName, path));
                }

                Object.entries(value).forEach(([key, entryValue]) => {
                    const entryPath = path ? `${path}.${key}` : key;
                    const keyLooksLikeTemperature = isTemperatureKey(key);
                    if (keyLooksLikeTemperature) {
                        if (entryValue && typeof entryValue === "object") {
                            const nestedUnit = firstNonEmptyString([
                                entryValue.unit,
                                entryValue.units,
                                entryValue.scale,
                                objectUnit
                            ]);
                            [
                                entryValue.value,
                                entryValue.current,
                                entryValue.currentValue,
                                entryValue.celsius,
                                entryValue.c,
                                entryValue.temperature,
                                entryValue.temp
                            ].forEach((candidate) => addReading(objectName || key, candidate, nestedUnit, key, entryPath));
                        } else {
                            addReading(objectName || key, entryValue, objectUnit, key, entryPath);
                        }
                    }

                    if (entryValue && typeof entryValue === "object") {
                        walk(entryValue, entryPath, depth + 1);
                    }
                });
            }

            walk(source, "", 0);
            return readings;
        }

        function buildSelectedDeviceKeySet(deviceId, device) {
            const scopedDevice = resolveScopedIdentifiers("device", deviceId, device);
            const selectedDevice = device && typeof device === "object" && !Array.isArray(device)
                ? device
                : {};
            const selectedDeviceKeys = new Set();
            [
                scopedDevice.resourceId,
                selectedDevice.id,
                selectedDevice.deviceId,
                selectedDevice.device_id,
                selectedDevice._id,
                selectedDevice.macAddress,
                selectedDevice.mac,
                selectedDevice.mac_address,
                selectedDevice.serial,
                selectedDevice.serialNumber
            ].forEach((value) => addIdentifierKeys(selectedDeviceKeys, value));
            return {
                scopedDevice,
                selectedDevice,
                selectedDeviceKeys
            };
        }

        function findMatchingLegacyDevice(legacyDevices, selectedDeviceKeys) {
            return (Array.isArray(legacyDevices) ? legacyDevices : []).find((legacyDevice) => {
                return [
                    legacyDevice && legacyDevice.device_id,
                    legacyDevice && legacyDevice.id,
                    legacyDevice && legacyDevice._id,
                    legacyDevice && legacyDevice.mac,
                    legacyDevice && legacyDevice.macAddress,
                    legacyDevice && legacyDevice.serial,
                    legacyDevice && legacyDevice.serialNumber
                ].some((value) => {
                    const rawKey = normalizeString(value).toLowerCase();
                    const compactKey = normalizeIdentifierKey(value);
                    return selectedDeviceKeys.has(rawKey) || selectedDeviceKeys.has(compactKey);
                });
            }) || null;
        }

        node.fetchDeviceTemperatures = async (deviceId) => {
            const device = await node.fetchDeviceByTypeAndId("device", deviceId);
            const {
                scopedDevice,
                selectedDevice,
                selectedDeviceKeys
            } = buildSelectedDeviceKeySet(deviceId, device);

            const sources = [];
            const officialReadings = collectTemperatureReadings(device, "official");
            if (officialReadings.length > 0) {
                sources.push("official");
            }

            let legacyDevice = null;
            let legacyReadings = [];
            if (scopedDevice.siteId) {
                try {
                    const legacyDevices = await fetchLegacyDevices(scopedDevice.siteId);
                    legacyDevice = findMatchingLegacyDevice(legacyDevices, selectedDeviceKeys);
                    legacyReadings = collectTemperatureReadings(legacyDevice, "legacy");
                    if (legacyReadings.length > 0) {
                        sources.push("legacy");
                    }
                } catch (error) {
                    legacyDevice = null;
                    legacyReadings = [];
                }
            }

            const dedupe = new Set();
            const temperatures = officialReadings.concat(legacyReadings).filter((reading) => {
                const key = `${normalizeString(reading.name).toLowerCase()}:${reading.valueC}`;
                if (dedupe.has(key)) {
                    return false;
                }
                dedupe.add(key);
                return true;
            });
            const maxTemperatureC = temperatures.reduce((max, reading) => {
                const value = Number(reading && reading.valueC);
                if (!Number.isFinite(value)) {
                    return max;
                }
                return Number.isFinite(max) ? Math.max(max, value) : value;
            }, NaN);
            const primaryTemperatureC = temperatures.length > 0
                ? Number(temperatures[0].valueC)
                : NaN;
            const deviceName = firstNonEmptyString([
                selectedDevice.name,
                selectedDevice.displayName,
                selectedDevice.hostname,
                legacyDevice && legacyDevice.name,
                legacyDevice && legacyDevice.hostname,
                scopedDevice.resourceId
            ]);

            return {
                device: {
                    ...selectedDevice,
                    ...(legacyDevice ? { legacyDevice } : {})
                },
                sources,
                payload: {
                    deviceId,
                    siteId: scopedDevice.siteId || undefined,
                    resourceId: scopedDevice.resourceId || undefined,
                    deviceName: deviceName || undefined,
                    hasTemperatures: temperatures.length > 0,
                    temperatureC: Number.isFinite(primaryTemperatureC) ? primaryTemperatureC : undefined,
                    maxTemperatureC: Number.isFinite(maxTemperatureC) ? maxTemperatureC : undefined,
                    temperatures
                }
            };
        };

        // "shared" lets a caller reading many switches in one go reuse the
        // site-wide client and legacy lookups instead of repeating them per switch.
        function sharedLookup(shared, key, factory) {
            if (!shared) {
                return factory();
            }
            if (!shared[key]) {
                shared[key] = factory();
            }
            return shared[key];
        }

        node.fetchDevicePorts = async (deviceId, shared) => {
            const device = await node.fetchDeviceByTypeAndId("device", deviceId);
            const ports = extractDevicePorts(device);
            if (!Array.isArray(ports) || ports.length === 0) {
                return [];
            }

            const scopedDevice = resolveScopedIdentifiers("device", deviceId, device);
            if (!scopedDevice.siteId || !scopedDevice.resourceId) {
                return ports;
            }

            const selectedDevice = device && typeof device === "object" && !Array.isArray(device)
                ? device
                : {};
            const selectedDeviceKeys = new Set();
            [
                scopedDevice.resourceId,
                selectedDevice.id,
                selectedDevice.deviceId,
                selectedDevice.device_id,
                selectedDevice.macAddress,
                selectedDevice.mac,
                selectedDevice.mac_address
            ].forEach((value) => addIdentifierKeys(selectedDeviceKeys, value));

            let clients = [];
            try {
                clients = await sharedLookup(shared, "clients", () => node.fetchDevices("client"));
            } catch (error) {
                clients = [];
            }

            const clientsByPortIdx = new Map();
            const legacyPortPowerByIdx = new Map();
            const legacyPoeCapableIdx = new Set();
            // PoE on/off from the legacy port_table, for ports the official
            // API gives no "poe" object (the PoE passthrough port of an
            // in-wall access point or a UDB): on unless poe_mode is "off".
            const legacyPoeEnabledByIdx = new Map();
            function matchesSelectedDevice(attachment) {
                if (!attachment || attachment.siteId !== scopedDevice.siteId) {
                    return false;
                }
                const rawKey = normalizeString(attachment.resourceId).toLowerCase();
                const compactKey = normalizeIdentifierKey(attachment.resourceId);
                return selectedDeviceKeys.has(rawKey) || selectedDeviceKeys.has(compactKey);
            }

            function addEndpointToPort(portIdx, endpoint) {
                if (!Number.isInteger(portIdx) || portIdx < 0) {
                    return;
                }

                const list = clientsByPortIdx.get(portIdx) || [];
                list.push(endpoint);
                clientsByPortIdx.set(portIdx, list);
            }

            function addClientToPort(client, fallbackClientId, attachment) {
                if (!matchesSelectedDevice(attachment)) {
                    return;
                }

                const summary = summarizeDevice("client", client);
                addEndpointToPort(attachment.portIdx, {
                    id: normalizeString(summary.id || fallbackClientId),
                    name: normalizeString(summary.name || fallbackClientId || "Client"),
                    state: normalizeString(summary.state || ""),
                    kind: describeClientKind(client),
                    siteId: normalizeString(summary.siteId || attachment.siteId),
                    resourceId: normalizeString(summary.resourceId || "")
                });
            }

            await Promise.all(clients.map(async (entry) => {
                const client = entry && typeof entry === "object" && !Array.isArray(entry) ? entry : null;
                if (!client) {
                    return;
                }

                const clientSiteId = normalizeString(client.siteId || client.site_id);
                if (clientSiteId && clientSiteId !== scopedDevice.siteId) {
                    return;
                }

                const fallbackClientId = firstNonEmptyString([
                    client.id,
                    client.clientId,
                    client.deviceId,
                    client.resourceId,
                    client.macAddress,
                    client.mac
                ]);
                const scopedClientId = encodeScopedDeviceId(clientSiteId || scopedDevice.siteId, fallbackClientId) || fallbackClientId;
                const attachment = resolveClientUplinkAttachment(client, scopedClientId);
                if (attachment) {
                    addClientToPort(client, scopedClientId, attachment);
                    return;
                }

                if (!scopedClientId) {
                    return;
                }
                // Details are asked only for the clients that can be on this
                // switch's ports now. 1.1.34 asked for every client, offline
                // ones included (the controller's known clients): each of
                // those answered 404 and fell back to reading three full
                // client lists, about 660 requests per switch read, and three
                // nodes reading at once made the controller answer 502.
                // An offline client is on no port, and the detail of a known
                // client carries no port either.
                if (client.__unifiUltimateOnline === false) {
                    return;
                }
                // The list names the device the client hangs from, not its
                // port (Network 11): skip the clients of other devices.
                const listedUplinkId = firstNonEmptyString([
                    client.uplinkDeviceId,
                    client.uplink_device_id,
                    client.uplink && client.uplink.deviceId,
                    client.uplink && client.uplink.device_id
                ]);
                if (listedUplinkId && !selectedDeviceKeys.has(normalizeString(listedUplinkId).toLowerCase())
                    && !selectedDeviceKeys.has(normalizeIdentifierKey(listedUplinkId))) {
                    return;
                }

                try {
                    const detailedClient = await sharedLookup(shared, "client:" + scopedClientId,
                        () => node.fetchDeviceByTypeAndId("client", scopedClientId));
                    const detailedAttachment = resolveClientUplinkAttachment(detailedClient, scopedClientId);
                    if (detailedAttachment) {
                        addClientToPort(detailedClient || client, scopedClientId, detailedAttachment);
                    }
                } catch (error) {
                }
            }));

            try {
                const legacyClients = await sharedLookup(shared, "legacyClients:" + scopedDevice.siteId,
                    () => fetchLegacyClients(scopedDevice.siteId));
                legacyClients.forEach((legacyClient) => {
                    const attachment = resolveLegacyClientAttachment(legacyClient, scopedDevice.siteId);
                    if (!attachment) {
                        return;
                    }
                    const normalizedClient = buildLegacyClientSummary(legacyClient, scopedDevice.siteId);
                    addClientToPort(normalizedClient, normalizedClient.id, attachment);
                });
            } catch (error) {
            }

            try {
                const legacyDevices = await sharedLookup(shared, "legacyDevices:" + scopedDevice.siteId,
                    () => fetchLegacyDevices(scopedDevice.siteId));
                const legacyDeviceNamesByMac = new Map();
                const legacyDeviceKindsByMac = new Map();
                legacyDevices.forEach((legacyDevice) => {
                    const mac = normalizeIdentifierKey(legacyDevice && legacyDevice.mac);
                    if (mac) {
                        legacyDeviceKindsByMac.set(mac, describeUnifiDeviceKind(legacyDevice));
                    }
                    const name = firstNonEmptyString([
                        legacyDevice && legacyDevice.name,
                        legacyDevice && legacyDevice.displayName,
                        legacyDevice && legacyDevice.hostname,
                        legacyDevice && legacyDevice.mac
                    ]);
                    if (mac && name) {
                        legacyDeviceNamesByMac.set(mac, name);
                    }
                });

                const selectedLegacyDevice = legacyDevices.find((legacyDevice) => {
                    return [
                        legacyDevice && legacyDevice.device_id,
                        legacyDevice && legacyDevice.id,
                        legacyDevice && legacyDevice._id,
                        legacyDevice && legacyDevice.mac
                    ].some((value) => {
                        const rawKey = normalizeString(value).toLowerCase();
                        const compactKey = normalizeIdentifierKey(value);
                        return selectedDeviceKeys.has(rawKey) || selectedDeviceKeys.has(compactKey);
                    });
                });
                const legacyPortTable = Array.isArray(selectedLegacyDevice && selectedLegacyDevice.port_table)
                    ? selectedLegacyDevice.port_table
                    : [];
                legacyPortTable.forEach((legacyPort, index) => {
                    const idx = parsePortIndex(
                        legacyPort && (
                            legacyPort.port_idx
                            ?? legacyPort.idx
                            ?? legacyPort.port_index
                            ?? legacyPort.index
                            ?? (index + 1)
                        )
                    );
                    if (!Number.isInteger(idx) || idx < 0) {
                        return;
                    }
                    const powerW = extractLegacyPortPoePowerWatts(legacyPort);
                    if (Number.isFinite(powerW)) {
                        legacyPortPowerByIdx.set(idx, powerW);
                    }
                    if (legacyPort && (legacyPort.port_poe === true || Number(legacyPort.poe_caps) > 0)) {
                        legacyPoeCapableIdx.add(idx);
                        const legacyPoeMode = normalizeString(legacyPort.poe_mode);
                        if (legacyPoeMode) {
                            legacyPoeEnabledByIdx.set(idx, legacyPoeMode === "off" ? "off" : "on");
                        }
                    }
                });

                const downlinks = Array.isArray(selectedLegacyDevice && selectedLegacyDevice.downlink_table)
                    ? selectedLegacyDevice.downlink_table
                    : [];
                downlinks.forEach((downlink) => {
                    const portIdx = parsePortIndex(downlink && downlink.port_idx);
                    const mac = firstNonEmptyString([
                        downlink && downlink.mac,
                        downlink && downlink.chassis_id
                    ]);
                    const name = legacyDeviceNamesByMac.get(normalizeIdentifierKey(mac)) || mac;
                    if (!Number.isInteger(portIdx) || !name) {
                        return;
                    }
                    addEndpointToPort(portIdx, {
                        id: mac,
                        name,
                        state: "Device",
                        kind: legacyDeviceKindsByMac.get(normalizeIdentifierKey(mac)) || "Network device",
                        siteId: scopedDevice.siteId,
                        resourceId: mac
                    });
                });

                const lldpEntries = Array.isArray(selectedLegacyDevice && selectedLegacyDevice.lldp_table)
                    ? selectedLegacyDevice.lldp_table
                    : [];
                lldpEntries.forEach((entry) => {
                    const portIdx = parsePortIndex(entry && entry.local_port_idx);
                    const mac = firstNonEmptyString([
                        entry && entry.chassis_id,
                        entry && entry.mac
                    ]);
                    const name = firstNonEmptyString([
                        legacyDeviceNamesByMac.get(normalizeIdentifierKey(mac)),
                        entry && entry.system_name,
                        entry && entry.name,
                        mac
                    ]);
                    if (!Number.isInteger(portIdx) || !name) {
                        return;
                    }
                    addEndpointToPort(portIdx, {
                        id: mac,
                        name,
                        state: "Device",
                        kind: legacyDeviceKindsByMac.get(normalizeIdentifierKey(mac)) || "Network device",
                        siteId: scopedDevice.siteId,
                        resourceId: mac
                    });
                });
            } catch (error) {
            }

            return ports.map((port) => {
                const connectedClients = clientsByPortIdx.get(port.idx) || [];
                const directClientNames = Array.isArray(port.connectedClientNames)
                    ? port.connectedClientNames.map((name) => normalizeString(name)).filter(Boolean)
                    : [];
                const inferredClientNames = connectedClients
                    .map((client) => normalizeString(client.name))
                    .filter(Boolean);
                const namesDedupe = new Set();
                const connectedClientNames = directClientNames
                    .concat(inferredClientNames)
                    .filter((name) => {
                        if (namesDedupe.has(name)) {
                            return false;
                        }
                        namesDedupe.add(name);
                        return true;
                    });

                const mergedPowerW = Number.isFinite(Number(port.poePowerW))
                    ? Number(port.poePowerW)
                    : legacyPortPowerByIdx.get(port.idx);

                return {
                    ...port,
                    poePowerW: Number.isFinite(mergedPowerW)
                        ? Math.round(mergedPowerW * 1000) / 1000
                        : undefined,
                    poeCapable: port.poeCapable === true || legacyPoeCapableIdx.has(port.idx),
                    poeEnabled: port.poeEnabled || legacyPoeEnabledByIdx.get(port.idx) || "",
                    connectedClients,
                    connectedClientNames,
                    connectedClientCount: connectedClients.length
                };
            });
        };

        // Every port of every switch, for the editor's target list. Devices are
        // read in parallel and share one set of client/legacy lookups.
        node.fetchSwitchPortCatalog = async () => {
            const devices = await node.fetchDevices("device");
            const shared = {};
            // Only devices that switch traffic (switches and gateways with
            // ports): access points are skipped. The official list reports
            // "features", the legacy one a device "type".
            function canSwitch(device) {
                const features = device && device.features;
                if (Array.isArray(features)) {
                    return features.some((feature) => String(feature).toLowerCase() === "switching");
                }
                const legacyType = String(device && device.type || "").toLowerCase();
                return legacyType !== "uap";
            }
            const switches = await Promise.all(devices.filter(canSwitch).map(async (device) => {
                const summary = summarizeDevice("device", device);
                if (!summary.id) {
                    return null;
                }
                let ports = [];
                try {
                    ports = await node.fetchDevicePorts(summary.id, shared);
                } catch (error) {
                    ports = [];
                }
                if (!Array.isArray(ports) || ports.length === 0) {
                    return null;
                }
                return {
                    deviceId: summary.id,
                    deviceName: summary.name,
                    model: summary.state,
                    siteName: summary.siteName,
                    ports: ports.map((port) => ({
                        idx: port.idx,
                        name: port.name,
                        state: port.state,
                        poeCapable: port.poeCapable === true,
                        poeEnabled: port.poeEnabled,
                        poePowerW: port.poePowerW,
                        connectedClients: (port.connectedClients || []).map((client) => ({
                            id: client.id,
                            name: client.name,
                            kind: client.kind || ""
                        })),
                        connectedClientNames: port.connectedClientNames || []
                    }))
                };
            }));
            return switches
                .filter(Boolean)
                .sort((a, b) => String(a.deviceName).localeCompare(String(b.deviceName)));
        };

        node.fetchDevicePortsPowerLite = async (deviceId) => {
            const device = await node.fetchDeviceByTypeAndId("device", deviceId);
            const ports = extractDevicePorts(device);
            if (!Array.isArray(ports) || ports.length === 0) {
                return [];
            }

            const hasOfficialPower = ports.some((port) => Number.isFinite(Number(port && port.poePowerW)));
            if (hasOfficialPower) {
                return ports.map((port) => ({
                    ...port,
                    poePowerW: Number.isFinite(Number(port && port.poePowerW))
                        ? Math.round(Number(port.poePowerW) * 1000) / 1000
                        : undefined
                }));
            }

            const scopedDevice = resolveScopedIdentifiers("device", deviceId, device);
            if (!scopedDevice.siteId || !scopedDevice.resourceId) {
                return ports;
            }

            const selectedDevice = device && typeof device === "object" && !Array.isArray(device)
                ? device
                : {};
            const selectedDeviceKeys = new Set();
            [
                scopedDevice.resourceId,
                selectedDevice.id,
                selectedDevice.deviceId,
                selectedDevice.device_id,
                selectedDevice.macAddress,
                selectedDevice.mac,
                selectedDevice.mac_address
            ].forEach((value) => addIdentifierKeys(selectedDeviceKeys, value));

            let legacyPortPowerByIdx = new Map();
            try {
                const legacyDevices = await fetchLegacyDevices(scopedDevice.siteId);
                const selectedLegacyDevice = legacyDevices.find((legacyDevice) => {
                    return [
                        legacyDevice && legacyDevice.device_id,
                        legacyDevice && legacyDevice.id,
                        legacyDevice && legacyDevice._id,
                        legacyDevice && legacyDevice.mac
                    ].some((value) => {
                        const rawKey = normalizeString(value).toLowerCase();
                        const compactKey = normalizeIdentifierKey(value);
                        return selectedDeviceKeys.has(rawKey) || selectedDeviceKeys.has(compactKey);
                    });
                });

                const legacyPortTable = Array.isArray(selectedLegacyDevice && selectedLegacyDevice.port_table)
                    ? selectedLegacyDevice.port_table
                    : [];
                legacyPortTable.forEach((legacyPort, index) => {
                    const idx = parsePortIndex(
                        legacyPort && (
                            legacyPort.port_idx
                            ?? legacyPort.idx
                            ?? legacyPort.port_index
                            ?? legacyPort.index
                            ?? (index + 1)
                        )
                    );
                    if (!Number.isInteger(idx) || idx < 0) {
                        return;
                    }
                    const powerW = extractLegacyPortPoePowerWatts(legacyPort);
                    if (Number.isFinite(powerW)) {
                        legacyPortPowerByIdx.set(idx, powerW);
                    }
                });
            } catch (error) {
                legacyPortPowerByIdx = new Map();
            }

            return ports.map((port) => {
                const mergedPowerW = Number.isFinite(Number(port && port.poePowerW))
                    ? Number(port.poePowerW)
                    : legacyPortPowerByIdx.get(port.idx);
                return {
                    ...port,
                    poePowerW: Number.isFinite(mergedPowerW)
                        ? Math.round(mergedPowerW * 1000) / 1000
                        : undefined
                };
            });
        };

        node.fetchPowerObservationSnapshot = async (deviceId) => {
            const ports = await node.fetchDevicePortsPowerLite(deviceId);
            const portsByIdx = new Map();
            let powerSum = 0;
            let powerCount = 0;

            ports.forEach((entry) => {
                const port = entry && typeof entry === "object" && !Array.isArray(entry)
                    ? entry
                    : {};
                const idx = resolveObservedPortIdx(port.idx);
                if (Number.isInteger(idx) && idx >= 0) {
                    portsByIdx.set(idx, port);
                }
                const power = Number(port.poePowerW);
                if (Number.isFinite(power)) {
                    powerSum += power;
                    powerCount += 1;
                }
            });

            const totalPower = Math.round(powerSum * 1000) / 1000;
            return {
                portsByIdx,
                powerConsumptionSwitchTotal: powerCount > 0 && Number.isFinite(totalPower)
                    ? totalPower
                    : undefined
            };
        };

        node.notifyPowerObserverClient = (client, event) => {
            if (!client || typeof client.handleNetworkPoePowerObservationUpdate !== "function") {
                return;
            }
            try {
                client.handleNetworkPoePowerObservationUpdate(event);
            } catch (error) {
            }
        };

        node.getPowerObservationClients = () => {
            return node.nodeClients
                .map((client) => {
                    if (!client || typeof client.getNetworkPoePowerObservationDescriptor !== "function") {
                        return null;
                    }
                    let descriptor;
                    try {
                        descriptor = client.getNetworkPoePowerObservationDescriptor();
                    } catch (error) {
                        return null;
                    }
                    if (!descriptor || typeof descriptor !== "object") {
                        return null;
                    }

                    const deviceId = normalizeString(descriptor.deviceId);
                    const portIdx = resolveObservedPortIdx(descriptor.portIdx);
                    if (!deviceId || !Number.isInteger(portIdx)) {
                        return null;
                    }

                    return {
                        client,
                        descriptor: {
                            deviceId,
                            portIdx,
                            intervalSeconds: node.powerObservationIntervalSeconds
                        }
                    };
                })
                .filter(Boolean);
        };

        node.refreshPowerObservationScheduler = () => {
            const activeClientIds = new Set(
                node.getPowerObservationClients()
                    .map((entry) => normalizeString(entry.client && entry.client.id))
                    .filter(Boolean)
            );

            Array.from(node.powerObserverNodeState.keys()).forEach((clientId) => {
                if (!activeClientIds.has(clientId)) {
                    node.powerObserverNodeState.delete(clientId);
                }
            });

            if (activeClientIds.size === 0 || node.isClosing) {
                node.stopPowerObservationScheduler();
                return;
            }

            if (!node.powerObserverTimer) {
                node.powerObserverTimer = setInterval(() => {
                    node.pollPowerObservers().catch(() => {
                    });
                }, POWER_OBSERVER_SCHEDULER_TICK_MS);
            }
            node.updateObserverDebugStatus();
        };

        node.getPowerObservationClientState = (clientId) => {
            const normalizedClientId = normalizeString(clientId);
            if (!normalizedClientId) {
                return null;
            }
            if (!node.powerObserverNodeState.has(normalizedClientId)) {
                node.powerObserverNodeState.set(normalizedClientId, {
                    nextRunAt: Date.now(),
                    hasObservedPower: false,
                    lastObservedPowerW: undefined
                });
            }
            return node.powerObserverNodeState.get(normalizedClientId);
        };

        node.stopPowerObservationScheduler = () => {
            if (node.powerObserverTimer) {
                clearInterval(node.powerObserverTimer);
                node.powerObserverTimer = null;
            }
            node.updateObserverDebugStatus();
        };

        node.pollPowerObservers = async () => {
            if (node.powerObserverPollInProgress) {
                return;
            }
            node.powerObserverPollInProgress = true;

            try {
                const observedClients = node.getPowerObservationClients();
                if (observedClients.length === 0) {
                    node.stopPowerObservationScheduler();
                    return;
                }

                const now = Date.now();
                const dueByDevice = new Map();
                observedClients.forEach((entry) => {
                    const clientId = normalizeString(entry.client && entry.client.id);
                    if (!clientId) {
                        return;
                    }
                    const state = node.getPowerObservationClientState(clientId);
                    if (!state || Number(state.nextRunAt) > now) {
                        return;
                    }

                    state.nextRunAt = now + (entry.descriptor.intervalSeconds * 1000);
                    const list = dueByDevice.get(entry.descriptor.deviceId) || [];
                    list.push({
                        client: entry.client,
                        descriptor: entry.descriptor,
                        state
                    });
                    dueByDevice.set(entry.descriptor.deviceId, list);
                });

                if (dueByDevice.size === 0) {
                    return;
                }

                for (const [deviceId, entries] of dueByDevice.entries()) {
                    let snapshot;
                    try {
                        snapshot = await node.fetchPowerObservationSnapshot(deviceId);
                    } catch (error) {
                        continue;
                    }

                    entries.forEach((entry) => {
                        const selectedPort = snapshot.portsByIdx.get(entry.descriptor.portIdx) || null;
                        if (!selectedPort) {
                            node.notifyPowerObserverClient(entry.client, {
                                source: entry.state.hasObservedPower ? "poll" : "startup",
                                available: false,
                                deviceId: entry.descriptor.deviceId,
                                portIdx: entry.descriptor.portIdx,
                                intervalSeconds: entry.descriptor.intervalSeconds
                            });
                            return;
                        }

                        const source = entry.state.hasObservedPower ? "poll" : "startup";
                        const numericPower = Number(selectedPort.poePowerW);
                        const powerW = Number.isFinite(numericPower) ? numericPower : undefined;
                        const powerChanged = hasObservedPowerChanged(entry.state.lastObservedPowerW, powerW);

                        entry.state.lastObservedPowerW = powerW;
                        entry.state.hasObservedPower = true;

                        node.notifyPowerObserverClient(entry.client, {
                            source,
                            available: true,
                            deviceId: entry.descriptor.deviceId,
                            portIdx: entry.descriptor.portIdx,
                            intervalSeconds: entry.descriptor.intervalSeconds,
                            selectedPort,
                            powerConsumptionSwitchTotal: snapshot.powerConsumptionSwitchTotal,
                            portPowerW: powerW,
                            powerChanged
                        });
                    });
                }
            } finally {
                node.powerObserverPollInProgress = false;
                node.updateObserverDebugStatus();
            }
        };

        node.fetchPresenceObservationSnapshot = async (clientId, timeout) => {
            const scoped = resolveScopedIdentifiers("client", clientId);
            if (!scoped.siteId || !scoped.resourceId) {
                throw new Error("Client selection is invalid. Re-select the client from the editor.");
            }

            const response = await node.apiRequest({
                path: `/v1/sites/${encodeURIComponent(scoped.siteId)}/clients/${encodeURIComponent(scoped.resourceId)}`,
                method: "GET",
                timeout: Number(timeout) > 0 ? Number(timeout) : 8000
            });

            if (response.statusCode === 404) {
                return {
                    found: false,
                    connected: false,
                    statusCode: 404,
                    client: null
                };
            }
            if (response.statusCode < 200 || response.statusCode >= 300) {
                return {
                    found: false,
                    connected: false,
                    statusCode: response.statusCode,
                    client: null,
                    error: `Client lookup failed (${response.statusCode})`
                };
            }

            const client = extractNetworkData(response.payload);
            return {
                found: true,
                connected: true,
                statusCode: response.statusCode,
                client: client && typeof client === "object" && !Array.isArray(client) ? client : null
            };
        };

        node.fetchActivePresenceClients = async (siteId, timeout) => {
            const normalizedSiteId = normalizeString(siteId);
            if (!normalizedSiteId) {
                throw new Error("Client selection is invalid. Re-select the client from the editor.");
            }

            // Name matching needs the currently connected population, not the
            // historical known-client list. Query both sources so aliases and
            // hostnames remain available across controller/API versions.
            const results = await Promise.allSettled([
                node.fetchPagedCollection({
                    path: `/v1/sites/${encodeURIComponent(normalizedSiteId)}/clients`,
                    timeout: Number(timeout) > 0 ? Number(timeout) : 8000
                }),
                fetchLegacyClients(normalizedSiteId, Number(timeout) > 0 ? Number(timeout) : 8000)
            ]);
            const successful = results.filter((result) => result.status === "fulfilled");
            if (successful.length === 0) {
                const firstFailure = results.find((result) => result.status === "rejected");
                throw (firstFailure && firstFailure.reason) || new Error("Unable to load active clients.");
            }

            const officialClients = results[0].status === "fulfilled" && Array.isArray(results[0].value)
                ? results[0].value
                : [];
            const legacyClients = results[1].status === "fulfilled" && Array.isArray(results[1].value)
                ? results[1].value
                : [];

            return officialClients
                .map((client) => ({
                    ...client,
                    siteId: client && (client.siteId || client.site_id) || normalizedSiteId,
                    isOnline: true,
                    online: true,
                    offline: false
                }))
                .concat(legacyClients.map((client) => ({
                    ...client,
                    siteId: client && (client.siteId || client.site_id) || normalizedSiteId,
                    isOnline: true,
                    online: true,
                    offline: false
                })));
        };

        node.fetchPresenceObservationSnapshotByName = async (clientId, clientName, timeout, activeClients) => {
            const scoped = resolveScopedIdentifiers("client", clientId);
            const normalizedClientName = normalizeString(clientName);
            if (!scoped.siteId || !normalizedClientName) {
                throw new Error("Client name selection is invalid. Re-select the client from the editor.");
            }

            const clients = Array.isArray(activeClients)
                ? activeClients
                : await node.fetchActivePresenceClients(scoped.siteId, timeout);
            const matches = findActiveClientsByName(clients, normalizedClientName);
            if (matches.length === 0) {
                return {
                    found: false,
                    connected: false,
                    statusCode: 404,
                    client: null,
                    matchBy: "name",
                    clientName: normalizedClientName,
                    matchCount: 0
                };
            }

            // The official and legacy collections can describe the same active
            // client. Count unique identities so metadata is not inflated.
            const uniqueMatches = new Map();
            matches.forEach((client, index) => {
                const key = normalizeIdentifierKey(client && (client.macAddress || client.mac_address || client.mac))
                    || normalizeIdentifierKey(resolveClientResourceId(client))
                    || String(index);
                if (!uniqueMatches.has(key)) {
                    uniqueMatches.set(key, client);
                }
            });
            const matchedClient = uniqueMatches.values().next().value;
            const matchedResourceId = resolveClientResourceId(matchedClient);
            const matchedClientId = encodeScopedDeviceId(scoped.siteId, matchedResourceId) || matchedResourceId;

            return {
                found: true,
                connected: true,
                statusCode: 200,
                client: {
                    ...matchedClient,
                    siteId: matchedClient && (matchedClient.siteId || matchedClient.site_id) || scoped.siteId
                },
                matchBy: "name",
                clientName: normalizedClientName,
                matchCount: uniqueMatches.size,
                matchedClientId: matchedClientId || undefined
            };
        };

        node.fetchPresenceObservationSnapshotForDescriptor = async (descriptor, activeClients) => {
            const matchBy = normalizePresenceMatchBy(descriptor && descriptor.matchBy);
            if (matchBy === "name") {
                return node.fetchPresenceObservationSnapshotByName(
                    descriptor && descriptor.clientId,
                    descriptor && descriptor.clientName,
                    descriptor && descriptor.timeout,
                    activeClients
                );
            }
            return node.fetchPresenceObservationSnapshot(
                descriptor && descriptor.clientId,
                descriptor && descriptor.timeout
            );
        };

        node.requestPresenceObservationNow = async (descriptor) => {
            if (!descriptor || typeof descriptor !== "object") {
                throw new Error("Invalid presence descriptor.");
            }
            const snapshot = await node.fetchPresenceObservationSnapshotForDescriptor(descriptor);
            return {
                source: normalizeString(descriptor.source) || "manual-input",
                ...snapshot,
                clientId: descriptor.clientId
            };
        };

        node.notifyPresenceObserverClient = (client, event) => {
            if (!client || typeof client.handleNetworkPresenceObservationUpdate !== "function") {
                return;
            }
            try {
                client.handleNetworkPresenceObservationUpdate(event);
            } catch (error) {
            }
        };

        node.getPresenceObservationClients = () => {
            return node.nodeClients
                .map((client) => {
                    if (!client || typeof client.getNetworkPresenceObservationDescriptor !== "function") {
                        return null;
                    }
                    let descriptor;
                    try {
                        descriptor = client.getNetworkPresenceObservationDescriptor();
                    } catch (error) {
                        return null;
                    }
                    if (!descriptor || typeof descriptor !== "object") {
                        return null;
                    }

                    const clientId = normalizeString(descriptor.clientId);
                    const matchBy = normalizePresenceMatchBy(descriptor.matchBy);
                    const clientName = normalizeString(descriptor.clientName);
                    const pollIntervalSeconds = Number(descriptor.pollIntervalSeconds);
                    const timeout = Number(descriptor.timeout);
                    if (!clientId
                        || (matchBy === "name" && !clientName)
                        || !Number.isFinite(pollIntervalSeconds)
                        || pollIntervalSeconds <= 0) {
                        return null;
                    }

                    return {
                        client,
                        descriptor: {
                            clientId,
                            matchBy,
                            clientName,
                            pollIntervalMs: Math.max(1000, Math.trunc(pollIntervalSeconds * 1000)),
                            timeout: Number.isFinite(timeout) && timeout > 0 ? Math.trunc(timeout) : 8000
                        }
                    };
                })
                .filter(Boolean);
        };

        node.refreshPresenceObservationScheduler = () => {
            const activeClientIds = new Set(
                node.getPresenceObservationClients()
                    .map((entry) => normalizeString(entry.client && entry.client.id))
                    .filter(Boolean)
            );

            Array.from(node.presenceObserverNodeState.keys()).forEach((clientId) => {
                if (!activeClientIds.has(clientId)) {
                    node.presenceObserverNodeState.delete(clientId);
                }
            });

            if (activeClientIds.size === 0 || node.isClosing) {
                node.stopPresenceObservationScheduler();
                return;
            }

            if (!node.presenceObserverTimer) {
                node.presenceObserverTimer = setInterval(() => {
                    node.pollPresenceObservers().catch(() => {
                    });
                }, 1000);
            }
            node.updateObserverDebugStatus();
        };

        node.getPresenceObservationClientState = (clientId) => {
            const normalizedClientId = normalizeString(clientId);
            if (!normalizedClientId) {
                return null;
            }
            if (!node.presenceObserverNodeState.has(normalizedClientId)) {
                node.presenceObserverNodeState.set(normalizedClientId, {
                    nextRunAt: Date.now()
                });
            }
            return node.presenceObserverNodeState.get(normalizedClientId);
        };

        node.stopPresenceObservationScheduler = () => {
            if (node.presenceObserverTimer) {
                clearInterval(node.presenceObserverTimer);
                node.presenceObserverTimer = null;
            }
            node.updateObserverDebugStatus();
        };

        node.pollPresenceObservers = async () => {
            if (node.presenceObserverPollInProgress) {
                return;
            }
            node.presenceObserverPollInProgress = true;

            try {
                const observedClients = node.getPresenceObservationClients();
                if (observedClients.length === 0) {
                    node.stopPresenceObservationScheduler();
                    return;
                }

                const now = Date.now();
                const dueGroups = new Map();
                observedClients.forEach((entry) => {
                    const clientNodeId = normalizeString(entry.client && entry.client.id);
                    if (!clientNodeId) {
                        return;
                    }
                    const state = node.getPresenceObservationClientState(clientNodeId);
                    if (!state || Number(state.nextRunAt) > now) {
                        return;
                    }

                    state.nextRunAt = now + entry.descriptor.pollIntervalMs;
                    const scoped = resolveScopedIdentifiers("client", entry.descriptor.clientId);
                    const key = entry.descriptor.matchBy === "name"
                        ? `name::${scoped.siteId}::${normalizeClientMatchName(entry.descriptor.clientName)}`
                        : `id::${entry.descriptor.clientId}`;
                    const group = dueGroups.get(key) || {
                        clientId: entry.descriptor.clientId,
                        matchBy: entry.descriptor.matchBy,
                        clientName: entry.descriptor.clientName,
                        timeout: entry.descriptor.timeout,
                        entries: []
                    };
                    group.timeout = Math.max(group.timeout, entry.descriptor.timeout);
                    group.entries.push(entry);
                    dueGroups.set(key, group);
                });

                const activeClientsBySite = new Map();
                for (const group of dueGroups.values()) {
                    let snapshot;
                    try {
                        let activeClients;
                        if (group.matchBy === "name") {
                            const scoped = resolveScopedIdentifiers("client", group.clientId);
                            if (!activeClientsBySite.has(scoped.siteId)) {
                                activeClientsBySite.set(
                                    scoped.siteId,
                                    node.fetchActivePresenceClients(scoped.siteId, group.timeout)
                                );
                            }
                            activeClients = await activeClientsBySite.get(scoped.siteId);
                        }
                        snapshot = await node.fetchPresenceObservationSnapshotForDescriptor(group, activeClients);
                    } catch (error) {
                        snapshot = {
                            found: false,
                            connected: false,
                            statusCode: 0,
                            client: null,
                            error: error && error.message ? error.message : String(error)
                        };
                    }

                    group.entries.forEach((entry) => {
                        node.notifyPresenceObserverClient(entry.client, {
                            source: "poll",
                            clientId: group.clientId,
                            matchBy: group.matchBy,
                            clientName: group.clientName,
                            ...snapshot
                        });
                    });
                }
            } finally {
                node.presenceObserverPollInProgress = false;
                node.updateObserverDebugStatus();
            }
        };

        node.notifyUnofficialPollObserverClient = (client, event) => {
            if (!client || typeof client.handleUnofficialNetworkPollUpdate !== "function") {
                return;
            }
            try {
                client.handleUnofficialNetworkPollUpdate(event);
            } catch (error) {
            }
        };

        node.getUnofficialPollObservationClients = () => {
            return node.nodeClients
                .map((client) => {
                    if (!client || typeof client.getUnofficialNetworkPollDescriptor !== "function") {
                        return null;
                    }
                    let descriptor;
                    try {
                        descriptor = client.getUnofficialNetworkPollDescriptor();
                    } catch (error) {
                        return null;
                    }
                    if (!descriptor || typeof descriptor !== "object") {
                        return null;
                    }

                    const deviceType = normalizeString(descriptor.deviceType);
                    const deviceId = normalizeString(descriptor.deviceId);
                    const intervalMs = Number(descriptor.intervalMs);
                    if (!deviceType || !deviceId || !Number.isFinite(intervalMs) || intervalMs <= 0) {
                        return null;
                    }

                    return {
                        client,
                        descriptor: {
                            deviceType,
                            deviceId,
                            intervalMs: Math.max(1000, Math.trunc(intervalMs))
                        }
                    };
                })
                .filter(Boolean);
        };

        node.refreshUnofficialPollObservationScheduler = () => {
            const activeClientIds = new Set(
                node.getUnofficialPollObservationClients()
                    .map((entry) => normalizeString(entry.client && entry.client.id))
                    .filter(Boolean)
            );

            Array.from(node.unofficialPollObserverNodeState.keys()).forEach((clientId) => {
                if (!activeClientIds.has(clientId)) {
                    node.unofficialPollObserverNodeState.delete(clientId);
                }
            });

            if (activeClientIds.size === 0 || node.isClosing) {
                node.stopUnofficialPollObservationScheduler();
                return;
            }

            if (!node.unofficialPollObserverTimer) {
                node.unofficialPollObserverTimer = setInterval(() => {
                    node.pollUnofficialObservers().catch(() => {
                    });
                }, 1000);
            }
            node.updateObserverDebugStatus();
        };

        node.getUnofficialPollObserverClientState = (clientId) => {
            const normalizedClientId = normalizeString(clientId);
            if (!normalizedClientId) {
                return null;
            }
            if (!node.unofficialPollObserverNodeState.has(normalizedClientId)) {
                node.unofficialPollObserverNodeState.set(normalizedClientId, {
                    nextRunAt: Date.now()
                });
            }
            return node.unofficialPollObserverNodeState.get(normalizedClientId);
        };

        node.stopUnofficialPollObservationScheduler = () => {
            if (node.unofficialPollObserverTimer) {
                clearInterval(node.unofficialPollObserverTimer);
                node.unofficialPollObserverTimer = null;
            }
            node.updateObserverDebugStatus();
        };

        node.pollUnofficialObservers = async () => {
            if (node.unofficialPollObserverPollInProgress) {
                return;
            }
            node.unofficialPollObserverPollInProgress = true;

            try {
                const observedClients = node.getUnofficialPollObservationClients();
                if (observedClients.length === 0) {
                    node.stopUnofficialPollObservationScheduler();
                    return;
                }

                if (typeof node.isUnofficialNetworkWebSocketConnected === "function" && node.isUnofficialNetworkWebSocketConnected()) {
                    return;
                }

                const now = Date.now();
                const dueByDevice = new Map();
                observedClients.forEach((entry) => {
                    const clientNodeId = normalizeString(entry.client && entry.client.id);
                    if (!clientNodeId) {
                        return;
                    }
                    const state = node.getUnofficialPollObserverClientState(clientNodeId);
                    if (!state || Number(state.nextRunAt) > now) {
                        return;
                    }

                    state.nextRunAt = now + entry.descriptor.intervalMs;
                    const key = `${entry.descriptor.deviceType}::${entry.descriptor.deviceId}`;
                    const list = dueByDevice.get(key) || [];
                    list.push(entry);
                    dueByDevice.set(key, list);
                });

                for (const entries of dueByDevice.values()) {
                    if (!Array.isArray(entries) || entries.length === 0) {
                        continue;
                    }
                    const base = entries[0].descriptor;
                    let latest;
                    try {
                        latest = await node.fetchDeviceByTypeAndId(base.deviceType, base.deviceId);
                    } catch (error) {
                        continue;
                    }

                    entries.forEach((entry) => {
                        node.notifyUnofficialPollObserverClient(entry.client, {
                            source: "poll-fallback",
                            deviceType: base.deviceType,
                            deviceId: base.deviceId,
                            latest
                        });
                    });
                }
            } finally {
                node.unofficialPollObserverPollInProgress = false;
                node.updateObserverDebugStatus();
            }
        };

        node.getObserverDebugMetrics = () => {
            const powerObservers = node.getPowerObservationClients();
            const presenceObservers = node.getPresenceObservationClients();
            const unofficialObservers = node.getUnofficialPollObservationClients();

            const powerDeviceCount = new Set(powerObservers.map((entry) => entry.descriptor.deviceId)).size;
            const presenceTargetCount = new Set(presenceObservers.map((entry) => entry.descriptor.clientId)).size;
            const unofficialDeviceCount = new Set(
                unofficialObservers.map((entry) => `${entry.descriptor.deviceType}::${entry.descriptor.deviceId}`)
            ).size;

            return {
                timestamp: new Date().toISOString(),
                registeredClients: node.nodeClients.length,
                observers: {
                    power: {
                        count: powerObservers.length,
                        targets: powerDeviceCount
                    },
                    presence: {
                        count: presenceObservers.length,
                        targets: presenceTargetCount
                    },
                    unofficialPoll: {
                        count: unofficialObservers.length,
                        targets: unofficialDeviceCount
                    }
                },
                schedulers: {
                    power: {
                        active: Boolean(node.powerObserverTimer),
                        inFlight: node.powerObserverPollInProgress === true
                    },
                    presence: {
                        active: Boolean(node.presenceObserverTimer),
                        inFlight: node.presenceObserverPollInProgress === true
                    },
                    unofficialPoll: {
                        active: Boolean(node.unofficialPollObserverTimer),
                        inFlight: node.unofficialPollObserverPollInProgress === true
                    }
                }
            };
        };

        node.updateObserverDebugStatus = () => {
            if (node.isClosing) {
                return;
            }

            const metrics = node.getObserverDebugMetrics();
            const activeObserverCount = metrics.observers.power.count
                + metrics.observers.presence.count
                + metrics.observers.unofficialPoll.count;
            const hasActiveScheduler = metrics.schedulers.power.active
                || metrics.schedulers.presence.active
                || metrics.schedulers.unofficialPoll.active;

            let fill = "grey";
            let shape = "ring";
            let text = "ready";
            if (activeObserverCount > 0 || hasActiveScheduler) {
                fill = "blue";
                shape = "ring";
                text = `obs p:${metrics.observers.power.count}/${metrics.observers.power.targets} pr:${metrics.observers.presence.count}/${metrics.observers.presence.targets} u:${metrics.observers.unofficialPoll.count}/${metrics.observers.unofficialPoll.targets}`;
            }

            const nextKey = `${fill}|${shape}|${text}`;
            if (node.lastObserverDebugStatusKey === nextKey) {
                return;
            }
            node.lastObserverDebugStatusKey = nextKey;
            setNodeStatus({ fill, shape, text });
        };

        node.resolveClientAttachment = async (clientId) => {
            const normalizedClientId = normalizeString(clientId);
            if (!normalizedClientId) {
                throw new Error("Missing client id.");
            }

            const client = await node.fetchDeviceByTypeAndId("client", normalizedClientId);
            if (!client || typeof client !== "object" || Array.isArray(client)) {
                return {
                    found: false,
                    reason: "Client details are unavailable."
                };
            }

            const item = client;
            const attachment = resolveClientUplinkAttachment(item, normalizedClientId);
            if (!attachment) {
                return {
                    found: false,
                    reason: "Unable to infer switch/port from client details.",
                    client: summarizeDevice("client", item)
                };
            }

            return {
                found: true,
                clientId: normalizedClientId,
                client: summarizeDevice("client", item),
                deviceId: `${attachment.siteId}::${attachment.resourceId}`,
                portIdx: attachment.portIdx,
                siteId: attachment.siteId,
                resourceId: attachment.resourceId
            };
        };

        node.fetchClientsWithAttachment = async () => {
            // Build the picker list from the two authoritative legacy sources:
            //  - stat/device -> each UniFi device's own uplink (parent switch + port)
            //  - stat/sta    -> each wired client's sw_mac + sw_port
            // The parent switch identity/name comes from the official device list,
            // so both clients and UniFi devices (APs, LTE failover, downstream
            // switches) are listed by name with the correct parent port.
            let officialDevices = [];
            try {
                officialDevices = await node.fetchDevices("device");
            } catch (error) {
                officialDevices = [];
            }

            const deviceNameByKey = new Map();
            const deviceScopedIdByKey = new Map();
            const siteIds = new Set();
            officialDevices.forEach((entry) => {
                const item = entry && typeof entry === "object" && !Array.isArray(entry)
                    ? entry
                    : null;
                if (!item) {
                    return;
                }
                const siteId = normalizeString(item.siteId || item.site_id);
                const resourceId = normalizeString(item.id || item.deviceId);
                const scopedId = encodeScopedDeviceId(siteId, resourceId);
                if (!scopedId) {
                    return;
                }
                if (siteId) {
                    siteIds.add(siteId);
                }
                const summary = summarizeDevice("device", item);
                const deviceName = normalizeString(summary.name || resourceId || scopedId);
                [
                    item.id,
                    item.deviceId,
                    item.macAddress,
                    item.mac_address,
                    item.mac,
                    resourceId
                ].forEach((value) => {
                    const rawKey = normalizeString(value).toLowerCase();
                    const compactKey = normalizeIdentifierKey(value);
                    if (rawKey) {
                        deviceNameByKey.set(rawKey, deviceName);
                        deviceScopedIdByKey.set(rawKey, scopedId);
                    }
                    if (compactKey) {
                        deviceNameByKey.set(compactKey, deviceName);
                        deviceScopedIdByKey.set(compactKey, scopedId);
                    }
                });
            });

            function resolveParentDevice(parentMac, fallbackName) {
                const rawKey = normalizeString(parentMac).toLowerCase();
                const compactKey = normalizeIdentifierKey(parentMac);
                const scopedId = deviceScopedIdByKey.get(rawKey)
                    || deviceScopedIdByKey.get(compactKey)
                    || "";
                const name = firstNonEmptyString([
                    deviceNameByKey.get(rawKey),
                    deviceNameByKey.get(compactKey),
                    fallbackName,
                    parentMac
                ]);
                return { scopedId, name };
            }

            const attachedClients = [];
            const seenKeys = new Set();
            function addEndpoint(endpoint, fallbackParentName) {
                const normalizedPort = parsePortIndex(endpoint && endpoint.portIdx);
                const parentMac = normalizeString(endpoint && endpoint.parentMac);
                if (!Number.isInteger(normalizedPort) || !parentMac) {
                    return;
                }
                const parent = resolveParentDevice(parentMac, fallbackParentName);
                if (!parent.scopedId) {
                    // The port lives on a switch we do not know how to address.
                    return;
                }
                const endpointId = firstNonEmptyString([endpoint && endpoint.id, endpoint && endpoint.name]);
                const dedupeKey = normalizeIdentifierKey(endpointId);
                if (!endpointId || !dedupeKey || seenKeys.has(dedupeKey)) {
                    return;
                }
                seenKeys.add(dedupeKey);

                const online = endpoint && endpoint.online === true;
                attachedClients.push({
                    id: endpointId,
                    name: stripOfflineTag(firstNonEmptyString([endpoint && endpoint.name, endpointId])) || endpointId,
                    isOnline: online,
                    online,
                    offline: !online,
                    state: online ? "online" : "offline",
                    attachment: {
                        deviceId: parent.scopedId,
                        portIdx: normalizedPort,
                        deviceName: parent.name
                    }
                });
            }

            await Promise.all(Array.from(siteIds).map(async (siteId) => {
                let legacyDevices = [];
                let legacyStations = [];
                try {
                    legacyDevices = await fetchLegacyDevices(siteId);
                } catch (error) {
                    legacyDevices = [];
                }
                try {
                    legacyStations = await fetchLegacySiteCollection(siteId, "/stat/sta");
                } catch (error) {
                    legacyStations = [];
                }

                // UniFi devices addressed by their own uplink to the parent port.
                legacyDevices.forEach((device) => {
                    const uplink = device && device.uplink && typeof device.uplink === "object" && !Array.isArray(device.uplink)
                        ? device.uplink
                        : null;
                    if (!uplink) {
                        return;
                    }
                    addEndpoint({
                        id: firstNonEmptyString([device.mac, device._id, device.device_id, device.id]),
                        name: firstNonEmptyString([device.name, device.hostname, device.mac]),
                        online: device.state === 1 || device.state === "1",
                        parentMac: uplink.uplink_mac,
                        portIdx: uplink.uplink_remote_port
                    }, uplink.uplink_device_name);
                });

                // Wired clients addressed by their switch uplink (sw_mac/sw_port).
                legacyStations.forEach((station) => {
                    if (!station || station.is_wired === false) {
                        return;
                    }
                    addEndpoint({
                        id: firstNonEmptyString([station.mac, station._id, station.user_id]),
                        name: firstNonEmptyString([station.name, station.hostname, station.mac]),
                        online: true,
                        parentMac: station.sw_mac,
                        portIdx: station.sw_port
                    });
                });
            }));

            attachedClients.sort((a, b) => {
                return String(a.name || a.id).localeCompare(String(b.name || b.id));
            });

            return attachedClients;
        };

        node.fetchNetworks = async () => {
            // List the L3 networks/VLANs configured on the controller so the
            // editor can offer them as watch targets. Uses the legacy
            // networkconf collection because it includes empty networks too.
            const sites = await node.fetchSites();
            const results = await Promise.all(sites.map(async (site) => {
                const siteId = normalizeString(site && site.id);
                if (!siteId) {
                    return [];
                }
                const siteName = normalizeString(site.name || site.displayName || siteId);
                let networks = [];
                try {
                    networks = await fetchLegacySiteCollection(siteId, "/rest/networkconf");
                } catch (error) {
                    networks = [];
                }

                return networks
                    .filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry))
                    .map((entry) => {
                        const networkId = normalizeString(entry._id || entry.id);
                        const purpose = normalizeString(entry.purpose);
                        return {
                            id: encodeScopedDeviceId(siteId, networkId) || networkId,
                            networkId,
                            name: normalizeString(entry.name || networkId || "Network"),
                            purpose,
                            isGuest: purpose === "guest",
                            vlan: entry.vlan_enabled ? Number(entry.vlan) : undefined,
                            enabled: entry.enabled !== false,
                            siteId,
                            siteName
                        };
                    })
                    .filter((entry) => entry.networkId);
            }));

            const dedup = new Map();
            results.flat().forEach((entry) => {
                if (!dedup.has(entry.id)) {
                    dedup.set(entry.id, entry);
                }
            });

            return Array.from(dedup.values()).sort((a, b) => {
                return String(a.name).localeCompare(String(b.name));
            });
        };

        node.fetchActiveClientsOnNetwork = async (scopedNetworkId, knownNetworkName) => {
            // Return the currently connected clients that belong to the given
            // network. Matching is done on the network id, with the network
            // name as a fallback when the controller omits the id.
            const scoped = decodeScopedDeviceId(scopedNetworkId);
            const siteId = normalizeString(scoped.siteId);
            const wantedNetworkId = normalizeString(scoped.resourceId);
            if (!siteId || !wantedNetworkId) {
                throw new Error("Network selection is invalid. Re-select the network from the editor.");
            }

            // Resolve the watched network name (used by the name-based fallback
            // on controllers that omit the network id on stations). The caller
            // can pass it to skip this per-poll lookup.
            let wantedNetworkName = normalizeString(knownNetworkName);
            if (!wantedNetworkName) {
                try {
                    const networks = await fetchLegacySiteCollection(siteId, "/rest/networkconf");
                    const matched = networks.find((entry) => normalizeString(entry && (entry._id || entry.id)) === wantedNetworkId);
                    wantedNetworkName = normalizeString(matched && matched.name);
                } catch (error) {
                    wantedNetworkName = "";
                }
            }

            const stations = await fetchLegacySiteCollection(siteId, "/stat/sta");
            const normalizedWantedName = wantedNetworkName.toLowerCase();

            return stations
                .filter((station) => station && typeof station === "object" && !Array.isArray(station))
                .filter((station) => {
                    const stationNetworkId = normalizeString(station.network_id || station.networkId);
                    if (stationNetworkId) {
                        return stationNetworkId === wantedNetworkId;
                    }
                    const stationNetworkName = normalizeString(station.network).toLowerCase();
                    return normalizedWantedName !== "" && stationNetworkName === normalizedWantedName;
                })
                .map((station) => {
                    const mac = normalizeString(station.mac || station.macAddress);
                    const name = stripOfflineTag(firstNonEmptyString([
                        station.name,
                        station.hostname,
                        station.display_name,
                        mac
                    ]));
                    return {
                        mac,
                        clientId: normalizeString(station.user_id || station._id || mac),
                        name: name || mac || "Client",
                        network: normalizeString(station.network) || wantedNetworkName,
                        networkId: normalizeString(station.network_id || station.networkId) || wantedNetworkId,
                        networkName: wantedNetworkName || normalizeString(station.network),
                        essid: normalizeString(station.essid),
                        isGuest: station.is_guest === true,
                        isWired: station.is_wired === true,
                        ipAddress: firstNonEmptyString([station.ip, station.last_ip, station.fixed_ip]),
                        siteId
                    };
                })
                .filter((client) => client.mac);
        };

        installNetworkMonitorReads(node);
        installSimpleMonitorScheduler(node, (descriptor) => node.readSimpleMonitor(descriptor));

        node.addClient = (client) => {
            if (!client) {
                return;
            }

            // Store each consumer only once so config-node fan-out stays clean.
            node.nodeClients = node.nodeClients.filter((entry) => entry && entry.id !== client.id);
            node.nodeClients.push(client);
            node.refreshSimpleMonitorScheduler();
            try {
                node.ensureUnofficialNetworkWebSocket();
            } catch (error) {
                node.warn(`Unable to initialize Network websocket: ${error && error.message ? error.message : error}`);
            }
            node.refreshPowerObservationScheduler();
            node.refreshPresenceObservationScheduler();
            node.refreshUnofficialPollObservationScheduler();
        };

        node.removeClient = (client) => {
            node.nodeClients = node.nodeClients.filter((entry) => entry && client && entry.id !== client.id);
            node.refreshSimpleMonitorScheduler();
            const clientId = normalizeString(client && client.id);
            if (clientId) {
                node.powerObserverNodeState.delete(clientId);
                node.presenceObserverNodeState.delete(clientId);
                node.unofficialPollObserverNodeState.delete(clientId);
            }
            if (!node.hasUnofficialNetworkStreamSubscribers()) {
                node.closeUnofficialNetworkWebSocket();
            } else {
                // Close the stream of a site that no longer has subscribers.
                node.ensureUnofficialNetworkWebSocket();
            }
            node.refreshPowerObservationScheduler();
            node.refreshPresenceObservationScheduler();
            node.refreshUnofficialPollObservationScheduler();
        };

        node.updateObserverDebugStatus();

        // Warm the port-override cache in the background so a first-ever disable
        // already has the port's enabled configuration recorded. Best-effort.
        setTimeout(() => {
            if (node.isClosing) {
                return;
            }
            node.seedPortOverrideCache().catch(() => {});
        }, 0);

        // Read-only publication of network devices and clients to Cerebrum Ultimate (optional).
        node.cerebrumIntegration = null;
        try {
            node.cerebrumIntegration = createUnifiNetworkCerebrum({ configNode: node });
        } catch (error) {
            node.cerebrumIntegration = null;
        }

        node.on("close", function(done) {
            try {
                if (node.cerebrumIntegration) node.cerebrumIntegration.dispose();
            } catch (error) {
            }
            node.cerebrumIntegration = null;
            try {
                node.isClosing = true;
                node.stopSimpleMonitorScheduler();
                node.clearMonitorLocalSession();
                if (node.portOverrideCacheSaveTimer) {
                    // Write the pending change now: a redeploy right after a
                    // PoE change must not lose the port's original settings.
                    clearTimeout(node.portOverrideCacheSaveTimer);
                    node.portOverrideCacheSaveTimer = null;
                    savePortOverrideCacheNow();
                }
                node.nodeClients = [];
                node.powerObserverNodeState.clear();
                node.stopPowerObservationScheduler();
                node.presenceObserverNodeState.clear();
                node.stopPresenceObservationScheduler();
                node.unofficialPollObserverNodeState.clear();
                node.stopUnofficialPollObservationScheduler();
                node.closeUnofficialNetworkWebSocket();
            } catch (error) {
            } finally {
                if (typeof done === "function") {
                    done();
                }
            }
        });
    }

    RED.nodes.registerType("unifi-network-config", UnifiNetworkConfigNode, {
        credentials: {
            apiKey: { type: "password" },
            localUsername: { type: "text" },
            localPassword: { type: "password" }
        }
    });

    RED.httpAdmin.get("/unifiNetwork/device-types", RED.auth.needsPermission("unifi-network-config.read"), async (req, res) => {
        try {
            // The editor only needs a lightweight label/type list here.
            res.json(getDeviceTypes().map((definition) => ({
                type: definition.type,
                label: definition.label
            })));
        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    });

    RED.httpAdmin.get("/unifiNetwork/device-capabilities", RED.auth.needsPermission("unifi-network-config.read"), async (req, res) => {
        try {
            const serverId = String(req.query.serverId || "").trim();
            const deviceType = String(req.query.deviceType || "").trim();
            const deviceId = String(req.query.deviceId || "").trim();
            if (!deviceType) {
                res.status(400).json({ error: "Missing deviceType" });
                return;
            }

            if (!serverId || !deviceId) {
                // Without a selected device, return the generic capability set
                // for the chosen resource family.
                res.json(getCapabilitiesForType(deviceType));
                return;
            }

            const server = RED.nodes.getNode(serverId);
            if (!server || typeof server.fetchCapabilities !== "function") {
                res.status(404).json({ error: "Configuration node not found" });
                return;
            }

            res.json(await server.fetchCapabilities(deviceType, deviceId));
        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    });

    RED.httpAdmin.get("/unifiNetwork/device-capability-options", RED.auth.needsPermission("unifi-network-config.read"), async (req, res) => {
        try {
            const serverId = req.query.serverId;
            const deviceType = String(req.query.deviceType || "").trim();
            const deviceId = String(req.query.deviceId || "").trim();
            const capabilityId = String(req.query.capability || "").trim();
            let capabilityConfig = {};

            if (!serverId) {
                res.status(400).json({ error: "Missing serverId" });
                return;
            }
            if (!deviceType) {
                res.status(400).json({ error: "Missing deviceType" });
                return;
            }
            if (!capabilityId) {
                res.status(400).json({ error: "Missing capability" });
                return;
            }

            if (req.query.capabilityConfig) {
                try {
                    const parsed = JSON.parse(String(req.query.capabilityConfig));
                    capabilityConfig = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
                } catch (error) {
                    capabilityConfig = {};
                }
            }

            const server = RED.nodes.getNode(serverId);
            if (!server || typeof server.fetchCapabilityOptions !== "function") {
                res.status(404).json({ error: "Configuration node not found" });
                return;
            }

            const options = await server.fetchCapabilityOptions(deviceType, deviceId, capabilityId, capabilityConfig);
            res.json(options);
        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    });

    RED.httpAdmin.get("/unifiNetwork/devices", RED.auth.needsPermission("unifi-network-config.read"), async (req, res) => {
        try {
            const serverId = req.query.serverId;
            const deviceType = String(req.query.deviceType || "").trim();
            if (!serverId) {
                res.status(400).json({ error: "Missing serverId" });
                return;
            }
            if (!deviceType) {
                res.status(400).json({ error: "Missing deviceType" });
                return;
            }

            const server = RED.nodes.getNode(serverId);
            if (!server || typeof server.fetchDevices !== "function") {
                res.status(404).json({ error: "Configuration node not found" });
                return;
            }

            const devices = await server.fetchDevices(deviceType);
            res.json(devices.map((device) => summarizeDevice(deviceType, device)));
        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    });

    RED.httpAdmin.get("/unifiNetwork/device-ports", RED.auth.needsPermission("unifi-network-config.read"), async (req, res) => {
        try {
            const serverId = String(req.query.serverId || "").trim();
            const deviceId = String(req.query.deviceId || "").trim();
            if (!serverId) {
                res.status(400).json({ error: "Missing serverId" });
                return;
            }
            if (!deviceId) {
                res.status(400).json({ error: "Missing deviceId" });
                return;
            }

            const server = RED.nodes.getNode(serverId);
            if (!server || typeof server.fetchDevicePorts !== "function") {
                res.status(404).json({ error: "Configuration node not found" });
                return;
            }

            res.json(await server.fetchDevicePorts(deviceId));
        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    });

    RED.httpAdmin.get("/unifiNetwork/switch-ports", RED.auth.needsPermission("unifi-network-config.read"), async (req, res) => {
        try {
            const serverId = String(req.query.serverId || "").trim();
            if (!serverId) {
                res.status(400).json({ error: "Missing serverId" });
                return;
            }

            const server = RED.nodes.getNode(serverId);
            if (!server || typeof server.fetchSwitchPortCatalog !== "function") {
                res.status(404).json({ error: "Configuration node not found" });
                return;
            }

            res.json(await server.fetchSwitchPortCatalog());
        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    });

    RED.httpAdmin.get("/unifiNetwork/client-attachment", RED.auth.needsPermission("unifi-network-config.read"), async (req, res) => {
        try {
            const serverId = String(req.query.serverId || "").trim();
            const clientId = String(req.query.clientId || "").trim();
            if (!serverId) {
                res.status(400).json({ error: "Missing serverId" });
                return;
            }
            if (!clientId) {
                res.status(400).json({ error: "Missing clientId" });
                return;
            }

            const server = RED.nodes.getNode(serverId);
            if (!server || typeof server.resolveClientAttachment !== "function") {
                res.status(404).json({ error: "Configuration node not found" });
                return;
            }

            res.json(await server.resolveClientAttachment(clientId));
        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    });

    RED.httpAdmin.get("/unifiNetwork/clients-with-attachment", RED.auth.needsPermission("unifi-network-config.read"), async (req, res) => {
        try {
            const serverId = String(req.query.serverId || "").trim();
            if (!serverId) {
                res.status(400).json({ error: "Missing serverId" });
                return;
            }

            const server = RED.nodes.getNode(serverId);
            if (!server || typeof server.fetchClientsWithAttachment !== "function") {
                res.status(404).json({ error: "Configuration node not found" });
                return;
            }

            res.json(await server.fetchClientsWithAttachment());
        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    });

    RED.httpAdmin.get("/unifiNetwork/networks", RED.auth.needsPermission("unifi-network-config.read"), async (req, res) => {
        try {
            const serverId = String(req.query.serverId || "").trim();
            if (!serverId) {
                res.status(400).json({ error: "Missing serverId" });
                return;
            }

            const server = RED.nodes.getNode(serverId);
            if (!server || typeof server.fetchNetworks !== "function") {
                res.status(404).json({ error: "Configuration node not found" });
                return;
            }

            res.json(await server.fetchNetworks());
        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    });

    RED.httpAdmin.get("/unifiNetwork/observer-metrics", RED.auth.needsPermission("unifi-network-config.read"), async (req, res) => {
        try {
            const serverId = String(req.query.serverId || "").trim();
            if (!serverId) {
                res.status(400).json({ error: "Missing serverId" });
                return;
            }

            const server = RED.nodes.getNode(serverId);
            if (!server || typeof server.getObserverDebugMetrics !== "function") {
                res.status(404).json({ error: "Configuration node not found" });
                return;
            }

            res.json(server.getObserverDebugMetrics());
        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    });

};
