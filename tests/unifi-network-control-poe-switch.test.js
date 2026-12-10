"use strict";

// The editor's "All on" / "All off" buttons and multi-target messages
// (1.1.31): one port_overrides write per switch, ports already in the wanted
// state left alone, and PoE turned back on in the mode the port had before
// (passthrough on a UDB) instead of forcing "auto".

const EventEmitter = require("events");
const registerControlPoe = require("../nodes/unifi-network-control-poe");

function createController(devices) {
    const puts = [];
    const server = {
        addClient: jest.fn(),
        removeClient: jest.fn(),
        getLastPoeMode: jest.fn(() => ""),
        executeNetworkRequest: jest.fn(async () => ({ statusCode: 404, payload: null })),
        executeLegacyNetworkRequest: jest.fn(async ({ path, method, payload }) => {
            if (path === "/api/self/sites") {
                return { statusCode: 200, payload: { data: [{ _id: "site1", name: "default" }] } };
            }
            if (path === "/api/s/default/stat/device") {
                return { statusCode: 200, payload: { data: JSON.parse(JSON.stringify(devices)) } };
            }
            const match = path.match(/^\/api\/s\/default\/rest\/device\/(.+)$/);
            if (match && method === "PUT") {
                puts.push({ deviceId: match[1], overrides: payload.port_overrides });
                const device = devices.find((entry) => entry._id === match[1]);
                device.port_overrides = payload.port_overrides;
                return { statusCode: 200, payload: { data: [] } };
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
});
