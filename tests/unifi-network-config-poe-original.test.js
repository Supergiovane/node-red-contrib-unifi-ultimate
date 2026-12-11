"use strict";

// 1.1.34: the port settings from before a PoE Off are kept on disk, and a
// change made just before a redeploy is written when the connection closes.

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
                node.id = "poe-original-test";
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

describe("Network config: PoE original settings", () => {
    let userDir;

    beforeEach(() => {
        userDir = fs.mkdtempSync(path.join(os.tmpdir(), "unifi-poe-original-"));
    });

    afterEach(() => {
        fs.rmSync(userDir, { recursive: true, force: true });
    });

    test("a record survives a restart, even when it was saved right before closing", async () => {
        const record = { hadOverride: false, hadPoeMode: false, mode: "passthrough", written: { port_idx: 4, poe_mode: "off" } };
        const first = createConfigNode(userDir);
        first.rememberPoeOriginal("AA:BB:CC:DD:EE:01", 4, record);
        await close(first);

        const second = createConfigNode(userDir);
        expect(second.getPoeOriginal("aa:bb:cc:dd:ee:01", 4)).toEqual(record);
        expect(second.getEnabledPortOverride("aa:bb:cc:dd:ee:01", 4)).toBeNull();

        second.forgetPoeOriginal("aa:bb:cc:dd:ee:01", 4);
        await close(second);

        const third = createConfigNode(userDir);
        expect(third.getPoeOriginal("aa:bb:cc:dd:ee:01", 4)).toBeNull();
        await close(third);
    });
});
