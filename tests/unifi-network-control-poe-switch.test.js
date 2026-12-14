"use strict";

// The editor's "All on" / "All off" buttons and multi-target messages
// (1.1.31): one port_overrides write per switch, ports already in the wanted
// state left alone, and PoE turned back on in the mode the port had before
// (passthrough on a UDB) instead of forcing "auto".

const EventEmitter = require("events");
const registerControlPoe = require("../nodes/unifi-network-control-poe");

// `network11`: behaves like UniFi Network 11.1.61 (checked live): the PUT
// stores an override with forward "all" and the default LAN added when they
// are missing, and answers with the saved device.
function createController(devices, { network11 = false } = {}) {
    const puts = [];
    const originals = new Map();
    const server = {
        addClient: jest.fn(),
        removeClient: jest.fn(),
        getLastPoeMode: jest.fn(() => ""),
        rememberPoeOriginal: jest.fn((mac, idx, record) => originals.set(`${mac}|${idx}`, JSON.parse(JSON.stringify(record)))),
        getPoeOriginal: jest.fn((mac, idx) => (originals.has(`${mac}|${idx}`) ? JSON.parse(JSON.stringify(originals.get(`${mac}|${idx}`))) : null)),
        forgetPoeOriginal: jest.fn((mac, idx) => originals.delete(`${mac}|${idx}`)),
        executeNetworkRequest: jest.fn(async () => ({ statusCode: 404, payload: null })),
        executeLegacyNetworkRequest: jest.fn(async ({ path, method, payload }) => {
            if (path === "/api/self/sites") {
                return { statusCode: 200, payload: { data: [{ _id: "site1", name: "default" }] } };
            }
            if (path === "/api/s/default/stat/device") {
                return { statusCode: 200, payload: { data: JSON.parse(JSON.stringify(devices)) } };
            }
            if (path === "/api/s/default/rest/networkconf") {
                return { statusCode: 200, payload: { data: [{ _id: "lan1", attr_hidden_id: "LAN", purpose: "corporate" }] } };
            }
            const match = path.match(/^\/api\/s\/default\/rest\/device\/(.+)$/);
            if (match && method === "PUT") {
                puts.push({ deviceId: match[1], overrides: payload.port_overrides });
                const device = devices.find((entry) => entry._id === match[1]);
                device.port_overrides = network11
                    ? payload.port_overrides.map((entry) => ({ forward: "all", native_networkconf_id: "lan1", ...entry }))
                    : payload.port_overrides;
                return { statusCode: 200, payload: { data: network11 ? [JSON.parse(JSON.stringify(device))] : [] } };
            }
            return { statusCode: 404, payload: null };
        })
    };
    return { server, puts };
}

function createNode(server, config) {
    let ControlNode;
    const RED = {
        nodes: {
            createNode(node) {
                const emitter = new EventEmitter();
                node.id = "control-node";
                node.on = emitter.on.bind(emitter);
                node.emit = emitter.emit.bind(emitter);
                node.status = jest.fn();
                node.send = jest.fn();
                node.error = jest.fn();
                node.warn = jest.fn();
            },
            getNode: jest.fn(() => server),
            registerType(_name, constructor) {
                ControlNode = constructor;
            }
        },
        httpAdmin: { post: jest.fn(), get: jest.fn() },
        auth: { needsPermission: () => (_req, _res, next) => next && next() }
    };
    registerControlPoe(RED);
    return new ControlNode({ server: "network-config", controlType: "poe", action: "msgPayload", targets: "[]", ...config });
}

const modeOf = (overrides, idx) => (overrides.find((port) => port.port_idx === idx) || {}).poe_mode;

