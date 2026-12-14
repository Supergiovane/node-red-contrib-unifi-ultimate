"use strict";

// 1.1.36: the changes on one switch run one at a time, at least
// deviceWriteGapMs apart. A change that fails or never ends does not stop
// the ones queued after it.

const EventEmitter = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");

jest.mock("ws", () => ({ WebSocket: jest.fn() }));

const registerNetworkConfigNode = require("../nodes/unifi-network-config");

function createConfigNode(userDir) {
    let NetworkConfigNode;
    const RED = {
        settings: { userDir },
        nodes: {
            createNode(node) {
                const emitter = new EventEmitter();
                node.id = "device-queue-test";
                node.credentials = { apiKey: "" };
                node.on = emitter.on.bind(emitter);
                node.emit = emitter.emit.bind(emitter);
                node.status = jest.fn();
                node.warn = jest.fn();
            },
            getNode: jest.fn(),
            registerType(name, constructor) {
                if (name === "unifi-network-config") {
                    NetworkConfigNode = constructor;
                }
            }
        },
        httpAdmin: { get: jest.fn(), post: jest.fn() },
        auth: { needsPermission: jest.fn(() => jest.fn()) }
    };
    registerNetworkConfigNode(RED);
    return new NetworkConfigNode({ host: "127.0.0.1", rejectUnauthorized: false });
}

function close(node) {
    return new Promise((resolve) => node.emit("close", resolve));
}

describe("Network config: queue of the changes on one switch", () => {
    let userDir;
    let node;

    beforeEach(() => {
        userDir = fs.mkdtempSync(path.join(os.tmpdir(), "unifi-device-queue-"));
        node = createConfigNode(userDir);
    });

    afterEach(async () => {
        await close(node);
        fs.rmSync(userDir, { recursive: true, force: true });
    });

    test("the gap between two writes is 20 seconds, counted per switch", () => {
        expect(node.deviceWriteGapMs).toBe(20000);
        expect(node.deviceWriteWaitMs("site1::sw1")).toBe(0);
        node.noteDeviceWrite("site1::sw1");
        expect(node.deviceWriteWaitMs("site1::sw1")).toBeGreaterThan(19000);
        expect(node.deviceWriteWaitMs("site1::sw2")).toBe(0);
    });

    test("a change that fails does not stop the next one", async () => {
        const failing = node.runDeviceExclusive("site1::sw1", async () => {
            throw new Error("502");
        });
        const next = node.runDeviceExclusive("site1::sw1", async () => "done");

        await expect(failing).rejects.toThrow("502");
        await expect(next).resolves.toBe("done");
    });

    test("a change that never ends holds the queue for deviceTaskMaxMs at most", async () => {
        node.deviceTaskMaxMs = 50;
        node.runDeviceExclusive("site1::sw1", () => new Promise(() => {}));
        const started = Date.now();
        const next = node.runDeviceExclusive("site1::sw1", async () => Date.now() - started);

        await expect(next).resolves.toBeGreaterThanOrEqual(45);
        expect(node.warn).toHaveBeenCalledWith(expect.stringContaining("did not end"));
    });
});
