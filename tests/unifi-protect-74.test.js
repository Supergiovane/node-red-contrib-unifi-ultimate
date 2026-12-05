"use strict";

const { EventEmitter } = require("events");
const registerProtectNode = require("../nodes/unifi-protect-device");
const { readAlarmState, expandModelUpdate, buildRequestError } = require("../nodes/utils/unifi-protect-alarm");
const {
    buildCapabilityRequest,
    composeCapabilityExecution,
    getCapabilityOptions,
    getCapabilitiesForType,
    getObservableOptions,
    resolveObservableState
} = require("../nodes/utils/unifi-protect-device-registry");

function createNode(config = {}, server = {}) {
    let Constructor;
    const configNode = {
        addClient: jest.fn(),
        removeClient: jest.fn(),
        fetchDeviceByTypeAndId: jest.fn(async () => ({ id: "nvr-1", modelKey: "nvr", name: "NVR" })),
        executeProtectRequest: jest.fn(async () => ({ statusCode: 200, payload: {} })),
        credentials: {},
        getApiKey: () => "key",
        ...server
    };
    registerProtectNode({ nodes: {
        createNode(node) {
            const emitter = new EventEmitter();
            node.on = emitter.on.bind(emitter);
            node.emit = emitter.emit.bind(emitter);
            for (const method of ["send", "status", "error", "warn"]) node[method] = jest.fn();
        },
        getNode: () => configNode,
        registerType(_type, ctor) { Constructor = ctor; }
    } });
    const node = new Constructor({ server: "server", deviceType: "nvr", deviceId: "nvr-1", ...config });
    return { node, server: configNode };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("Protect 7.4 bulk updates", () => {
    test("splits an update for several IDs into one update per ID", () => {
        const updates = expandModelUpdate({ type: "update", item: { id: ["a", "b"], modelKey: "sensor", isOpened: true } });
        expect(updates).toEqual([
            { type: "update", item: { id: "a", modelKey: "sensor", isOpened: true } },
            { type: "update", item: { id: "b", modelKey: "sensor", isOpened: true } }
        ]);
    });
    test("leaves single updates unchanged", () => {
        const update = { type: "update", item: { id: "a" } };
        expect(expandModelUpdate(update)).toEqual([update]);
    });
});

describe("Protect 7.4 speaker and sensor additions", () => {
    test("stops a speaker siren", () => {
        expect(buildCapabilityRequest("speaker", "stopSpeakerSiren", "spk-1")).toMatchObject({
            method: "POST",
            path: "/v1/speakers/spk-1/stop-siren"
        });
    });
    test("reads isMountedIncorrectly and hides it on Protect versions without the field", () => {
        expect(resolveObservableState("sensor", { isMountedIncorrectly: true }, "mountedIncorrectly")).toBe(true);
        expect(resolveObservableState("sensor", { isMountedIncorrectly: false }, "mountedIncorrectly")).toBe(false);
        const values = (device) => getObservableOptions("sensor", device, "").map((option) => option.value);
        expect(values({ id: "s", isMountedIncorrectly: false })).toContain("mountedIncorrectly");
        expect(values({ id: "s" })).not.toContain("mountedIncorrectly");
    });
});

describe("Protect 7.4 external Alarm Manager", () => {
    test("does not report local armMode as the alarm state when the external manager is active", () => {
        const nvr = { featureFlags: { useExternalAlarmManager: true }, armMode: { status: "disabled" } };
        expect(readAlarmState("nvr", nvr)).toBeUndefined();
        expect(readAlarmState("nvr", { featureFlags: { useExternalAlarmManager: false }, armMode: { status: "armed" } })).toBe("armed");
    });
    test("Read Alarm State explains the external manager instead of emitting disarmed", async () => {
        const { node } = createNode({ capability: "getAlarmState" }, {
            executeProtectRequest: jest.fn(async () => ({ statusCode: 200, payload: { featureFlags: { useExternalAlarmManager: true }, armMode: { status: "disabled" } } }))
        });
        const send = jest.fn();
        const error = await new Promise((resolve) => node.emit("input", {}, send, resolve));
        expect(error.message).toContain("external Alarm Manager");
        expect(send).not.toHaveBeenCalled();
    });
    test.each([
        ["armExternalProfile", "POST", "/v1/external/arm-profiles/p-1/actions/arm"],
        ["disarmExternalProfile", "POST", "/v1/external/arm-profiles/p-1/actions/disarm"],
        ["deleteExternalArmProfile", "DELETE", "/v1/external/arm-profiles/p-1"]
    ])("%s targets the selected profile", (capabilityId, method, path) => {
        const execution = composeCapabilityExecution("nvr", capabilityId, { externalArmProfileId: "p-1" });
        expect(buildCapabilityRequest("nvr", capabilityId, "nvr-1", execution.params)).toMatchObject({ method, path });
        expect(execution.payload).toBeUndefined();
    });
    test("rejects missing or unsafe profile IDs", () => {
        expect(() => composeCapabilityExecution("nvr", "armExternalProfile", {})).toThrow("Select an external arm profile");
        expect(() => composeCapabilityExecution("nvr", "armExternalProfile", { externalArmProfileId: "../x" })).toThrow("letters, digits and hyphens");
    });
    test("creates and updates profiles from msg.payload", () => {
        expect(() => composeCapabilityExecution("nvr", "createExternalArmProfile", {}, null, {})).toThrow("title is required");
        const created = composeCapabilityExecution("nvr", "createExternalArmProfile", {}, null, { title: "Night", activation_delay: 30 });
        expect(created.payload).toEqual({ title: "Night", activation_delay: 30 });
        const updated = composeCapabilityExecution("nvr", "updateExternalArmProfile", { externalArmProfileId: "p-1" }, null, { schedule: null });
        expect(buildCapabilityRequest("nvr", "updateExternalArmProfile", "nvr-1", updated.params)).toMatchObject({ method: "PATCH", path: "/v1/external/arm-profiles/p-1" });
        expect(updated.payload).toEqual({ schedule: null });
    });
    test("lists external profiles with their state in the editor", async () => {
        const result = await getCapabilityOptions("nvr", "armExternalProfile", {
            fetchExternalArmProfiles: async () => [{ id: "p-1", title: "Away", state: "armed" }]
        });
        expect(result.fields[0].options).toEqual([{ value: "p-1", label: "Away (armed)" }]);
    });
    test("explains why the profile list is empty", async () => {
        const result = await getCapabilityOptions("nvr", "armExternalProfile", {
            fetchExternalArmProfiles: async () => { throw new Error(buildRequestError({ statusCode: 400 }, "GET", "/v1/external/arm-profiles").message); }
        });
        expect(result.fields[0].options).toEqual([]);
        expect(result.fields[0].helpText).toContain("UniFi OS update");
    });
    test("Receive External Alarm Status is an event stream on the NVR", () => {
        const capability = getCapabilitiesForType("nvr").find((entry) => entry.id === "observeExternalArmProfiles");
        expect(capability).toMatchObject({ mode: "observe", opensEventStream: true });
    });
    test("observes external profile state from the updates stream only", async () => {
        const { node, server } = createNode({
            capability: "observeExternalArmProfiles",
            capabilityConfig: '{"externalArmProfileId":"p-1"}',
            emitStartupAndUndefined: true
        }, {
            fetchExternalArmProfiles: jest.fn(async () => [
                { id: "p-1", title: "Away", state: "disarmed" },
                { id: "p-2", title: "Night", state: "armed" }
            ])
        });
        expect(node.protectStreams).toEqual(["updates"]);
        await flush();
        expect(server.addClient).toHaveBeenCalledWith(node);
        expect(node.send).toHaveBeenCalledTimes(1);
        expect(node.send.mock.calls[0][0]).toMatchObject({ payload: "disarmed", armProfileId: "p-1", armProfileTitle: "Away" });

        node.handleProtectModelUpdate({ type: "update", item: { id: "p-2", modelKey: "externalArmProfile", state: "breached" } });
        node.handleProtectModelUpdate({ type: "update", item: { id: "p-1", modelKey: "externalArmProfile", title: "Away mode" } });
        node.handleProtectDeviceUpdate({ type: "update", item: { id: "nvr-1", modelKey: "nvr", armMode: { status: "armed" } } });
        expect(node.send).toHaveBeenCalledTimes(1);

        node.handleProtectModelUpdate({ type: "update", item: { id: "p-1", modelKey: "externalArmProfile", state: "arming" } });
        expect(node.send).toHaveBeenCalledTimes(2);
        expect(node.send.mock.calls[1][0]).toMatchObject({ payload: "arming", armProfileTitle: "Away mode", details: { externalArmProfile: { id: "p-1", state: "arming" } } });
    });
});

describe("Protect 7.4 updates stream in the configuration node", () => {
    function createConfigNode() {
        let ConfigNode;
        const RED = {
            auth: { needsPermission: () => (req, res, next) => next() },
            httpAdmin: { get: jest.fn() },
            nodes: {
                createNode(node) {
                    const emitter = new EventEmitter();
                    node.id = "protect-74";
                    node.credentials = { apiKey: "key" };
                    node.on = emitter.on.bind(emitter);
                    node.emit = emitter.emit.bind(emitter);
                    node.warn = jest.fn();
                },
                registerType(type, constructor) { if (type === "unifi-protect-config") ConfigNode = constructor; },
                addCredentials: jest.fn()
            }
        };
        require("../nodes/unifi-protect-config")(RED);
        const node = new ConfigNode({ name: "NVR", host: "192.168.1.10", port: "443", rejectUnauthorized: false });
        node.attachSocket = jest.fn((kind) => { node[{ devices: "wsDevices", events: "wsEvents", updates: "wsUpdates" }[kind]] = { close: jest.fn() }; });
        return node;
    }

    test("opens the updates stream only for clients that ask for it", () => {
        const node = createConfigNode();
        node.addClient({ id: "legacy", handleProtectDeviceUpdate() {}, handleProtectEventUpdate() {}, handleProtectModelUpdate() {} });
        expect(node.attachSocket.mock.calls.map((call) => call[0])).toEqual(["devices", "events"]);
        node.addClient({ id: "external", protectStreams: ["updates"], handleProtectModelUpdate() {} });
        expect(node.attachSocket).toHaveBeenLastCalledWith("updates", "/v1/subscribe/updates?modelKeys=externalArmProfile", node.broadcastModelUpdate);
    });
    test("fans out bulk device updates one device at a time", () => {
        const node = createConfigNode();
        const received = [];
        node.nodeClients = [{ id: "c", handleProtectDeviceUpdate: (update) => received.push(update.item.id) }];
        node.broadcastDeviceUpdate({ type: "update", item: { id: ["a", "b"], modelKey: "light" } });
        expect(received).toEqual(["a", "b"]);
    });
});