// A controller with one switch (sw1, PoE ports 1 and 2 on "auto") and a
// connection that queues the writes per switch, gapMs apart. The first
// `putFailures` writes are answered with 502.
function queueServer({ gapMs, putFailures = 0 }) {
    let saved = [];
    let failuresLeft = putFailures;
    const putTimes = [];
    const locks = new Map();
    const lastWrite = new Map();
    const server = {
        addClient: jest.fn(),
        removeClient: jest.fn(),
        getLastPoeMode: jest.fn(() => ""),
        deviceWriteGapMs: gapMs,
        runDeviceExclusive: (key, task) => {
            const run = (locks.get(key) || Promise.resolve()).catch(() => {}).then(task);
            locks.set(key, run.catch(() => {}));
            return run;
        },
        deviceWriteWaitMs: (key) => (lastWrite.has(key) ? Math.max(0, lastWrite.get(key) + gapMs - Date.now()) : 0),
        noteDeviceWrite: (key) => lastWrite.set(key, Date.now()),
        executeNetworkRequest: jest.fn(async () => ({ statusCode: 404, payload: null })),
        executeLegacyNetworkRequest: jest.fn(async ({ path, method, payload }) => {
            if (path === "/api/self/sites") {
                return { statusCode: 200, payload: { data: [{ _id: "site1", name: "default" }] } };
            }
            if (path === "/api/s/default/stat/device") {
                return { statusCode: 200, payload: { data: [{
                    _id: "sw1",
                    mac: "aa:aa:aa:aa:aa:01",
                    port_table: [{ port_idx: 1, poe_mode: "auto", port_poe: true, poe_caps: 7 }, { port_idx: 2, poe_mode: "auto", port_poe: true, poe_caps: 7 }],
                    port_overrides: JSON.parse(JSON.stringify(saved))
                }] } };
            }
            if (path === "/api/s/default/rest/device/sw1" && method === "PUT") {
                putTimes.push(Date.now());
                if (failuresLeft > 0) {
                    failuresLeft -= 1;
                    return { statusCode: 502, payload: null };
                }
                saved = payload.port_overrides;
                return { statusCode: 200, payload: { data: [] } };
            }
            return { statusCode: 404, payload: null };
        })
    };
    return { server, putTimes, saved: () => saved };
}

