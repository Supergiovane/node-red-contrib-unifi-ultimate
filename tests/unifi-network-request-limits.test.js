"use strict";

// 1.1.35: three Clients Control nodes fed by the same message each read every
// client's details at once (108 requests per switch read). UniFi OS answered
// 502 to most requests, the reads of the PoE change included, and the node
// stopped at "DISABLE_POE 5/6". A connection now sends at most 6 requests at
// once, retries a read that gets 502/503/504, and reads only the details of
// the online clients of the switch it is looking at.

const EventEmitter = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");

jest.mock("ws", () => ({ WebSocket: jest.fn() }));
jest.mock("../nodes/utils/unifi-network-utils", () => ({
    ...jest.requireActual("../nodes/utils/unifi-network-utils"),
    doRequest: jest.fn()
}));

const { doRequest, createRequestGate } = require("../nodes/utils/unifi-network-utils");
const registerNetworkConfigNode = require("../nodes/unifi-network-config");

function createConfigNode(userDir) {
    let NetworkConfigNode;
    const RED = {
        settings: { userDir },
        nodes: {
            createNode(node) {
                const emitter = new EventEmitter();
                node.id = "request-limits-test";
                // No key while the node starts, so it reads nothing on its own.
                node.credentials = { apiKey: "" };
                node.on = emitter.on.bind(emitter);
                node.emit = emitter.emit.bind(emitter);
                node.status = jest.fn();
                node.warn = jest.fn();
                node.log = jest.fn();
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
    const node = new NetworkConfigNode({ host: "127.0.0.1", rejectUnauthorized: false });
    node.credentials.apiKey = "key";
    return node;
}

function close(node) {
    return new Promise((resolve) => node.emit("close", resolve));
}

const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
};

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("createRequestGate", () => {
    test("runs at most `limit` tasks at once, in order, and frees a slot on failure", async () => {
        const gate = createRequestGate(2);
        const started = [];
        const pending = [0, 1, 2, 3].map(() => deferred());
        const results = pending.map((entry, index) => gate(() => {
            started.push(index);
            return entry.promise;
        }));
        await tick();
        expect(started).toEqual([0, 1]);

        pending[0].reject(new Error("boom"));
        await expect(results[0]).rejects.toThrow("boom");
        await tick();
        expect(started).toEqual([0, 1, 2]);

        pending[1].resolve("one");
        pending[2].resolve("two");
        pending[3].resolve("three");
        await expect(Promise.all(results.slice(1))).resolves.toEqual(["one", "two", "three"]);
        expect(started).toEqual([0, 1, 2, 3]);
    });
});

describe("Network config: requests to the controller", () => {
    let userDir;
    let node;

    beforeEach(async () => {
        userDir = fs.mkdtempSync(path.join(os.tmpdir(), "unifi-request-limits-"));
        doRequest.mockReset();
        doRequest.mockResolvedValue({ statusCode: 404, payload: null });
        node = createConfigNode(userDir);
        // Let the node's own startup reads (the site list) go first.
        await new Promise((resolve) => setTimeout(resolve, 30));
        doRequest.mockReset();
    });

    afterEach(async () => {
        await close(node);
        fs.rmSync(userDir, { recursive: true, force: true });
    });

    test("never sends more than 6 requests at once, official and legacy API together", async () => {
        let active = 0;
        let peak = 0;
        doRequest.mockImplementation(async () => {
            active += 1;
            peak = Math.max(peak, active);
            await new Promise((resolve) => setTimeout(resolve, 5));
            active -= 1;
            return { statusCode: 200, payload: { data: [] } };
        });
        const requests = [];
        for (let index = 0; index < 20; index += 1) {
            requests.push(node.legacyApiRequest({ path: `/api/s/default/stat/device?n=${index}` }));
            requests.push(node.apiRequest({ path: `/v1/sites/site1/clients/${index}` }));
        }
        const responses = await Promise.all(requests);
        expect(responses.every((response) => response.statusCode === 200)).toBe(true);
        expect(doRequest).toHaveBeenCalledTimes(40);
        expect(peak).toBe(6);
    });

    test("a read answered 502 is tried again", async () => {
        doRequest
            .mockResolvedValueOnce({ statusCode: 502, payload: "Bad Gateway" })
            .mockResolvedValueOnce({ statusCode: 200, payload: { data: [{ name: "default" }] } });
        const response = await node.legacyApiRequest({ path: "/api/self/sites" });
        expect(response.statusCode).toBe(200);
        expect(doRequest).toHaveBeenCalledTimes(2);
    });

    test("a write answered 502 is not sent again", async () => {
        doRequest.mockResolvedValue({ statusCode: 502, payload: "Bad Gateway" });
        const response = await node.legacyApiRequest({
            path: "/api/s/default/rest/device/sw1",
            method: "PUT",
            payload: { port_overrides: [] }
        });
        expect(response.statusCode).toBe(502);
        expect(doRequest).toHaveBeenCalledTimes(1);
    });

    test("other errors are not retried", async () => {
        doRequest.mockResolvedValue({ statusCode: 404, payload: null });
        const response = await node.legacyApiRequest({ path: "/api/s/default/rest/device/sw1" });
        expect(response.statusCode).toBe(404);
        expect(doRequest).toHaveBeenCalledTimes(1);
    });

    test("a switch read asks only for the details of that switch's online clients", async () => {
        doRequest.mockResolvedValue({ statusCode: 404, payload: null });
        const detailRequests = [];
        node.fetchDeviceByTypeAndId = jest.fn(async (type, id) => {
            if (type === "client") {
                detailRequests.push(id);
                return { id: id.split("::")[1], uplinkDeviceId: "sw1" };
            }
            return { id: "sw1", macAddress: "aa:aa:aa:aa:aa:01", interfaces: { ports: [{ idx: 1 }, { idx: 2 }] } };
        });
        node.fetchDevices = jest.fn(async () => [
            { id: "c1", siteId: "site1", uplinkDeviceId: "sw1" },
            { id: "c2", siteId: "site1", uplinkDeviceId: "sw2" },
            { id: "c3", siteId: "site1", uplinkDeviceId: "ap1" },
            { id: "c4", siteId: "site1" },
            // A known client that is offline: on no port, so no lookup.
            { id: "c5", siteId: "site1", __unifiUltimateOnline: false }
        ]);

        const ports = await node.fetchDevicePorts("site1::sw1");

        expect(ports.map((port) => port.idx)).toEqual([1, 2]);
        expect(detailRequests.sort()).toEqual(["site1::c1", "site1::c4"]);
    });
});
