"use strict";

const http = require("http");
const https = require("https");
const { maybeParseBody } = require("./http-response-utils");
const { normalizePort, applyPortToHost } = require("./common-utils");

function normalizeHost(value) {
    // Accept either a bare host or a full URL from the editor and reduce it to
    // the host:port form expected by the integration proxy base URL.
    let host = String(value || "").trim();
    if (!host) {
        return "";
    }

    host = host.replace(/^https?:\/\//i, "");
    host = host.replace(/\/.*$/, "");
    return host.trim().replace(/\/+$/, "");
}

function buildBaseUrlFromHost(value, port) {
    const host = applyPortToHost(normalizeHost(value), port);
    if (!host) {
        return "";
    }

    return `https://${host}/proxy/network/integration`;
}

function buildQueryString(query) {
    if (!query || typeof query !== "object" || Array.isArray(query)) {
        return "";
    }

    const params = new URLSearchParams();

    Object.entries(query).forEach(([key, value]) => {
        if (value === undefined || value === null || value === "") {
            return;
        }

        if (Array.isArray(value)) {
            value.forEach((entry) => params.append(key, String(entry)));
            return;
        }

        params.append(key, String(value));
    });

    const rendered = params.toString();
    return rendered ? `?${rendered}` : "";
}

function doRequest(url, options, body) {
    return new Promise((resolve, reject) => {
        // Stay on the built-in http/https clients to keep node dependencies
        // minimal and compatible with Node-RED environments.
        const transport = url.protocol === "http:" ? http : https;
        const requestOptions = {
            protocol: url.protocol,
            hostname: url.hostname,
            port: url.port || undefined,
            path: `${url.pathname}${url.search}`,
            method: options.method,
            headers: options.headers,
            timeout: options.timeout,
            rejectUnauthorized: options.rejectUnauthorized
        };

        const req = transport.request(requestOptions, (res) => {
            const chunks = [];

            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () => {
                const buffer = Buffer.concat(chunks);
                resolve({
                    statusCode: res.statusCode || 0,
                    headers: res.headers,
                    payload: maybeParseBody(res.headers["content-type"], buffer)
                });
            });
        });

        req.on("timeout", () => {
            req.destroy(new Error("Request timed out"));
        });

        req.on("error", reject);

        if (body !== undefined && body !== null) {
            req.write(body);
        }

        req.end();
    });
}

// Runs at most `limit` tasks at once; the others wait their turn, in order.
// A task is a function returning a promise.
function createRequestGate(limit) {
    const max = Math.max(1, Math.trunc(Number(limit)) || 1);
    let active = 0;
    const waiting = [];
    const startNext = () => {
        if (active >= max || waiting.length === 0) {
            return;
        }
        active += 1;
        const { task, resolve, reject } = waiting.shift();
        Promise.resolve()
            .then(task)
            .then(resolve, reject)
            .finally(() => {
                active -= 1;
                startNext();
            });
    };
    return (task) => new Promise((resolve, reject) => {
        waiting.push({ task, resolve, reject });
        startNext();
    });
}

function buildRequestHeaders(apiKey, msgHeaders) {
    return Object.assign(
        {
            Accept: "application/json"
        },
        msgHeaders && typeof msgHeaders === "object" ? msgHeaders : {},
        {
            "X-API-Key": apiKey
        }
    );
}

function buildRequestBody(headers, method, payload) {
    // Automatically serialize object payloads and keep Content-* headers in sync
    // so registry/runtime code can focus on request semantics only.
    if (method === "GET" || method === "HEAD" || payload === undefined) {
        return undefined;
    }

    let requestBody;
    if (Buffer.isBuffer(payload)) {
        requestBody = payload;
    } else if (typeof payload === "string") {
        requestBody = payload;
        if (!headers["Content-Type"] && !headers["content-type"]) {
            headers["Content-Type"] = "text/plain; charset=utf-8";
        }
    } else {
        requestBody = JSON.stringify(payload);
        if (!headers["Content-Type"] && !headers["content-type"]) {
            headers["Content-Type"] = "application/json";
        }
    }

    if (!headers["Content-Length"] && !headers["content-length"]) {
        headers["Content-Length"] = Buffer.byteLength(requestBody);
    }

    return requestBody;
}

function extractNetworkData(payload) {
    // Official UniFi Network responses often wrap the real data under "data".
    if (payload && typeof payload === "object" && !Array.isArray(payload) && Object.prototype.hasOwnProperty.call(payload, "data")) {
        return payload.data;
    }

    return payload;
}

function normalizeNetworkCollection(payload) {
    // Collections are normalized to a flat array so discovery endpoints can
    // tolerate both singular and nested response shapes.
    const data = extractNetworkData(payload);

    if (!Array.isArray(data)) {
        return data && typeof data === "object" ? [data] : [];
    }

    return data.flat(Infinity).filter((entry) => entry && typeof entry === "object");
}

module.exports = {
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
};