describe("Clients Control: switching many ports", () => {
    test("All on writes each switch once, skips ports already on, restores passthrough", async () => {
        const devices = [
            {
                _id: "sw1",
                mac: "aa:aa:aa:aa:aa:01",
                port_table: [
                    { port_idx: 1, poe_mode: "auto" },
                    { port_idx: 2, poe_mode: "off" },
                    { port_idx: 3, poe_mode: "off" }
                ],
                port_overrides: [{ port_idx: 2, poe_mode: "off" }, { port_idx: 3, poe_mode: "off" }]
            },
            {
                _id: "udb",
                mac: "aa:aa:aa:aa:aa:02",
                port_table: [{ port_idx: 1, poe_mode: "off" }],
                port_overrides: [{ port_idx: 1, poe_mode: "off" }]
            }
        ];
        const { server, puts } = createController(devices);
        server.getLastPoeMode.mockImplementation((mac, idx) => (mac === "aa:aa:aa:aa:aa:02" && idx === 1 ? "passthrough" : ""));
        const node = createNode(server);

        const result = await node.switchPortsFromEditor([
            { deviceId: "site1::sw1", portIdx: 1 },
            { deviceId: "site1::sw1", portIdx: 2 },
            { deviceId: "site1::sw1", portIdx: 3 },
            { deviceId: "site1::udb", portIdx: 1 }
        ], true, "poe");

        expect(result).toMatchObject({ total: 4, ok: 4, failed: 0 });
        expect(puts.map((put) => put.deviceId)).toEqual(["sw1", "udb"]);
        expect(modeOf(puts[0].overrides, 2)).toBe("auto");
        expect(modeOf(puts[0].overrides, 3)).toBe("auto");
        expect(modeOf(puts[0].overrides, 1)).toBeUndefined(); // already on: untouched
        expect(modeOf(puts[1].overrides, 1)).toBe("passthrough");
        expect(result.results.find((entry) => entry.deviceId === "site1::sw1" && entry.portIdx === 1).changed).toBe(false);
    });

    test("nothing is written when every port is already in the wanted state", async () => {
        const devices = [{
            _id: "sw1",
            mac: "aa:aa:aa:aa:aa:01",
            port_table: [{ port_idx: 1, poe_mode: "passthrough" }, { port_idx: 2, poe_mode: "auto" }],
            port_overrides: []
        }];
        const { server, puts } = createController(devices);
        const node = createNode(server);

        const result = await node.switchPortsFromEditor([
            { deviceId: "site1::sw1", portIdx: 1 },
            { deviceId: "site1::sw1", portIdx: 2 }
        ], true, "poe");

        expect(result).toMatchObject({ ok: 2, failed: 0 });
        expect(puts).toHaveLength(0);
    });

    test("All off turns the ports off in one write", async () => {
        const devices = [{
            _id: "sw1",
            mac: "aa:aa:aa:aa:aa:01",
            port_table: [{ port_idx: 1, poe_mode: "auto" }, { port_idx: 2, poe_mode: "pasv24" }, { port_idx: 3, poe_mode: "off" }],
            port_overrides: [{ port_idx: 3, poe_mode: "off" }]
        }];
        const { server, puts } = createController(devices);
        const node = createNode(server);

        await node.switchPortsFromEditor([1, 2, 3].map((portIdx) => ({ deviceId: "site1::sw1", portIdx })), false, "poe");

        expect(puts).toHaveLength(1);
        expect([1, 2, 3].map((idx) => modeOf(puts[0].overrides, idx))).toEqual(["off", "off", "off"]);
    });

    test("a message with many targets on one switch makes one write", async () => {
        const devices = [{
            _id: "sw1",
            mac: "aa:aa:aa:aa:aa:01",
            port_table: [{ port_idx: 1, poe_mode: "auto" }, { port_idx: 2, poe_mode: "auto" }],
            port_overrides: []
        }];
        const { server, puts } = createController(devices);
        server.fetchDevicePorts = undefined;
        const node = createNode(server, {
            targets: JSON.stringify([{ deviceId: "site1::sw1", portIdx: 1 }, { deviceId: "site1::sw1", portIdx: 2 }])
        });
        const done = jest.fn();

        node.emit("input", { payload: false }, node.send, done);
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(done).toHaveBeenCalledWith();
        expect(puts).toHaveLength(1);
        expect(node.send.mock.calls[0][0].payload).toMatchObject({ total: 2, ok: 2, failed: 0 });
    });

    // 1.1.35: the power read after the change used to fetch the client list
    // and the site's devices again for every target (about 5 s each).
    test("the targets of one message share one read of clients and devices", async () => {
        const devices = ["sw1", "sw2"].map((id, index) => ({
            _id: id,
            mac: `aa:aa:aa:aa:aa:0${index + 1}`,
            port_table: [{ port_idx: 1, poe_mode: "auto" }],
            port_overrides: []
        }));
        const { server } = createController(devices);
        server.fetchDevicePorts = jest.fn(async () => [{ idx: 1, name: "Port 1", poePowerW: 0 }]);
        const node = createNode(server, {
            targets: JSON.stringify([{ deviceId: "site1::sw1", portIdx: 1 }, { deviceId: "site1::sw2", portIdx: 1 }])
        });
        const done = jest.fn();

        node.emit("input", { payload: false }, node.send, done);
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(done).toHaveBeenCalledWith();
        expect(server.fetchDevicePorts.mock.calls.map((call) => call[0])).toEqual(["site1::sw1", "site1::sw2"]);
        const [first, second] = server.fetchDevicePorts.mock.calls.map((call) => call[1]);
        expect(first).toEqual(expect.any(Object));
        expect(second).toBe(first);
    });
    // 1.1.33: stat/device keeps listing the old overrides while the switch
    // provisions. Two commands in a row on the same switch read that stale
    // list and the second write undid the first. The overrides are now read
    // from rest/device (the saved configuration), one change per switch at a time.
    test("two commands in a row on one switch keep both changes, with a stale stat/device", async () => {
        const staleStat = [{
            _id: "sw1",
            mac: "aa:aa:aa:aa:aa:01",
            port_table: [{ port_idx: 1, poe_mode: "auto" }, { port_idx: 2, poe_mode: "auto" }],
            port_overrides: []
        }];
        let saved = [];
        const puts = [];
        const locks = new Map();
        const server = {
            addClient: jest.fn(),
            removeClient: jest.fn(),
            getLastPoeMode: jest.fn(() => ""),
            runDeviceExclusive: (key, task) => {
                const run = (locks.get(key) || Promise.resolve()).catch(() => {}).then(task);
                locks.set(key, run.catch(() => {}));
                return run;
            },
            executeNetworkRequest: jest.fn(async () => ({ statusCode: 404, payload: null })),
            executeLegacyNetworkRequest: jest.fn(async ({ path, method, payload }) => {
                await new Promise((resolve) => setTimeout(resolve, 2));
                if (path === "/api/self/sites") {
                    return { statusCode: 200, payload: { data: [{ _id: "site1", name: "default" }] } };
                }
                if (path === "/api/s/default/stat/device") {
                    return { statusCode: 200, payload: { data: JSON.parse(JSON.stringify(staleStat)) } };
                }
                if (path === "/api/s/default/rest/device/sw1" && method === "GET") {
                    return { statusCode: 200, payload: { data: [{ _id: "sw1", port_overrides: JSON.parse(JSON.stringify(saved)) }] } };
                }
                if (path === "/api/s/default/rest/device/sw1" && method === "PUT") {
                    puts.push(payload.port_overrides);
                    saved = payload.port_overrides;
                    return { statusCode: 200, payload: { data: [] } };
                }
                return { statusCode: 404, payload: null };
            })
        };
        const node = createNode(server);

        await Promise.all([
            node.switchPortsFromEditor([{ deviceId: "site1::sw1", portIdx: 1 }], false, "poe"),
            node.switchPortsFromEditor([{ deviceId: "site1::sw1", portIdx: 2 }], false, "poe")
        ]);

        expect(puts).toHaveLength(2);
        expect(modeOf(saved, 1)).toBe("off");
        expect(modeOf(saved, 2)).toBe("off");
    });

    // 1.1.36: two writes on one switch are at least deviceWriteGapMs apart
    // (20 s in the connection), so the switch has provisioned the first.
    test("a second write on the same switch waits for the gap after the first", async () => {
        const ctl = queueServer({ gapMs: 120 });
        const node = createNode(ctl.server);

        await Promise.all([
            node.switchPortsFromEditor([{ deviceId: "site1::sw1", portIdx: 1 }], false, "poe"),
            node.switchPortsFromEditor([{ deviceId: "site1::sw1", portIdx: 2 }], false, "poe")
        ]);

        expect(ctl.putTimes).toHaveLength(2);
        expect(ctl.putTimes[1] - ctl.putTimes[0]).toBeGreaterThanOrEqual(115);
        expect(modeOf(ctl.saved(), 1)).toBe("off");
        expect(modeOf(ctl.saved(), 2)).toBe("off");
    });

    // 1.1.36: a write the controller refuses (502 while the switch
    // provisions) is tried again after the pause, and the port changes.
    test("a failed write is tried again and the port changes", async () => {
        const ctl = queueServer({ gapMs: 30, putFailures: 1 });
        const node = createNode(ctl.server);

        const result = await node.switchPortsFromEditor([{ deviceId: "site1::sw1", portIdx: 1 }], false, "poe");

        expect(result.failed).toBe(0);
        expect(ctl.putTimes).toHaveLength(2);
        expect(modeOf(ctl.saved(), 1)).toBe("off");
    });

    // 1.1.36: a change that fails every attempt does not stop the queue:
    // the changes queued after it on the same switch are still made.
    test("the queue goes on after a change that fails every attempt", async () => {
        const ctl = queueServer({ gapMs: 10, putFailures: 3 });
        const node = createNode(ctl.server);

        const [first, second] = await Promise.all([
            node.switchPortsFromEditor([{ deviceId: "site1::sw1", portIdx: 1 }], false, "poe"),
            node.switchPortsFromEditor([{ deviceId: "site1::sw1", portIdx: 2 }], false, "poe")
        ]);

        expect(first.failed).toBe(1);
        expect(first.results[0].error).toMatch(/502/);
        expect(second.failed).toBe(0);
        expect(ctl.putTimes).toHaveLength(4);
        expect(modeOf(ctl.saved(), 1)).toBeUndefined();
        expect(modeOf(ctl.saved(), 2)).toBe("off");
    });
});

// 1.1.34: a poe_mode in the port's override wins over its port profile, so
// the node keeps it only while PoE is off. Turning PoE on puts the port's own
// settings back: the override the node created goes away, a poe_mode key it
// added is removed, a poe_mode the user had set comes back.
describe("Clients Control: PoE leaves the port's settings as they were", () => {
    const port = (overrides, idx) => overrides.find((entry) => entry.port_idx === idx);
    const target = (id, portIdx) => [{ deviceId: `site1::${id}`, portIdx }];

    test("a port without an override: Off adds only poe_mode, On removes the override", async () => {
        const uplink = { port_idx: 1, name: "Uplink", setting_preference: "manual", stp_port_mode: false };
        const devices = [{
            _id: "sw",
            mac: "bb:bb:bb:bb:bb:01",
            port_table: [{ port_idx: 1, poe_mode: "off" }, { port_idx: 4, poe_mode: "auto" }],
            port_overrides: [{ ...uplink }]
        }];
        const { server, puts } = createController(devices);
        const node = createNode(server);

        await node.switchPortsFromEditor(target("sw", 4), false, "poe");
        expect(port(puts[0].overrides, 4)).toEqual({ port_idx: 4, poe_mode: "off" });

        await node.switchPortsFromEditor(target("sw", 4), true, "poe");
        expect(puts).toHaveLength(2);
        expect(port(puts[1].overrides, 4)).toBeUndefined();
        expect(port(puts[1].overrides, 1)).toEqual(uplink);
        expect(server.forgetPoeOriginal).toHaveBeenCalledWith("bb:bb:bb:bb:bb:01", 4);
    });

    test("the user's override without poe_mode: On removes only the key", async () => {
        const camera = { port_idx: 5, name: "Cam", setting_preference: "auto", native_networkconf_id: "n1" };
        const devices = [{
            _id: "sw",
            mac: "bb:bb:bb:bb:bb:02",
            port_table: [{ port_idx: 5, poe_mode: "auto" }],
            port_overrides: [{ ...camera }]
        }];
        const { server, puts } = createController(devices);
        const node = createNode(server);

        await node.switchPortsFromEditor(target("sw", 5), false, "poe");
        expect(port(puts[0].overrides, 5)).toEqual({ ...camera, poe_mode: "off" });

        await node.switchPortsFromEditor(target("sw", 5), true, "poe");
        expect(port(puts[1].overrides, 5)).toEqual(camera);
    });

    test("the user's own PoE mode comes back, not the remembered or Auto one", async () => {
        const devices = [{
            _id: "sw",
            mac: "bb:bb:bb:bb:bb:03",
            port_table: [{ port_idx: 6, poe_mode: "pasv24" }],
            port_overrides: [{ port_idx: 6, name: "Old cam", poe_mode: "pasv24", setting_preference: "manual" }]
        }];
        const { server, puts } = createController(devices);
        server.getLastPoeMode.mockImplementation(() => "auto");
        const node = createNode(server);

        await node.switchPortsFromEditor(target("sw", 6), false, "poe");
        await node.switchPortsFromEditor(target("sw", 6), true, "poe");

        expect(port(puts[1].overrides, 6)).toEqual({ port_idx: 6, name: "Old cam", poe_mode: "pasv24", setting_preference: "manual" });
    });

    test("changed in UniFi while off: On removes only poe_mode and keeps the change", async () => {
        const devices = [{
            _id: "sw",
            mac: "bb:bb:bb:bb:bb:04",
            port_table: [{ port_idx: 2, poe_mode: "auto" }],
            port_overrides: []
        }];
        const { server, puts } = createController(devices);
        const node = createNode(server);

        await node.switchPortsFromEditor(target("sw", 2), false, "poe");
        devices[0].port_overrides = [{ port_idx: 2, poe_mode: "off", name: "Garage", setting_preference: "auto" }];
        await node.switchPortsFromEditor(target("sw", 2), true, "poe");

        expect(port(puts[1].overrides, 2)).toEqual({ port_idx: 2, name: "Garage", setting_preference: "auto" });
    });

    test("On again right after, while the switch still reports off, writes nothing", async () => {
        const devices = [{
            _id: "sw",
            mac: "bb:bb:bb:bb:bb:05",
            port_table: [{ port_idx: 3, poe_mode: "auto" }],
            port_overrides: []
        }];
        const { server, puts } = createController(devices);
        const node = createNode(server);

        await node.switchPortsFromEditor(target("sw", 3), false, "poe");
        devices[0].port_table[0].poe_mode = "off"; // the switch applied Off; it has not reported On yet
        await node.switchPortsFromEditor(target("sw", 3), true, "poe");
        expect(puts).toHaveLength(2);

        const again = await node.switchPortsFromEditor(target("sw", 3), true, "poe");
        expect(puts).toHaveLength(2);
        expect(again.results[0].changed).toBe(false);

        await node.switchPortsFromEditor(target("sw", 3), false, "poe");
        expect(puts).toHaveLength(3);
        expect(port(puts[2].overrides, 3)).toEqual({ port_idx: 3, poe_mode: "off" });
    });

    test("an override created by 1.1.33 or earlier is removed when PoE goes back on", async () => {
        const legacy = {
            port_idx: 7,
            portconf_id: "all",
            port_security_mac_address: [],
            stp_port_mode: true,
            autoneg: true,
            port_security_enabled: false,
            poe_mode: "off"
        };
        const userOff = { port_idx: 8, name: "Spare", poe_mode: "off", setting_preference: "auto" };
        const devices = [{
            _id: "sw",
            mac: "bb:bb:bb:bb:bb:06",
            port_table: [{ port_idx: 7, poe_mode: "off" }, { port_idx: 8, poe_mode: "off" }],
            port_overrides: [{ ...legacy }, { ...userOff }]
        }];
        const { server, puts } = createController(devices);
        const node = createNode(server);

        await node.switchPortsFromEditor([...target("sw", 7), ...target("sw", 8)], true, "poe");

        expect(puts).toHaveLength(1);
        expect(port(puts[0].overrides, 7)).toBeUndefined();
        // Turned off in UniFi: On has to write a mode, in the user's override.
        expect(port(puts[0].overrides, 8)).toEqual({ ...userOff, poe_mode: "auto" });
    });

    test("Off and On on an override created by 1.1.33 or earlier leave no override", async () => {
        const devices = [{
            _id: "sw",
            mac: "bb:bb:bb:bb:bb:07",
            port_table: [{ port_idx: 9, poe_mode: "auto" }],
            port_overrides: [{ port_idx: 9, port_security_mac_address: [], stp_port_mode: true, autoneg: true, port_security_enabled: false, poe_mode: "auto" }]
        }];
        const { server, puts } = createController(devices);
        const node = createNode(server);

        await node.switchPortsFromEditor(target("sw", 9), false, "poe");
        await node.switchPortsFromEditor(target("sw", 9), true, "poe");

        expect(port(puts[1].overrides, 9)).toBeUndefined();
    });

    test("a failed write keeps no record", async () => {
        const devices = [{
            _id: "sw",
            mac: "bb:bb:bb:bb:bb:08",
            port_table: [{ port_idx: 1, poe_mode: "auto" }],
            port_overrides: []
        }];
        const { server } = createController(devices);
        const legacyRequest = server.executeLegacyNetworkRequest.getMockImplementation();
        server.executeLegacyNetworkRequest.mockImplementation(async (request) => (request.method === "PUT"
            ? { statusCode: 500, payload: { message: "busy" } }
            : legacyRequest(request)));
        const node = createNode(server);

        const result = await node.switchPortsFromEditor(target("sw", 1), false, "poe");

        expect(result).toMatchObject({ ok: 0, failed: 1 });
        expect(server.rememberPoeOriginal).not.toHaveBeenCalled();
    });
});

// Checked live on UniFi Network 11.1.61: GET rest/device/<id> answers 404
// (the PUT works), the controller completes an override with forward "all"
// and the default LAN, and answers the PUT with the saved device.
describe("Clients Control: PoE on UniFi Network 11", () => {
    const port = (overrides, idx) => overrides.find((entry) => entry.port_idx === idx);
    const target = (id, portIdx) => [{ deviceId: `site1::${id}`, portIdx }];
    const legacyBundle = { port_security_mac_address: [], stp_port_mode: true, autoneg: true, port_security_enabled: false };

    test("a port without an override: the override the controller completed is removed on On", async () => {
        const devices = [{ _id: "sw", mac: "cc:cc:cc:cc:cc:01", port_table: [{ port_idx: 2, poe_mode: "auto" }], port_overrides: [] }];
        const { server, puts } = createController(devices, { network11: true });
        const node = createNode(server);

        await node.switchPortsFromEditor(target("sw", 2), false, "poe");
        expect(port(devices[0].port_overrides, 2)).toEqual({ port_idx: 2, poe_mode: "off", forward: "all", native_networkconf_id: "lan1" });

        await node.switchPortsFromEditor(target("sw", 2), true, "poe");
        expect(port(puts[1].overrides, 2)).toBeUndefined();
    });

    test("an override of 1.1.33 or earlier, completed by the controller, is removed on On", async () => {
        const devices = [{
            _id: "sw",
            mac: "cc:cc:cc:cc:cc:02",
            port_table: [{ port_idx: 3, poe_mode: "off" }],
            port_overrides: [{ port_idx: 3, ...legacyBundle, poe_mode: "off", forward: "all", native_networkconf_id: "lan1" }]
        }];
        const { server, puts } = createController(devices, { network11: true });
        const node = createNode(server);

        await node.switchPortsFromEditor(target("sw", 3), true, "poe");

        expect(port(puts[0].overrides, 3)).toBeUndefined();
    });

    test("an override with another native network is the user's: On keeps it", async () => {
        const cameras = { port_idx: 4, ...legacyBundle, poe_mode: "off", forward: "all", native_networkconf_id: "cameras-vlan" };
        const devices = [{ _id: "sw", mac: "cc:cc:cc:cc:cc:03", port_table: [{ port_idx: 4, poe_mode: "off" }], port_overrides: [{ ...cameras }] }];
        const { server, puts } = createController(devices, { network11: true });
        const node = createNode(server);

        await node.switchPortsFromEditor(target("sw", 4), true, "poe");

        expect(port(puts[0].overrides, 4)).toEqual({ ...cameras, poe_mode: "auto" });
    });
});

// PoE passthrough ports (the PoE out of an in-wall access point, of a UDB):
// UniFi offers only "off" and "passthrough" when poe_caps has bit 8, and no
// "off" at all with bit 16 (fixed passthrough). Same rules as UniFi's editor.
describe("Clients Control: PoE passthrough ports", () => {
    const port = (overrides, idx) => overrides.find((entry) => entry.port_idx === idx);
    const target = (id, portIdx) => [{ deviceId: `site1::${id}`, portIdx }];

    test("Off and On on an in-wall access point's PoE out give back passthrough", async () => {
        const out = {
            port_idx: 2, setting_preference: "auto", port_security_enabled: false, poe_mode: "passthrough",
            forward: "all", native_networkconf_id: "lan1", name: "PoE Out + Data", autoneg: true,
            port_security_mac_address: [], tagged_vlan_mgmt: "auto"
        };
        const devices = [{
            _id: "ap",
            mac: "dd:dd:dd:dd:dd:01",
            port_table: [{ port_idx: 2, poe_mode: "passthrough", poe_caps: 8, port_poe: true }],
            port_overrides: [{ ...out }]
        }];
        const { server, puts } = createController(devices, { network11: true });
        const node = createNode(server);

        await node.switchPortsFromEditor(target("ap", 2), false, "poe");
        expect(port(puts[0].overrides, 2).poe_mode).toBe("off");

        await node.switchPortsFromEditor(target("ap", 2), true, "poe");
        expect(port(puts[1].overrides, 2)).toEqual(out);
    });

    test("a passthrough port turned off in UniFi, never seen on, gets passthrough, not auto", async () => {
        const devices = [{
            _id: "ap",
            mac: "dd:dd:dd:dd:dd:02",
            port_table: [{ port_idx: 2, poe_mode: "off", poe_caps: 8, port_poe: true }],
            port_overrides: [{ port_idx: 2, name: "PoE Out", poe_mode: "off", setting_preference: "auto" }]
        }];
        const { server, puts } = createController(devices);
        const node = createNode(server);

        await node.switchPortsFromEditor(target("ap", 2), true, "poe");

        expect(port(puts[0].overrides, 2).poe_mode).toBe("passthrough");
    });

    test("Off on a fixed passthrough port fails for that port only", async () => {
        const devices = [{
            _id: "sw",
            mac: "dd:dd:dd:dd:dd:03",
            port_table: [
                { port_idx: 1, poe_mode: "passthrough", poe_caps: 16, port_poe: true },
                { port_idx: 2, poe_mode: "auto", poe_caps: 3, port_poe: true }
            ],
            port_overrides: []
        }];
        const { server, puts } = createController(devices);
        const node = createNode(server);

        const result = await node.switchPortsFromEditor([...target("sw", 1), ...target("sw", 2)], false, "poe");

        expect(result).toMatchObject({ ok: 1, failed: 1 });
        expect(result.results[0]).toMatchObject({ portIdx: 1, ok: false });
        expect(result.results[0].error).toMatch(/passthrough/);
        expect(puts).toHaveLength(1);
        expect(port(puts[0].overrides, 1)).toBeUndefined();
        expect(port(puts[0].overrides, 2)).toEqual({ port_idx: 2, poe_mode: "off" });
    });
});
