"use strict";

const {
    buildObservableHelpText,
    buildFieldHelpText,
    formatFieldLabel,
    formatObservableLabel,
    formatValueWithMetadata
} = require("./unifi-protect-field-metadata");
const { DETECTION_FIELD, KNOWN_PLATES_FIELD } = require("./unifi-protect-detections");
const { LICENSE_PLATE_EVENT_TYPES, extractLicensePlates } = require("./unifi-protect-lpr");
const { readAlarmState } = require("./unifi-protect-alarm");

// Central Protect registry used by:
// - the editor for device/capability discovery
// - the runtime for request validation/building
// - the event layer for observable matching
const DEVICE_TYPE_DEFINITIONS = {
    camera: {
        type: "camera",
        label: "Camera",
        modelKey: "camera",
        listPath: "/v1/cameras",
        detailPath: "/v1/cameras/:id"
    },
    sensor: {
        type: "sensor",
        label: "Sensor",
        modelKey: "sensor",
        listPath: "/v1/sensors",
        detailPath: "/v1/sensors/:id"
    },
    light: {
        type: "light",
        label: "Light",
        modelKey: "light",
        listPath: "/v1/lights",
        detailPath: "/v1/lights/:id"
    },
    chime: {
        type: "chime",
        label: "Chime",
        modelKey: "chime",
        listPath: "/v1/chimes",
        detailPath: "/v1/chimes/:id"
    },
    viewer: {
        type: "viewer",
        label: "Viewer",
        modelKey: "viewer",
        listPath: "/v1/viewers",
        detailPath: "/v1/viewers/:id"
    },
    liveview: {
        type: "liveview",
        label: "Live View",
        modelKey: "liveview",
        listPath: "/v1/liveviews",
        detailPath: "/v1/liveviews/:id"
    },
    nvr: {
        type: "nvr",
        label: "NVR",
        modelKey: "nvr",
        listPath: "/v1/nvrs",
        detailPath: "/v1/nvrs"
    },
    bridge: {
        type: "bridge",
        label: "Bridge",
        modelKey: "bridge",
        listPath: "/v1/bridges",
        detailPath: "/v1/bridges/:id",
        supportsRawUpdate: false
    },
    linkStation: {
        type: "linkStation",
        label: "Link Station",
        modelKey: "linkstation",
        listPath: "/v1/link-stations",
        detailPath: "/v1/link-stations/:id",
        supportsRawUpdate: false
    },
    alarmHub: {
        type: "alarmHub",
        label: "Alarm Hub",
        modelKey: "linkstation",
        listPath: "/v1/alarm-hubs",
        detailPath: "/v1/alarm-hubs/:id",
        supportsRawUpdate: false
    },
    fob: {
        type: "fob",
        label: "Key Fob",
        modelKey: "fob",
        listPath: "/v1/fobs",
        detailPath: "/v1/fobs/:id",
        supportsRawUpdate: false
    },
    relay: {
        type: "relay",
        label: "Relay",
        modelKey: "relay",
        listPath: "/v1/relays",
        detailPath: "/v1/relays/:id",
        supportsRawUpdate: false
    },
    siren: {
        type: "siren",
        label: "Siren",
        modelKey: "siren",
        listPath: "/v1/sirens",
        detailPath: "/v1/sirens/:id",
        supportsRawUpdate: false
    },
    speaker: {
        type: "speaker",
        label: "Speaker",
        modelKey: "speaker",
        listPath: "/v1/speakers",
        detailPath: "/v1/speakers/:id",
        supportsRawUpdate: false
    }
};

// Baseline actions available across most Protect resources.
const COMMON_CAPABILITIES = [
    {
        id: "observe",
        label: "Receive Events",
        description: "Fetch current state and keep listening to Protect streams.",
        method: "GET",
        pathKind: "detail",
        mode: "observe",
        opensEventStream: true
    },
    {
        id: "getDetails",
        label: "Read Device State",
        description: "Fetch the full object payload once.",
        method: "GET",
        pathKind: "detail",
        mode: "request"
    },
    {
        id: "patchSettings",
        label: "Send Raw Update",
        description: "PATCH the selected device using the configured node action.",
        method: "PATCH",
        pathKind: "detail",
        mode: "request"
    }
];

// Protect 7.4+: arm profiles of UniFi OS's external Alarm Manager, used when
// nvr.featureFlags.useExternalAlarmManager is true.
const EXTERNAL_ARM_PROFILE_ID_PATTERN = /^[0-9A-Za-z-]{1,64}$/;
const EXTERNAL_ARM_PROFILE_FIELD = {
    id: "externalArmProfileId",
    label: "External arm profile",
    type: "select",
    placeholder: "Select an external arm profile"
};

function readExternalArmProfileId(capabilityConfig, required = true) {
    const externalArmProfileId = String(normalizeObject(capabilityConfig).externalArmProfileId || "").trim();
    if (!externalArmProfileId) {
        if (!required) return "";
        throw new Error("Select an external arm profile before using this action.");
    }
    if (!EXTERNAL_ARM_PROFILE_ID_PATTERN.test(externalArmProfileId)) {
        throw new Error("The external arm profile ID may contain only letters, digits and hyphens.");
    }
    return externalArmProfileId;
}

function readExternalArmProfileBody(inputPayload, requireTitle) {
    if (!inputPayload || typeof inputPayload !== "object" || Array.isArray(inputPayload)) {
        throw new Error("msg.payload must be an object with the external arm profile fields (title, activation_delay, deactivation_delay, schedule).");
    }
    if (requireTitle && !String(inputPayload.title || "").trim()) {
        throw new Error("msg.payload.title is required to create an external arm profile.");
    }
    return inputPayload;
}

const EXTERNAL_ARM_PROFILE_CAPABILITIES = [
    {
        id: "getExternalArmProfiles",
        label: "Read External Arm Profiles",
        description: "Fetch the arm profiles of UniFi OS's external Alarm Manager, each with its state (Protect 7.4 or later).",
        method: "GET",
        path: "/v1/external/arm-profiles",
        mode: "request"
    },
    {
        id: "observeExternalArmProfiles",
        label: "Receive External Alarm Status",
        description: "Emit the state of external arm profiles (disarmed, arming, armed, breaching, breached) as it changes (Protect 7.4 or later).",
        method: "GET",
        path: "/v1/external/arm-profiles",
        mode: "observe",
        opensEventStream: true,
        editor: {
            fields: [{
                ...EXTERNAL_ARM_PROFILE_FIELD,
                allowEmpty: true,
                emptyLabel: "All external arm profiles"
            }]
        }
    },
    {
        id: "armExternalProfile",
        label: "Arm External Profile",
        description: "Arm one profile of UniFi OS's external Alarm Manager (Protect 7.4 or later).",
        method: "POST",
        path: "/v1/external/arm-profiles/:externalArmProfileId/actions/arm",
        mode: "request",
        parameterNames: ["externalArmProfileId"],
        ignoreInputPayload: true,
        editor: { fields: [EXTERNAL_ARM_PROFILE_FIELD] },
        requestComposer: ({ capabilityConfig }) => ({
            params: { externalArmProfileId: readExternalArmProfileId(capabilityConfig) }
        })
    },
    {
        id: "disarmExternalProfile",
        label: "Disarm External Profile",
        description: "Disarm one profile of UniFi OS's external Alarm Manager (Protect 7.4 or later).",
        method: "POST",
        path: "/v1/external/arm-profiles/:externalArmProfileId/actions/disarm",
        mode: "request",
        parameterNames: ["externalArmProfileId"],
        ignoreInputPayload: true,
        editor: { fields: [EXTERNAL_ARM_PROFILE_FIELD] },
        requestComposer: ({ capabilityConfig }) => ({
            params: { externalArmProfileId: readExternalArmProfileId(capabilityConfig) }
        })
    },
    {
        id: "createExternalArmProfile",
        label: "Create External Arm Profile",
        description: "Create an external arm profile from msg.payload (title, optional activation_delay, deactivation_delay and schedule).",
        method: "POST",
        path: "/v1/external/arm-profiles",
        mode: "request",
        usesInputPayload: true,
        requestComposer: ({ inputPayload }) => ({
            payload: readExternalArmProfileBody(inputPayload, true)
        })
    },
    {
        id: "updateExternalArmProfile",
        label: "Update External Arm Profile",
        description: "Change the selected external arm profile with the fields in msg.payload. Omitted fields stay unchanged; null clears a delay or the schedule.",
        method: "PATCH",
        path: "/v1/external/arm-profiles/:externalArmProfileId",
        mode: "request",
        parameterNames: ["externalArmProfileId"],
        usesInputPayload: true,
        editor: { fields: [EXTERNAL_ARM_PROFILE_FIELD] },
        requestComposer: ({ capabilityConfig, inputPayload }) => ({
            params: { externalArmProfileId: readExternalArmProfileId(capabilityConfig) },
            payload: readExternalArmProfileBody(inputPayload, false)
        })
    },
    {
        id: "deleteExternalArmProfile",
        label: "Delete External Arm Profile",
        description: "Delete the selected external arm profile.",
        method: "DELETE",
        path: "/v1/external/arm-profiles/:externalArmProfileId",
        mode: "request",
        parameterNames: ["externalArmProfileId"],
        ignoreInputPayload: true,
        editor: { fields: [EXTERNAL_ARM_PROFILE_FIELD] },
        requestComposer: ({ capabilityConfig }) => ({
            params: { externalArmProfileId: readExternalArmProfileId(capabilityConfig) }
        })
    }
];

const RTSPS_QUALITY_OPTIONS = ["high", "medium", "low", "package"].map((quality) => ({
    value: quality,
    label: quality
}));

const SENSOR_OBSERVABLE_DEFINITIONS = [
    {
        id: "contact",
        label: "Contact open/closed",
        eventTypes: ["sensorOpened", "sensorClosed"]
    },
    {
        id: "motion",
        label: "Motion",
        eventTypes: ["sensorMotion"]
    },
    {
        id: "alarm",
        label: "Alarm",
        eventTypes: ["sensorAlarm"]
    },
    {
        id: "waterLeak",
        label: "Water leak",
        eventTypes: ["sensorWaterLeak"]
    },
    {
        id: "batteryLow",
        label: "Battery low",
        eventTypes: ["sensorBatteryLow"]
    },
    {
        id: "tamper",
        label: "Tamper",
        eventTypes: ["sensorTamper"]
    },
    {
        id: "smokeTest",
        label: "Smoke test",
        eventTypes: ["sensorSmokeTest"]
    },
    {
        id: "extremeValues",
        label: "Extreme values",
        eventTypes: ["sensorExtremeValues"]
    },
    {
        id: "vape",
        label: "Vape detected",
        eventTypes: ["sensorVape"]
    },
    {
        id: "button",
        label: "Button pressed",
        eventTypes: ["sensorButtonPressed"],
        occurrence: true
    },
    {
        id: "smokeBatteryLow",
        label: "Smoke detector battery low",
        eventTypes: ["sensorSmokeBatteryLow"]
    },
    {
        id: "smokeNeedsCleaning",
        label: "Smoke detector needs cleaning",
        eventTypes: ["sensorSmokeNeedsCleaning"]
    },
    {
        id: "smokeFault",
        label: "Smoke detector fault",
        eventTypes: ["sensorSmokeFault"]
    },
    {
        id: "coFault",
        label: "CO detector fault",
        eventTypes: ["sensorCoFault"]
    },
    {
        id: "smokeEndOfLife",
        label: "Smoke detector end of life",
        eventTypes: ["sensorSmokeEndOfLife"]
    },
    {
        id: "temperature",
        label: "Temperature",
        eventTypes: []
    },
    {
        id: "humidity",
        label: "Humidity",
        eventTypes: []
    },
    {
        id: "lightLevel",
        label: "Light level",
        eventTypes: []
    },
    {
        id: "batteryLevel",
        label: "Battery level",
        eventTypes: []
    },
    {
        id: "mountedIncorrectly",
        label: "Mounted incorrectly",
        eventTypes: []
    }
];

// Newer Protect versions report sensor.featureFlags.<capability>.channelCount.
// Observables without an entry here are shown for every sensor.
const SENSOR_OBSERVABLE_FEATURE_FLAGS = {
    contact: "open",
    motion: "motion",
    alarm: "smoke",
    waterLeak: "waterLeak",
    tamper: "tamper",
    smokeTest: "smoke",
    smokeBatteryLow: "smoke",
    smokeNeedsCleaning: "smoke",
    smokeFault: "smoke",
    coFault: "smoke",
    smokeEndOfLife: "smoke",
    temperature: "temperature",
    humidity: "humidity",
    lightLevel: "light"
};

const CAMERA_OBSERVABLE_DEFINITIONS = [
    {
        id: "licensePlate",
        label: "License Plate (LPR)",
        eventTypes: LICENSE_PLATE_EVENT_TYPES
    },
    {
        id: "ring",
        label: "Ring",
        eventTypes: ["ring"]
    },
    {
        id: "motion",
        label: "Motion",
        eventTypes: ["motion"]
    },
    {
        id: "smartAudioDetect",
        label: "Smart audio detect",
        eventTypes: ["smartAudioDetect"]
    },
    {
        id: "smartDetectZone",
        label: "Smart detect zone",
        eventTypes: ["smartDetectZone"]
    },
    {
        id: "smartDetectLine",
        label: "Smart detect line",
        eventTypes: ["smartDetectLine"]
    },
    {
        id: "smartDetectLoiterZone",
        label: "Smart detect loiter",
        eventTypes: ["smartDetectLoiterZone"]
    },
    {
        id: "nfcCardScanned",
        label: "NFC card scanned",
        eventTypes: ["nfcCardScanned"],
        occurrence: true
    },
    {
        id: "fingerprintIdentified",
        label: "Fingerprint identified",
        eventTypes: ["fingerprintIdentified"],
        occurrence: true
    },
    {
        id: "digitalInput",
        label: "Digital input",
        eventTypes: ["cameraDigitalInputChanged"]
    }
];

const LIGHT_OBSERVABLE_DEFINITIONS = [
    {
        id: "motion",
        label: "Motion",
        eventTypes: ["lightMotion"]
    },
    {
        id: "lightOn",
        label: "Light on",
        eventTypes: []
    }
];

const FOB_OBSERVABLE_DEFINITIONS = [
    {
        id: "arm",
        label: "Arm (1)",
        eventTypes: ["sensorButtonPressed"]
    },
    {
        id: "night",
        label: "Night (2)",
        eventTypes: ["sensorButtonPressed"]
    },
    {
        id: "disarm",
        label: "Disarm (3)",
        eventTypes: ["sensorButtonPressed"]
    },
    {
        id: "panic",
        label: "Panic (4)",
        eventTypes: ["sensorButtonPressed"]
    },
    {
        id: "left",
        label: "Left",
        eventTypes: ["sensorButtonPressed"]
    },
    {
        id: "right",
        label: "Right",
        eventTypes: ["sensorButtonPressed"]
    }
];

const RELAY_OBSERVABLE_DEFINITIONS = [
    {
        id: "inputChanged",
        label: "Input changed",
        eventTypes: ["relayInputChanged"]
    }
];

const ALARM_HUB_OBSERVABLE_DEFINITIONS = [
    { id: "armed", label: "Armed", eventTypes: [] },
    {
        id: "motion",
        label: "Motion input",
        eventTypes: ["alarmHubMotion"]
    },
    {
        id: "entry",
        label: "Entry open/closed",
        eventTypes: ["alarmHubEntryOpened", "alarmHubEntryClosed"]
    },
    {
        id: "smoke",
        label: "Smoke input",
        eventTypes: ["alarmHubSmoke"]
    },
    {
        id: "glassBreak",
        label: "Glass break input",
        eventTypes: ["alarmHubGlassBreak"]
    },
    {
        id: "emergencyButton",
        label: "Emergency button",
        eventTypes: ["alarmHubButtonPress"],
        occurrence: true
    },
    {
        id: "tamper",
        label: "Tamper",
        eventTypes: ["alarmHubTamper"]
    },
    {
        id: "deviceTamper",
        label: "Hub tamper",
        eventTypes: ["alarmHubDeviceTamper"]
    },
    {
        id: "relaySwitched",
        label: "Relay switched",
        eventTypes: ["alarmHubRelaySwitched"],
        occurrence: true
    },
    {
        id: "batteryLow",
        label: "Battery low",
        eventTypes: ["alarmHubBatteryLow"]
    },
    {
        id: "batteryConnected",
        label: "Battery connected",
        eventTypes: ["alarmHubBatteryConnected"],
        occurrence: true
    }
];

const ALL_OBSERVABLE_VALUE = "all";
const ALL_OBSERVABLE_OPTION = {
    value: ALL_OBSERVABLE_VALUE,
    label: "All"
};
const OBSERVABLE_SCOPE_FIELD_ID = "observableScopeId";
const CAMERA_OBSERVABLE_SCOPE_DEFINITIONS = {
    smartDetectZone: {
        kind: "zone",
        label: "Zone",
        allLabel: "All zones"
    },
    smartDetectLoiterZone: {
        kind: "zone",
        label: "Zone",
        allLabel: "All zones"
    },
    smartDetectLine: {
        kind: "line",
        label: "Line",
        allLabel: "All lines"
    }
};

function createSetPropertyCapability() {
    // "Update One Property" is built once and reused across multiple device
    // families. The real property list is discovered dynamically per device.
    return {
        id: "setProperty",
        label: "Update One Property",
        description: "Patch a single property discovered from the selected device.",
        method: "PATCH",
        pathKind: "detail",
        mode: "request",
        ignoreInputPayload: true,
        useConfiguredPayload: true,
        editor: {
            fields: [
                {
                    id: "propertyPath",
                    label: "Property",
                    type: "select",
                    placeholder: "Select a property",
                    reloadOnChange: true
                },
                {
                    id: "valueType",
                    type: "hidden"
                },
                {
                    id: "propertyValue",
                    label: "Value",
                    type: "text",
                    placeholder: "Select a property first"
                }
            ]
        },
        requestComposer: ({ capabilityConfig }) => ({
            payload: buildNestedPatchPayload(
                capabilityConfig.propertyPath,
                parseConfiguredPropertyValue(capabilityConfig.propertyValue, capabilityConfig.valueType)
            )
        })
    };
}

// Per-type capability registry. Definitions can expose dynamic editor fields,
// custom request composers and additional runtime filtering heuristics.
const TYPE_CAPABILITIES = {
    camera: [
        {
            id: "observeWithImage", label: "Receive Events with Photo", method: "GET",
            description: "Receive a detection with the recorded image of that exact event.",
            mode: "observe", opensEventStream: true,
            editor: { fields: [{ ...DETECTION_FIELD }, { ...KNOWN_PLATES_FIELD }] }
        },
        {
            id: "getRecentDetections", label: "Read Recent Detections", method: "GET",
            description: "List recent detections for the selected camera.", mode: "request",
            editor: { fields: [
                { ...DETECTION_FIELD },
                { id: "hours", label: "Last hours", type: "number", defaultValue: 24, min: 0.05, max: 168, helpText: "From 3 minutes (0.05 hours) to 7 days (168 hours)." },
                { id: "limit", label: "Maximum results", type: "number", defaultValue: 20, min: 1, max: 100 },
                { id: "offset", label: "History offset", type: "number", defaultValue: 0, min: 0, tip: "Leave at 0 to start from the latest events.", helpText: "Start at 0. If details.history.hasMore is true, use details.history.nextOffset to continue; each trigger recalculates the time window." },
                { ...KNOWN_PLATES_FIELD }
            ] }
        },
        {
            id: "getSnapshot",
            label: "Take Snapshot",
            description: "Fetch a JPEG snapshot for the selected camera.",
            method: "GET",
            path: "/v1/cameras/:id/snapshot",
            mode: "request",
            ignoreInputPayload: true,
            editor: {
                fields: [
                    {
                        id: "forceHighQuality",
                        label: "High quality",
                        type: "select",
                        allowEmpty: true,
                        emptyLabel: "Default",
                        options: [
                            { value: "true", label: "True" },
                            { value: "false", label: "False" }
                        ]
                    }
                ]
            },
            requestComposer: ({ capabilityConfig }) => ({
                query: capabilityConfig.forceHighQuality
                    ? { highQuality: capabilityConfig.forceHighQuality }
                    : {}
            })
        },
        {
            id: "getRtspsStreams",
            label: "List RTSPS Streams",
            description: "Fetch current RTSPS streams for the selected camera.",
            method: "GET",
            path: "/v1/cameras/:id/rtsps-stream",
            mode: "request"
        },
        {
            id: "createRtspsStreams",
            label: "Create RTSPS Stream",
            description: "Create RTSPS streams using the configured node action.",
            method: "POST",
            path: "/v1/cameras/:id/rtsps-stream",
            mode: "request"
        },
        {
            id: "deleteRtspsStreams",
            label: "Delete RTSPS Stream",
            description: "Delete RTSPS streams using the configured node action.",
            method: "DELETE",
            path: "/v1/cameras/:id/rtsps-stream",
            mode: "request"
        },
        {
            id: "createTalkbackSession",
            label: "Start Talkback Session",
            description: "Create a talkback session using the configured node action.",
            method: "POST",
            path: "/v1/cameras/:id/talkback-session",
            mode: "request"
        },
        {
            id: "disableMicPermanently",
            label: "Disable Microphone Permanently",
            description: "Permanently disable the selected camera microphone.",
            method: "POST",
            path: "/v1/cameras/:id/disable-mic-permanently",
            mode: "request",
            ignoreInputPayload: true
        },
        {
            id: "startPtzPatrol",
            label: "Start PTZ Patrol",
            description: "Start a PTZ patrol.",
            method: "POST",
            path: "/v1/cameras/:id/ptz/patrol/start/:slot",
            mode: "request",
            parameterNames: ["slot"],
            ignoreInputPayload: true,
            editor: {
                fields: [
                    {
                        id: "slot",
                        label: "Patrol slot",
                        type: "select",
                        options: [
                            { value: "0", label: "Patrol 0" },
                            { value: "1", label: "Patrol 1" },
                            { value: "2", label: "Patrol 2" },
                            { value: "3", label: "Patrol 3" },
                            { value: "4", label: "Patrol 4" }
                        ]
                    }
                ]
            },
            requestComposer: ({ capabilityConfig }) => ({
                params: {
                    slot: capabilityConfig.slot
                }
            })
        },
        {
            id: "stopPtzPatrol",
            label: "Stop PTZ Patrol",
            description: "Stop the active PTZ patrol.",
            method: "POST",
            path: "/v1/cameras/:id/ptz/patrol/stop",
            mode: "request"
        },
        {
            id: "gotoPtzPreset",
            label: "Recall PTZ Preset",
            description: "Move the PTZ camera to a preset.",
            method: "POST",
            path: "/v1/cameras/:id/ptz/goto/:slot",
            mode: "request",
            parameterNames: ["slot"],
            ignoreInputPayload: true,
            editor: {
                fields: [
                    {
                        id: "slot",
                        label: "PTZ preset",
                        type: "select",
                        placeholder: "Select a preset"
                    }
                ]
            },
            requestComposer: ({ capabilityConfig }) => ({
                params: {
                    slot: capabilityConfig.slot
                }
            })
        },
        {
            id: "setDoorbellMessage",
            label: "Show Doorbell Message",
            description: "Set a predefined, custom, or image message on the camera doorbell.",
            method: "PATCH",
            pathKind: "detail",
            mode: "request",
            ignoreInputPayload: true,
            useConfiguredPayload: true,
            editor: {
                fields: [
                    {
                        id: "messageType",
                        label: "Message type",
                        type: "select",
                        reloadOnChange: true,
                        options: [
                            { value: "DO_NOT_DISTURB", label: "Do not disturb" },
                            { value: "LEAVE_PACKAGE_AT_DOOR", label: "Leave package at door" },
                            { value: "CUSTOM_MESSAGE", label: "Custom message" },
                            { value: "IMAGE", label: "Image" }
                        ]
                    },
                    {
                        id: "messageText",
                        label: "Text",
                        type: "text",
                        placeholder: "Hello"
                    },
                    {
                        id: "messageImage",
                        label: "Image asset",
                        type: "select",
                        placeholder: "Select an asset"
                    },
                    {
                        id: "resetAt",
                        label: "Reset at",
                        type: "text",
                        placeholder: "empty=default, null=forever, or unix timestamp"
                    }
                ]
            },
            requestComposer: ({ capabilityConfig }) => ({
                payload: {
                    lcdMessage: buildDoorbellMessagePayload(capabilityConfig)
                }
            })
        },
        {
            id: "sendPosTransaction",
            label: "Send POS Transaction",
            description: "Record a point of sale transaction from msg.payload as a camera event.",
            method: "POST",
            path: "/v1/pos/cameras/:id/transactions",
            mode: "request",
            usesInputPayload: true,
            useConfiguredPayload: true,
            editor: {
                fields: [
                    {
                        id: "currency",
                        label: "Default currency",
                        type: "text",
                        placeholder: "EUR",
                        tip: "Used when msg.payload.currency is missing."
                    }
                ]
            },
            requestComposer: ({ capabilityConfig, inputPayload }) => ({
                payload: buildPosTransactionPayload(inputPayload, capabilityConfig)
            })
        },
        createSetPropertyCapability()
    ],
    liveview: [
        createSetPropertyCapability()
    ],
    sensor: [
        createSetPropertyCapability()
    ],
    light: [
        createSetPropertyCapability()
    ],
    chime: [
        createSetPropertyCapability()
    ],
    viewer: [
        {
            id: "setLiveview",
            label: "Switch Live View",
            description: "Assign the selected live view to the viewer.",
            method: "PATCH",
            pathKind: "detail",
            mode: "request",
            editor: {
                fields: [
                    {
                        id: "liveview",
                        label: "Live view",
                        type: "select",
                        placeholder: "Select a live view",
                        allowEmpty: true,
                        emptyLabel: "No live view"
                    }
                ]
            },
            requestComposer: ({ capabilityConfig }) => ({
                payload: {
                    liveview: capabilityConfig.liveview ? capabilityConfig.liveview : null
                }
            }),
            useConfiguredPayload: true
        },
        createSetPropertyCapability()
    ],
    nvr: [
        { id: "getAlarmState", label: "Read Alarm State", description: "Read the local Alarm Manager status from the NVR. With UniFi OS's external Alarm Manager, use Read External Arm Profiles.", method: "GET", pathKind: "detail", mode: "request" },
        {
            id: "getApplicationInfo",
            label: "Read Application Info",
            description: "Fetch Protect application metadata from /v1/meta/info.",
            method: "GET",
            path: "/v1/meta/info",
            mode: "request"
        },
        {
            id: "getArmProfiles",
            label: "Read Arm Profiles",
            description: "Fetch the arm profiles configured in Protect's local Alarm Manager.",
            method: "GET",
            path: "/v1/arm-profiles",
            mode: "request"
        },
        {
            id: "setCurrentArmProfile",
            label: "Select Arm Profile",
            description: "Select the arm profile Protect will use the next time the alarm is armed.",
            method: "PATCH",
            path: "/v1/arm-profiles/settings",
            mode: "request",
            ignoreInputPayload: true,
            useConfiguredPayload: true,
            editor: {
                fields: [
                    {
                        id: "armProfileId",
                        label: "Arm profile",
                        type: "select",
                        placeholder: "Select an arm profile"
                    }
                ]
            },
            requestComposer: ({ capabilityConfig }) => {
                const armProfileId = String(capabilityConfig.armProfileId || "").trim();
                if (!armProfileId) {
                    throw new Error("Select an arm profile before using this action.");
                }

                return {
                    payload: { armProfileId }
                };
            }
        },
        {
            id: "enableArmAlarm",
            label: "Arm Alarm",
            description: "Arm Protect using the currently selected arm profile.",
            method: "POST",
            path: "/v1/arm-profiles/enable",
            mode: "request",
            ignoreInputPayload: true
        },
        {
            id: "disableArmAlarm",
            label: "Disarm Alarm",
            description: "Disarm Protect's local Alarm Manager.",
            method: "POST",
            path: "/v1/arm-profiles/disable",
            mode: "request",
            ignoreInputPayload: true
        },
        {
            id: "triggerAlarmWebhook",
            label: "Trigger Alarm Manager Webhook",
            description: "Trigger the Alarm Manager alarms configured with the same webhook ID.",
            method: "POST",
            path: "/v1/alarm-manager/webhook/:triggerId",
            mode: "request",
            parameterNames: ["triggerId"],
            ignoreInputPayload: true,
            editor: {
                fields: [
                    {
                        id: "triggerId",
                        label: "Webhook ID",
                        type: "text",
                        placeholder: "garage-door"
                    }
                ]
            },
            requestComposer: ({ capabilityConfig }) => {
                const triggerId = String(capabilityConfig.triggerId || "").trim();
                if (!triggerId) {
                    throw new Error("Enter the Alarm Manager webhook ID before using this action.");
                }

                return {
                    params: { triggerId }
                };
            }
        },
        ...EXTERNAL_ARM_PROFILE_CAPABILITIES
    ],
    bridge: [],
    linkStation: [],
    alarmHub: [
        { id: "getAlarmState", label: "Read Alarm State", description: "Read the selected Alarm Hub's armed state.", method: "GET", pathKind: "detail", mode: "request" },
        {
            id: "triggerAlarmHubOutput",
            label: "Trigger Alarm Hub Output",
            description: "Turn, toggle, or pulse an Alarm Hub output.",
            method: "POST",
            path: "/v1/alarm-hubs/:id/outputs/:outputId/trigger",
            mode: "request",
            ignoreInputPayload: true,
            useConfiguredPayload: true,
            editor: {
                fields: [
                    {
                        id: "outputId",
                        label: "Output",
                        type: "select",
                        options: [
                            { value: "0", label: "Output 0" },
                            { value: "1", label: "Output 1" }
                        ],
                        defaultValue: "0"
                    },
                    {
                        id: "state",
                        label: "State",
                        type: "select",
                        options: [
                            { value: "toggle", label: "Toggle" },
                            { value: "on", label: "On" },
                            { value: "off", label: "Off" }
                        ],
                        defaultValue: "toggle"
                    },
                    {
                        id: "delay",
                        label: "Delay (ms)",
                        type: "number",
                        defaultValue: 0,
                        min: 0
                    },
                    {
                        id: "duration",
                        label: "Duration (ms)",
                        type: "number",
                        defaultValue: 0,
                        min: 0
                    }
                ]
            },
            requestComposer: ({ capabilityConfig }) => {
                const state = String(capabilityConfig.state || "toggle").trim().toLowerCase();
                const payload = {
                    delay: parseConfiguredInteger(capabilityConfig.delay, 0, Number.MAX_SAFE_INTEGER, 0),
                    duration: parseConfiguredInteger(capabilityConfig.duration, 0, Number.MAX_SAFE_INTEGER, 0)
                };
                if (state === "on" || state === "off") {
                    payload.enable = state === "on";
                }

                return {
                    params: {
                        outputId: parseConfiguredInteger(capabilityConfig.outputId, 0, 1, 0)
                    },
                    payload
                };
            }
        }
    ],
    fob: [],
    relay: [
        {
            id: "activateRelayOutput",
            label: "Control Relay Output",
            description: "Turn a relay output on or off, optionally with an automatic off pulse.",
            method: "POST",
            path: "/v1/relays/:id/outputs/:outputId/activate",
            mode: "request",
            ignoreInputPayload: true,
            useConfiguredPayload: true,
            editor: {
                fields: [
                    {
                        id: "outputId",
                        label: "Output",
                        type: "select",
                        options: [
                            { value: "0", label: "Output 0" },
                            { value: "1", label: "Output 1" }
                        ],
                        defaultValue: "0"
                    },
                    {
                        id: "state",
                        label: "State",
                        type: "select",
                        options: [
                            { value: "on", label: "On" },
                            { value: "off", label: "Off" }
                        ],
                        defaultValue: "on"
                    },
                    {
                        id: "pulseDuration",
                        label: "Auto-off (ms)",
                        type: "number",
                        placeholder: "0",
                        defaultValue: 0,
                        helpText: "0 keeps the selected state until another command."
                    }
                ]
            },
            requestComposer: ({ capabilityConfig }) => {
                const outputId = parseConfiguredInteger(capabilityConfig.outputId, 0, 1, 0);
                const state = String(capabilityConfig.state || "on").trim().toLowerCase() === "off" ? "off" : "on";
                const pulseDuration = parseConfiguredInteger(capabilityConfig.pulseDuration, 0, Number.MAX_SAFE_INTEGER, 0);
                const payload = { state };

                if (state === "on") {
                    payload.pulseDuration = pulseDuration;
                }

                return {
                    params: { outputId },
                    payload
                };
            }
        }
    ],
    siren: [
        {
            id: "playSiren",
            label: "Play Siren",
            description: "Activate the siren for the configured duration.",
            method: "POST",
            path: "/v1/sirens/:id/play",
            mode: "request",
            ignoreInputPayload: true,
            useConfiguredPayload: true,
            editor: {
                fields: [
                    {
                        id: "duration",
                        label: "Duration (seconds)",
                        type: "number",
                        placeholder: "5",
                        defaultValue: 5
                    }
                ]
            },
            requestComposer: ({ capabilityConfig }) => ({
                payload: {
                    duration: parseConfiguredInteger(capabilityConfig.duration, 0, Number.MAX_SAFE_INTEGER, 5)
                }
            })
        },
        {
            id: "stopSiren",
            label: "Stop Siren",
            description: "Stop an active siren.",
            method: "POST",
            path: "/v1/sirens/:id/stop",
            mode: "request",
            ignoreInputPayload: true
        },
        {
            id: "testSirenSound",
            label: "Test Siren Sound",
            description: "Play the siren test sound at the configured volume.",
            method: "POST",
            path: "/v1/sirens/:id/test-sound",
            mode: "request",
            ignoreInputPayload: true,
            useConfiguredPayload: true,
            editor: {
                fields: [
                    {
                        id: "volume",
                        label: "Volume",
                        type: "number",
                        placeholder: "1-100",
                        defaultValue: 50
                    }
                ]
            },
            requestComposer: ({ capabilityConfig }) => ({
                payload: {
                    volume: parseConfiguredInteger(capabilityConfig.volume, 1, 100, 50)
                }
            })
        }
    ],
    speaker: [
        {
            id: "testSpeakerSound",
            label: "Test Speaker Sound",
            description: "Play the speaker test sound at the configured volume.",
            method: "POST",
            path: "/v1/speakers/:id/test-sound",
            mode: "request",
            ignoreInputPayload: true,
            useConfiguredPayload: true,
            editor: {
                fields: [
                    {
                        id: "volume",
                        label: "Volume",
                        type: "number",
                        placeholder: "0-100",
                        defaultValue: 50
                    }
                ]
            },
            requestComposer: ({ capabilityConfig }) => ({
                payload: {
                    volume: parseConfiguredInteger(capabilityConfig.volume, 0, 100, 50)
                }
            })
        },
        {
            id: "stopSpeakerSiren",
            label: "Stop Speaker Siren",
            description: "Stop a siren playing on the speaker (Protect 7.4 or later).",
            method: "POST",
            path: "/v1/speakers/:id/stop-siren",
            mode: "request",
            ignoreInputPayload: true
        }
    ]
};

function getDeviceTypes() {
    return Object.values(DEVICE_TYPE_DEFINITIONS);
}

function getDeviceTypeDefinition(deviceType) {
    return DEVICE_TYPE_DEFINITIONS[String(deviceType || "").trim()] || null;
}

function getCapabilitiesForType(deviceType, device) {
    const definition = getDeviceTypeDefinition(deviceType);
    if (!definition) {
        return [];
    }

    // Device-aware filtering removes actions that the selected hardware cannot
    // support, such as PTZ actions on non-PTZ cameras.
    return COMMON_CAPABILITIES
        .concat(TYPE_CAPABILITIES[definition.type] || [])
        .filter((capability) => capability.id !== "patchSettings" || definition.supportsRawUpdate !== false)
        .filter((capability) => isCapabilitySupportedForDevice(definition.type, capability, device))
        .map((capability) => ({
        ...capability,
        hasConfiguration: Boolean(capability.editor && Array.isArray(capability.editor.fields) && capability.editor.fields.length > 0)
    }));
}

function getCapabilityDefinition(deviceType, capabilityId, device) {
    return getCapabilitiesForType(deviceType, device).find((capability) => capability.id === capabilityId) || null;
}

function buildDevicePath(deviceType, kind, deviceId, params) {
    // Some Protect endpoints come from the generic type definition (list/detail),
    // while others provide their own custom path template.
    const definition = getDeviceTypeDefinition(deviceType);
    if (!definition) {
        throw new Error(`Unsupported device type: ${deviceType}`);
    }

    let path;
    if (kind === "list") {
        path = definition.listPath;
    } else {
        path = definition.detailPath;
    }

    if (path.includes(":id")) {
        if (!deviceId) {
            throw new Error(`Device type '${deviceType}' requires a device id.`);
        }
        path = path.replace(":id", encodeURIComponent(String(deviceId)));
    }

    Object.entries(params || {}).forEach(([key, value]) => {
        if (value === undefined || value === null || value === "") {
            return;
        }
        path = path.replace(`:${key}`, encodeURIComponent(String(value)));
    });

    if (path.includes(":")) {
        throw new Error(`Missing required path parameters for ${path}`);
    }

    return path;
}

function buildCapabilityRequest(deviceType, capabilityId, deviceId, params, device) {
    const capability = getCapabilityDefinition(deviceType, capabilityId, device);
    if (!capability) {
        throw new Error(`Unsupported capability '${capabilityId}' for device type '${deviceType}'.`);
    }

    const path = capability.path
        ? buildPathFromTemplate(capability.path, deviceId, params)
        : buildDevicePath(deviceType, capability.pathKind === "list" ? "list" : "detail", deviceId, params);

    return {
        capability,
        method: capability.method,
        path
    };
}

function composeCapabilityExecution(deviceType, capabilityId, capabilityConfig, device, inputPayload) {
    const capability = getCapabilityDefinition(deviceType, capabilityId, device);
    if (!capability) {
        throw new Error(`Unsupported capability '${capabilityId}' for device type '${deviceType}'.`);
    }

    // Input messages are triggers only. Execution data comes from the editor
    // configuration and capability defaults, except for actions that declare
    // usesInputPayload because their data changes on every message.
    if (typeof capability.requestComposer !== "function") {
        return {
            params: {},
            query: {},
            headers: {},
            payload: undefined
        };
    }

    const composedRequest = capability.requestComposer({
        capabilityConfig: normalizeObject(capabilityConfig),
        inputPayload: capability.usesInputPayload ? inputPayload : undefined
    }) || {};

    const params = {
        ...normalizeObject(composedRequest.params)
    };
    const query = {
        ...normalizeObject(composedRequest.query)
    };
    const headers = {
        ...normalizeObject(composedRequest.headers)
    };

    let payload;
    if (capability.useConfiguredPayload) {
        payload = Object.prototype.hasOwnProperty.call(composedRequest, "payload")
            ? composedRequest.payload
            : undefined;
    } else if (capability.ignoreInputPayload) {
        payload = Object.prototype.hasOwnProperty.call(composedRequest, "payload")
            ? composedRequest.payload
            : undefined;
    } else if (Object.prototype.hasOwnProperty.call(composedRequest, "payload")) {
        payload = composedRequest.payload;
    }

    return {
        params,
        query,
        headers,
        payload
    };
}

async function getCapabilityOptions(deviceType, capabilityId, context) {
    // The editor asks the registry for action options. Some actions are fully
    // static, while others need live API discovery before the fields can exist.
    if (capabilityId === "observe") {
        return buildObservableFields(deviceType, context);
    }

    const capability = getCapabilityDefinition(deviceType, capabilityId, context && context.device);
    if (!capability || !capability.editor || !Array.isArray(capability.editor.fields) || capability.editor.fields.length === 0) {
        return {
            capabilityId,
            fields: []
        };
    }

    if (deviceType === "camera" && capabilityId === "gotoPtzPreset") {
        if (!context || !context.deviceId) {
            return {
                capabilityId,
                fields: [{
                    ...capability.editor.fields[0],
                    type: "text",
                    placeholder: "Select a camera first",
                    helpText: "Select a camera to discover available PTZ presets, or enter the slot manually."
                }]
            };
        }

        const camera = context && typeof context.fetchDevice === "function"
            ? await context.fetchDevice("camera", context.deviceId)
            : null;
        return {
            capabilityId,
            fields: [buildPtzPresetField(camera, capability.editor.fields[0])]
        };
    }

    if (deviceType === "viewer" && capabilityId === "setLiveview") {
        const liveviews = context && typeof context.fetchDevices === "function"
            ? await context.fetchDevices("liveview")
            : [];
        return {
            capabilityId,
            fields: [buildLiveviewField(liveviews, capability.editor.fields[0])]
        };
    }

    if (deviceType === "nvr" && capabilityId === "setCurrentArmProfile") {
        const armProfiles = context && typeof context.fetchArmProfiles === "function"
            ? await context.fetchArmProfiles()
            : [];
        const currentArmProfileId = firstDefinedValue(context && context.device, [
            "armMode.armProfileId"
        ]);
        return {
            capabilityId,
            fields: [buildArmProfileField(
                armProfiles,
                capability.editor.fields[0],
                context && context.capabilityConfig,
                currentArmProfileId
            )]
        };
    }

    if (deviceType === "nvr" && EXTERNAL_ARM_PROFILE_CAPABILITIES.some((entry) => entry.id === capabilityId)) {
        let externalArmProfiles = [];
        let loadError = "";
        try {
            externalArmProfiles = context && typeof context.fetchExternalArmProfiles === "function"
                ? await context.fetchExternalArmProfiles()
                : [];
        } catch (error) {
            loadError = error && error.message ? error.message : String(error);
        }
        return {
            capabilityId,
            fields: [buildExternalArmProfileField(
                externalArmProfiles,
                capability.editor.fields[0],
                context && context.capabilityConfig,
                loadError
            )]
        };
    }

    if (deviceType === "camera" && capabilityId === "setDoorbellMessage") {
        return buildDoorbellMessageFields(context, capability);
    }

    if (capabilityId === "setProperty") {
        return buildSetPropertyFields(deviceType, context, capability);
    }

    return {
        capabilityId,
        fields: capability.editor.fields.map((field) => ({ ...field }))
    };
}

function buildPathFromTemplate(pathTemplate, deviceId, params) {
    // Custom capability paths can combine the selected device id with optional
    // params such as PTZ slots or patrol numbers.
    let path = String(pathTemplate || "");

    if (path.includes(":id")) {
        if (!deviceId) {
            throw new Error("This capability requires a device id.");
        }
        path = path.replace(":id", encodeURIComponent(String(deviceId)));
    }

    Object.entries(params || {}).forEach(([key, value]) => {
        if (value === undefined || value === null || value === "") {
            return;
        }
        path = path.replace(`:${key}`, encodeURIComponent(String(value)));
    });

    if (path.includes(":")) {
        throw new Error(`Missing required path parameters for ${path}`);
    }

    return path;
}

function normalizeDeviceCollection(deviceType, payload) {
    const definition = getDeviceTypeDefinition(deviceType);
    if (!definition) {
        return [];
    }

    if (Array.isArray(payload)) {
        return payload;
    }

    if (payload && typeof payload === "object") {
        return [payload];
    }

    return [];
}

function summarizeDevice(deviceType, device) {
    const definition = getDeviceTypeDefinition(deviceType);
    const modelKey = definition ? definition.modelKey : String(deviceType || "");
    const fallbackId = `${deviceType || "device"}`;

    return {
        id: String(device && device.id ? device.id : fallbackId),
        name: String((device && (device.name || device.displayName)) || (device && device.id) || fallbackId),
        modelKey,
        state: String((device && device.state) || ""),
        mac: String((device && device.mac) || ""),
        raw: device
    };
}

function buildPtzPresetField(camera, baseField) {
    // Prefer a friendly select when presets are discoverable; otherwise fall
    // back to free text so the action still remains usable.
    const options = extractPtzPresetOptions(camera);
    if (options.length > 0) {
        return {
            ...baseField,
            type: "select",
            options
        };
    }

    return {
        ...baseField,
        type: "text",
        placeholder: "Preset slot",
        helpText: "No preset list was discovered on this camera. Enter the PTZ preset slot manually."
    };
}

function buildLiveviewField(liveviews, baseField) {
    return {
        ...baseField,
        type: "select",
        options: buildLiveviewOptions(liveviews, baseField.allowEmpty, baseField.emptyLabel)
    };
}

function buildLiveviewOptions(liveviews, allowEmpty, emptyLabel) {
    const options = Array.isArray(liveviews)
        ? liveviews.map((liveview) => ({
            value: String(liveview && liveview.id ? liveview.id : ""),
            label: String((liveview && (liveview.name || liveview.displayName)) || (liveview && liveview.id) || "Live view")
        })).filter((option) => option.value)
        : [];

    if (allowEmpty) {
        options.unshift({
            value: "",
            label: emptyLabel || "None"
        });
    }

    return options;
}

function buildArmProfileField(armProfiles, baseField, capabilityConfig, currentArmProfileId) {
    const profiles = Array.isArray(armProfiles) ? armProfiles : [];
    const options = profiles.map((profile) => ({
        value: String(profile && profile.id ? profile.id : ""),
        label: String((profile && profile.name) || (profile && profile.id) || "Arm profile")
    })).filter((option) => option.value);
    const discoveredProfileCount = options.length;
    const configuredId = String(
        normalizeObject(capabilityConfig).armProfileId
        || currentArmProfileId
        || ""
    ).trim();

    if (configuredId && !options.some((option) => option.value === configuredId)) {
        options.push({
            value: configuredId,
            label: `${configuredId} (saved; currently unavailable)`
        });
    }

    return {
        ...baseField,
        options,
        defaultValue: configuredId,
        helpText: discoveredProfileCount > 0
            ? "The selected profile is stored in Protect and will be used by Arm Alarm."
            : "No arm profiles were returned. Arm profiles require Protect's local Alarm Manager."
    };
}

function buildExternalArmProfileField(externalArmProfiles, baseField, capabilityConfig, loadError) {
    const options = (Array.isArray(externalArmProfiles) ? externalArmProfiles : []).map((profile) => ({
        value: String(profile && profile.id ? profile.id : ""),
        label: `${String((profile && profile.title) || (profile && profile.id) || "External arm profile")}${profile && profile.state ? ` (${profile.state})` : ""}`
    })).filter((option) => option.value);
    const discoveredProfileCount = options.length;
    const configuredId = String(normalizeObject(capabilityConfig).externalArmProfileId || "").trim();
    if (configuredId && !options.some((option) => option.value === configuredId)) {
        options.push({ value: configuredId, label: `${configuredId} (saved; currently unavailable)` });
    }

    return {
        ...baseField,
        options,
        defaultValue: configuredId,
        helpText: discoveredProfileCount > 0
            ? "Profiles of UniFi OS's external Alarm Manager."
            : `No external arm profiles were returned. They require Protect 7.4 or later with UniFi OS's external Alarm Manager.${loadError ? ` ${loadError}` : ""}`
    };
}

function isCapabilitySupportedForDevice(deviceType, capability, device) {
    // Protect exposes one broad family of camera APIs, but not every camera
    // model supports every feature. Filter those actions in the editor.
    if (!capability || !device || typeof device !== "object" || Array.isArray(device)) {
        return true;
    }

    if (String(deviceType || "").trim() !== "camera") {
        return true;
    }

    if (["startPtzPatrol", "stopPtzPatrol", "gotoPtzPreset"].includes(capability.id)) {
        return isPtzCapableCamera(device);
    }

    if (capability.id === "setDoorbellMessage") {
        return isDoorbellCamera(device);
    }

    if (capability.id === "disableMicPermanently") {
        return hasCameraMicrophone(device);
    }

    return true;
}

function isPtzCapableCamera(device) {
    // Use a layered heuristic:
    // 1. explicit feature flags
    // 2. discovered presets
    // 3. model/name signature
    // 4. nested key search as last fallback
    const directValue = firstDefinedValue(device, [
        "isPtz",
        "hasPtz",
        "featureFlags.hasPtz",
        "featureFlags.isPtz",
        "ptz.isEnabled",
        "ptz.enabled",
        "ptz.canMove"
    ]);
    if (directValue !== undefined) {
        return normalizeBooleanState(directValue, false);
    }

    if (extractPtzPresetOptions(device).length > 0) {
        return true;
    }

    const signature = [
        device.type,
        device.model,
        device.modelKey,
        device.marketName,
        device.name,
        device.displayName
    ].map((value) => String(value || "").trim().toUpperCase()).join(" ");

    if (signature.includes("PTZ")) {
        return true;
    }

    return hasNestedKeyMatching(device, /ptz/i, 3);
}

function isDoorbellCamera(device) {
    if (getValueAtPath(device, "lcdMessage") !== undefined || getValueAtPath(device, "featureFlags.isDoorbell") !== undefined) {
        return true;
    }

    const directValue = firstDefinedValue(device, [
        "isDoorbell",
        "featureFlags.isDoorbell",
        "featureFlags.hasLcdScreen",
        "hasChime"
    ]);
    if (directValue !== undefined) {
        return normalizeBooleanState(directValue, false);
    }

    const signature = [
        device.type,
        device.model,
        device.modelKey,
        device.marketName,
        device.name,
        device.displayName
    ].map((value) => String(value || "").trim().toUpperCase()).join(" ");

    return signature.includes("DOORBELL");
}

function hasCameraMicrophone(device) {
    const directValue = firstDefinedValue(device, [
        "isMicEnabled",
        "micVolume",
        "speakerSettings.volume",
        "recordingSettings.isMicEnabled",
        "audioSettings.isMicEnabled"
    ]);
    return directValue !== undefined;
}

async function buildDoorbellMessageFields(context, capability) {
    // Doorbell message options are conditional: text for custom messages,
    // asset picker for image messages, and reset policy for both.
    const capabilityConfig = normalizeObject(context && context.capabilityConfig);
    const messageType = String(capabilityConfig.messageType || "DO_NOT_DISTURB").trim() || "DO_NOT_DISTURB";
    const fields = [
        {
            ...capability.editor.fields[0],
            defaultValue: messageType
        }
    ];

    if (messageType === "CUSTOM_MESSAGE") {
        fields.push({
            ...capability.editor.fields[1],
            defaultValue: capabilityConfig.messageText || ""
        });
    }

    if (messageType === "IMAGE") {
        const files = context && typeof context.fetchAssetFiles === "function"
            ? await context.fetchAssetFiles("animations")
            : [];
        fields.push({
            ...capability.editor.fields[2],
            options: buildAssetFileOptions(files),
            defaultValue: capabilityConfig.messageImage || ""
        });
    }

    fields.push({
        ...capability.editor.fields[3],
        defaultValue: capabilityConfig.resetAt !== undefined ? String(capabilityConfig.resetAt) : ""
    });

    return {
        capabilityId: capability.id,
        fields
    };
}

function buildAssetFileOptions(files) {
    return Array.isArray(files)
        ? files.map((file) => ({
            value: String(file && file.name ? file.name : ""),
            label: String((file && (file.originalName || file.name)) || "Asset")
        })).filter((option) => option.value)
        : [];
}

async function buildObservableFields(deviceType, context) {
    // Observables let the generic "Receive Events" capability expose a typed
    // value (boolean, number or plate text) tailored to the selected device.
    const capabilityConfig = normalizeObject(context && context.capabilityConfig);
    const observableOptions = getObservableOptions(deviceType, context && context.device, capabilityConfig.observable);
    const selectedObservable = resolveSelectedObservable(observableOptions, capabilityConfig.observable);
    const fields = [
        {
            id: "observable",
            label: "Event",
            type: "select",
            reloadOnChange: true,
            options: observableOptions,
            defaultValue: selectedObservable,
            helpText: selectedObservable === ALL_OBSERVABLE_VALUE
                ? "Emit all events for the selected Protect device."
                : selectedObservable
                ? buildObservableHelpText(deviceType, selectedObservable)
                : "Select which observable value should be exposed on msg.payload."
        }
    ];

    if (deviceType === "camera" && selectedObservable === "licensePlate") fields.push({ ...KNOWN_PLATES_FIELD });

    if (deviceType === "camera") {
        const scopeField = await buildCameraObservableScopeField(context, selectedObservable, capabilityConfig);
        if (scopeField) {
            fields.push(scopeField);
        }
    }

    return {
        capabilityId: "observe",
        fields
    };
}

async function buildSetPropertyFields(deviceType, context, capability) {
    // Property patching is driven by the live device payload so the editor can
    // list valid paths, value types and friendly labels.
    if (!context || !context.deviceId || typeof context.fetchDevice !== "function") {
        return {
            capabilityId: capability.id,
            fields: [{
                id: "propertyPath",
                label: "Property",
                type: "text",
                placeholder: "Select a device first",
                helpText: "Select a device to discover configurable properties."
            }]
        };
    }

    const device = await context.fetchDevice(deviceType, context.deviceId);
    const capabilityConfig = normalizeObject(context.capabilityConfig);
    const propertyOptions = collectConfigurablePropertyOptions(deviceType, device);
    const selectedPath = resolveSelectedPropertyPath(propertyOptions, capabilityConfig.propertyPath);
    const liveviews = deviceType === "viewer" && typeof context.fetchDevices === "function"
        ? await context.fetchDevices("liveview")
        : [];

    const fields = [
        {
            id: "propertyPath",
            label: "Property",
            type: "select",
            placeholder: "Select a property",
            reloadOnChange: true,
            options: propertyOptions,
            helpText: selectedPath
                ? buildFieldHelpText(deviceType, selectedPath, {
                    currentValueText: formatValueWithMetadata(deviceType, selectedPath, getValueAtPath(device, selectedPath))
                })
                : "Select a property to see a human-friendly label and contextual help."
        }
    ];

    if (!selectedPath) {
        return {
            capabilityId: capability.id,
            fields
        };
    }

    const fieldDefinition = buildPropertyValueFields(deviceType, device, selectedPath, capabilityConfig, {
        liveviews
    });
    return {
        capabilityId: capability.id,
        fields: fields.concat(fieldDefinition)
    };
}

function resolveSelectedPropertyPath(propertyOptions, configuredPath) {
    const normalizedPath = String(configuredPath || "").trim();
    if (!normalizedPath) {
        return "";
    }

    return propertyOptions.some((option) => option.value === normalizedPath)
        ? normalizedPath
        : "";
}

function buildPropertyValueFields(deviceType, device, propertyPath, capabilityConfig, extra) {
    const currentValue = getValueAtPath(device, propertyPath);
    const descriptor = inferPropertyDescriptor(deviceType, propertyPath, currentValue, extra);
    const currentValueText = formatValueWithMetadata(deviceType, propertyPath, currentValue);

    return [
        {
            id: "valueType",
            type: "hidden",
            defaultValue: descriptor.valueType
        },
        {
            id: "propertyValue",
            label: formatFieldLabel(deviceType, propertyPath),
            ...descriptor.field,
            defaultValue: normalizeDefaultPropertyValue(capabilityConfig.propertyValue, descriptor, currentValue),
            helpText: buildFieldHelpText(deviceType, propertyPath, {
                currentValueText
            })
        }
    ];
}

function inferPropertyDescriptor(deviceType, propertyPath, currentValue, extra) {
    if (deviceType === "viewer" && propertyPath === "liveview") {
        return {
            valueType: "string",
            field: {
                type: "select",
                allowEmpty: true,
                emptyLabel: "No live view",
                options: buildLiveviewOptions(extra && extra.liveviews, true, "No live view")
            }
        };
    }

    if (deviceType === "camera" && propertyPath === "lcdMessage.type") {
        return {
            valueType: "string",
            field: {
                type: "select",
                options: [
                    { value: "DO_NOT_DISTURB", label: "Do not disturb" },
                    { value: "LEAVE_PACKAGE_AT_DOOR", label: "Leave package at door" },
                    { value: "CUSTOM_MESSAGE", label: "Custom message" },
                    { value: "IMAGE", label: "Image" }
                ]
            }
        };
    }

    if (typeof currentValue === "boolean") {
        return {
            valueType: "boolean",
            field: {
                type: "select",
                options: [
                    { value: "true", label: "True" },
                    { value: "false", label: "False" }
                ]
            }
        };
    }

    if (typeof currentValue === "number") {
        return {
            valueType: "number",
            field: {
                type: "number"
            }
        };
    }

    if (currentValue === null) {
        return {
            valueType: "nullish-string",
            field: {
                type: "text",
                placeholder: "Value"
            }
        };
    }

    return {
        valueType: "string",
        field: {
            type: "text",
            placeholder: "Value"
        }
    };
}

function normalizeDefaultPropertyValue(configuredValue, descriptor, currentValue) {
    if (configuredValue !== undefined && configuredValue !== null && configuredValue !== "") {
        return configuredValue;
    }

    if (descriptor.valueType === "boolean") {
        return currentValue === true ? "true" : "false";
    }

    if (descriptor.valueType === "number" && typeof currentValue === "number") {
        return String(currentValue);
    }

    if (currentValue === null || currentValue === undefined) {
        return "";
    }

    return typeof currentValue === "string"
        ? currentValue
        : String(currentValue);
}

function collectConfigurablePropertyOptions(deviceType, device) {
    const collected = [];
    const visited = new Set();

    function walk(value, pathSegments) {
        if (value && typeof value === "object") {
            if (visited.has(value)) {
                return;
            }
            visited.add(value);
        }

        if (pathSegments.length > 0 && isPrimitivePatchValue(value) && isConfigurablePath(pathSegments)) {
            const path = pathSegments.join(".");
            collected.push({
                value: path,
                label: `${formatFieldLabel(deviceType, path)} (${formatValueWithMetadata(deviceType, path, value)})`
            });
        }

        if (!value || typeof value !== "object" || Array.isArray(value) || pathSegments.length >= 4) {
            return;
        }

        Object.entries(value).forEach(([key, nestedValue]) => {
            walk(nestedValue, pathSegments.concat(key));
        });
    }

    walk(device, []);

    return deduplicateOptions(collected)
        .sort((left, right) => left.label.localeCompare(right.label))
        .filter((option) => filterPropertyOption(deviceType, option.value));
}

function filterPropertyOption(deviceType, propertyPath) {
    if (deviceType === "viewer" && propertyPath === "liveview") {
        return true;
    }

    if (deviceType === "camera" && propertyPath.startsWith("lcdMessage.")) {
        return true;
    }

    return true;
}

function isPrimitivePatchValue(value) {
    return value === null || ["string", "number", "boolean"].includes(typeof value);
}

function isConfigurablePath(pathSegments) {
    const lastSegment = String(pathSegments[pathSegments.length - 1] || "");
    const normalizedPath = pathSegments.join(".");
    const lowerSegments = pathSegments.map((segment) => String(segment).toLowerCase());
    const readonlyNames = new Set([
        "id", "modelkey", "type", "state", "mac", "host", "guid", "serial", "version",
        "hardwarerevision", "firmwareversion", "lastseen", "connectedsince", "uptime",
        "marketname", "ip", "bridge", "bluetoothconnectionstate", "wificonnectionstate",
        "connectionstate", "isconnected", "isadopted", "isattemptingtoconnect", "isupdating"
    ]);

    if (readonlyNames.has(lastSegment.toLowerCase())) {
        return false;
    }

    if (lowerSegments.some((segment) => readonlyNames.has(segment))) {
        return false;
    }

    if (lowerSegments.some((segment) => /stats?$|channels?$|zones?$|features?$|capabilities?$|permissions?$|events?$/.test(segment))) {
        return false;
    }

    if (/\.\d+(\.|$)/.test(normalizedPath)) {
        return false;
    }

    return true;
}

function deduplicateOptions(options) {
    const seen = new Map();
    options.forEach((option) => {
        if (!seen.has(option.value)) {
            seen.set(option.value, option);
        }
    });
    return Array.from(seen.values());
}

function getValueAtPath(value, propertyPath) {
    return String(propertyPath || "").split(".").filter(Boolean).reduce((current, segment) => {
        if (!current || typeof current !== "object") {
            return undefined;
        }
        return current[segment];
    }, value);
}

function buildNestedPatchPayload(propertyPath, propertyValue) {
    const segments = String(propertyPath || "").split(".").filter(Boolean);
    if (segments.length === 0) {
        return {};
    }

    const payload = {};
    let cursor = payload;

    segments.forEach((segment, index) => {
        if (index === segments.length - 1) {
            cursor[segment] = propertyValue;
            return;
        }

        cursor[segment] = {};
        cursor = cursor[segment];
    });

    return payload;
}

function parseConfiguredPropertyValue(value, valueType) {
    if (valueType === "boolean") {
        return value === true || value === "true";
    }

    if (valueType === "number") {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : 0;
    }

    return value;
}

function parseConfiguredInteger(value, minimum, maximum, fallback) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) {
        return fallback;
    }

    const integer = Math.trunc(numeric);
    if (integer < minimum || integer > maximum) {
        return fallback;
    }

    return integer;
}

function buildDoorbellMessagePayload(capabilityConfig) {
    const messageType = String(capabilityConfig.messageType || "").trim();
    const payload = {
        type: messageType || "DO_NOT_DISTURB"
    };

    const resetAtValue = parseResetAtValue(capabilityConfig.resetAt);
    if (resetAtValue !== undefined) {
        payload.resetAt = resetAtValue;
    }

    if (payload.type === "CUSTOM_MESSAGE") {
        payload.text = String(capabilityConfig.messageText || "").trim();
    }

    if (payload.type === "IMAGE") {
        payload.text = String(capabilityConfig.messageImage || "").trim();
    }

    return payload;
}

function buildPosTransactionPayload(inputPayload, capabilityConfig) {
    // Protect rejects unknown keys, so copy only the documented fields.
    const transaction = normalizeObject(inputPayload);
    const type = String(transaction.type || "").trim().toLowerCase();
    if (type !== "sale" && type !== "refund") {
        throw new Error("msg.payload.type must be 'sale' or 'refund'.");
    }

    const externalId = String(transaction.externalId === undefined || transaction.externalId === null ? "" : transaction.externalId).trim();
    if (!externalId) {
        throw new Error("msg.payload.externalId is required: use your POS transaction id.");
    }

    const amount = typeof transaction.amount === "string" ? Number(transaction.amount.trim()) : transaction.amount;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) {
        throw new Error("msg.payload.amount must be a number greater than or equal to 0.");
    }

    const payload = { type, externalId, amount };
    const currency = String(transaction.currency || capabilityConfig.currency || "").trim().toUpperCase();
    if (currency) {
        payload.currency = currency;
    }
    ["lineItems", "location", "paymentTypes"].forEach((key) => {
        if (transaction[key] !== undefined && transaction[key] !== null) {
            payload[key] = transaction[key];
        }
    });
    if (transaction.timestamp !== undefined && transaction.timestamp !== null && transaction.timestamp !== "") {
        const rawTimestamp = transaction.timestamp;
        const timestamp = typeof rawTimestamp === "number" || /^\d+$/.test(String(rawTimestamp).trim())
            ? Number(rawTimestamp)
            : new Date(rawTimestamp).getTime();
        if (!Number.isInteger(timestamp) || timestamp <= 0) {
            throw new Error("msg.payload.timestamp must be epoch milliseconds or a date string.");
        }
        payload.timestamp = timestamp;
    }

    return payload;
}

function parseResetAtValue(value) {
    const normalized = String(value === undefined || value === null ? "" : value).trim();
    if (normalized === "") {
        return undefined;
    }
    if (normalized.toLowerCase() === "null") {
        return null;
    }

    const parsed = Number(normalized);
    return Number.isFinite(parsed) ? parsed : undefined;
}

function getObservableDefinitions(deviceType) {
    const definitionsByDeviceType = {
        sensor: SENSOR_OBSERVABLE_DEFINITIONS,
        camera: CAMERA_OBSERVABLE_DEFINITIONS,
        light: LIGHT_OBSERVABLE_DEFINITIONS,
        fob: FOB_OBSERVABLE_DEFINITIONS,
        relay: RELAY_OBSERVABLE_DEFINITIONS,
        alarmHub: ALARM_HUB_OBSERVABLE_DEFINITIONS,
        nvr: [{ id: "armStatus", label: "Alarm status (local)", eventTypes: [] }]
    };

    return definitionsByDeviceType[String(deviceType || "").trim()] || [];
}

function getObservableOptions(deviceType, device, configuredObservable) {
    const specificOptions = getObservableDefinitions(deviceType)
        .filter((definition) => definition.id === configuredObservable || isObservableSupportedForDevice(deviceType, device, definition.id))
        .map((definition) => ({
            value: definition.id,
            label: formatObservableLabel(deviceType, definition.id, definition.label)
        }));

    return [ALL_OBSERVABLE_OPTION].concat(specificOptions);
}

function isObservableSupportedForDevice(deviceType, device, observable) {
    // Protect 7.4 added sensor.isMountedIncorrectly; hide it on older versions.
    if (deviceType === "sensor" && observable === "mountedIncorrectly" && device && typeof device === "object") {
        return Object.prototype.hasOwnProperty.call(device, "isMountedIncorrectly");
    }
    // Older Protect versions do not report sensor feature flags: keep every
    // observable available unless the sensor explicitly describes its features.
    const featureFlags = deviceType === "sensor" ? getValueAtPath(device, "featureFlags") : undefined;
    const reportsFeatures = featureFlags && typeof featureFlags === "object"
        && Object.values(SENSOR_OBSERVABLE_FEATURE_FLAGS).some((flag) => Object.prototype.hasOwnProperty.call(featureFlags, flag));
    const flag = SENSOR_OBSERVABLE_FEATURE_FLAGS[observable];
    if (!reportsFeatures || !flag) {
        return true;
    }

    const capability = featureFlags[flag];
    return Boolean(capability && Number(capability.channelCount) > 0);
}

function resolveSelectedObservable(options, configuredObservable) {
    const normalized = String(configuredObservable || "").trim();
    if (normalized && options.some((option) => option.value === normalized)) {
        return normalized;
    }

    if (options.some((option) => option.value === ALL_OBSERVABLE_VALUE)) {
        return ALL_OBSERVABLE_VALUE;
    }

    return options.length > 0 ? options[0].value : "";
}

function resolveObservableState(deviceType, device, observable, fallbackValue) {
    if ((deviceType === "alarmHub" && observable === "armed") || (deviceType === "nvr" && observable === "armStatus")) {
        const value = readAlarmState(deviceType, device);
        return value === undefined ? fallbackValue : value;
    }
    if (deviceType === "alarmHub" && observable === "deviceTamper") {
        const status = getValueAtPath(device, "alarmHub.deviceTamperStatus");
        return status === "tampered" || status === "restored" ? status === "tampered" : fallbackValue;
    }
    if (deviceType === "sensor") {
        return resolveSensorObservableState(device, observable, fallbackValue);
    }

    if (deviceType === "camera") {
        return resolveCameraObservableState(device, observable, fallbackValue);
    }

    if (deviceType === "light") {
        return resolveLightObservableState(device, observable, fallbackValue);
    }

    return fallbackValue;
}

function resolveSensorObservableState(sensor, observable, fallbackValue) {
    const definition = getObservableDefinitions("sensor").find((entry) => entry.id === observable);
    if (!definition) {
        return fallbackValue;
    }

    const directValueResolvers = {
        contact: () => firstDefinedValue(sensor, [
            "isOpened",
            "opened",
            "open",
            "status.isOpened",
            "stats.isOpened"
        ]),
        motion: () => firstDefinedValue(sensor, [
            "isMotionDetected",
            "motionDetected",
            "status.motionDetected"
        ]),
        alarm: () => firstDefinedValue(sensor, [
            "isAlarmDetected",
            "alarmDetected",
            "status.alarmDetected"
        ]),
        waterLeak: () => firstDefinedValue(sensor, [
            "isWaterLeakDetected",
            "waterLeakDetected",
            "status.waterLeakDetected"
        ]),
        batteryLow: () => {
            const direct = firstDefinedValue(sensor, [
                "isBatteryLow",
                "batteryLow",
                "status.batteryLow"
            ]);
            if (direct !== undefined) {
                return direct;
            }

            const batteryStatus = firstDefinedValue(sensor, ["batteryStatus", "status.batteryStatus"]);
            if (typeof batteryStatus === "string") {
                return ["low", "critical"].includes(batteryStatus.toLowerCase());
            }

            return undefined;
        },
        tamper: () => firstDefinedValue(sensor, [
            "isTampered",
            "tampered",
            "status.tampered"
        ]),
        smokeTest: () => firstDefinedValue(sensor, [
            "isSmokeTestRunning",
            "smokeTestRunning",
            "status.smokeTestRunning"
        ]),
        extremeValues: () => firstDefinedValue(sensor, [
            "isExtremeValuesDetected",
            "extremeValuesDetected",
            "status.extremeValuesDetected",
            "isExtremeValueDetected",
            "extremeValueDetected",
            "status.extremeValueDetected"
        ]),
        temperature: () => firstDefinedValue(sensor, [
            "temperature",
            "status.temperature.value",
            "status.temperature",
            "stats.temperature.value",
            "stats.temperature",
            "environment.temperature",
            "sensorTemperature"
        ]),
        humidity: () => firstDefinedValue(sensor, [
            "humidity",
            "status.humidity.value",
            "status.humidity",
            "stats.humidity.value",
            "stats.humidity",
            "environment.humidity",
            "sensorHumidity"
        ]),
        lightLevel: () => firstDefinedValue(sensor, [
            "lightLevel",
            "light",
            "lux",
            "status.lightLevel",
            "status.light",
            "status.illuminance",
            "stats.lightLevel",
            "stats.light.value",
            "stats.light",
            "stats.illuminance.value",
            "stats.illuminance",
            "ambientLight"
        ]),
        batteryLevel: () => firstDefinedValue(sensor, [
            "batteryLevel",
            "batteryPercentage",
            "batteryPercent",
            "battery.percentage",
            "batteryStatus.percentage",
            "status.batteryLevel",
            "status.batteryPercentage",
            "stats.battery.percentage",
            "stats.batteryLevel"
        ]),
        mountedIncorrectly: () => firstDefinedValue(sensor, ["isMountedIncorrectly"])
    };

    const rawValue = typeof directValueResolvers[observable] === "function"
        ? directValueResolvers[observable]()
        : undefined;

    if (rawValue === undefined) {
        return fallbackValue;
    }

    if (["temperature", "humidity", "lightLevel", "batteryLevel"].includes(observable)) {
        return normalizeNumericState(rawValue, fallbackValue);
    }

    return normalizeBooleanState(rawValue, fallbackValue);
}

function resolveCameraObservableState(camera, observable, fallbackValue) {
    const definition = getObservableDefinitions("camera").find((entry) => entry.id === observable);
    if (!definition) {
        return fallbackValue;
    }

    const directValueResolvers = {
        ring: () => firstDefinedValue(camera, ["isRinging", "ringing", "status.ringing"]),
        motion: () => firstDefinedValue(camera, ["isMotionDetected", "motionDetected", "status.motionDetected"]),
        smartAudioDetect: () => firstDefinedValue(camera, ["isSmartAudioDetected", "smartAudioDetected", "status.smartAudioDetected"]),
        smartDetectZone: () => firstDefinedValue(camera, ["isSmartDetecting", "smartDetecting", "status.smartDetecting"]),
        smartDetectLine: () => firstDefinedValue(camera, ["isSmartDetecting", "smartDetecting", "status.smartDetecting"]),
        smartDetectLoiterZone: () => firstDefinedValue(camera, ["isSmartDetecting", "smartDetecting", "status.smartDetecting"])
    };

    const rawValue = typeof directValueResolvers[observable] === "function"
        ? directValueResolvers[observable]()
        : undefined;

    if (rawValue === undefined) {
        return fallbackValue;
    }

    return normalizeBooleanState(rawValue, fallbackValue);
}

function resolveLightObservableState(light, observable, fallbackValue) {
    const definition = getObservableDefinitions("light").find((entry) => entry.id === observable);
    if (!definition) {
        return fallbackValue;
    }

    const directValueResolvers = {
        motion: () => firstDefinedValue(light, ["isMotionDetected", "motionDetected", "status.motionDetected"]),
        lightOn: () => firstDefinedValue(light, ["isLightOn", "lightOn", "status.lightOn", "isOn", "on"])
    };

    const rawValue = typeof directValueResolvers[observable] === "function"
        ? directValueResolvers[observable]()
        : undefined;

    if (rawValue === undefined) {
        return fallbackValue;
    }

    return normalizeBooleanState(rawValue, fallbackValue);
}

function resolveObservableEventValue(deviceType, event, observable, observableScopeId) {
    if (deviceType === "sensor") {
        return resolveSensorObservableEventValue(event, observable);
    }

    if (deviceType === "camera") {
        return resolveCameraObservableEventValue(event, observable, observableScopeId);
    }

    if (deviceType === "light") {
        return resolveLightObservableEventValue(event, observable);
    }

    if (deviceType === "fob") {
        return resolveFobObservableEventValue(event, observable);
    }

    if (deviceType === "relay") {
        return resolveRelayObservableEventValue(event, observable);
    }

    if (deviceType === "alarmHub") {
        return resolveAlarmHubObservableEventValue(event, observable);
    }

    return { matched: false };
}

function resolveSensorObservableEventValue(event, observable) {
    if (!event || typeof event !== "object") {
        return { matched: false };
    }

    const eventType = String(event.type || "").trim();
    if (!eventType) {
        return { matched: false };
    }

    if (observable === "contact") {
        if (eventType === "sensorOpened") {
            return { matched: true, value: true };
        }
        if (eventType === "sensorClosed") {
            return { matched: true, value: false };
        }
        return { matched: false };
    }

    const definition = SENSOR_OBSERVABLE_DEFINITIONS.find((entry) => entry.id === observable);
    if (!definition || !definition.eventTypes.includes(eventType)) {
        return { matched: false };
    }

    if (definition.occurrence) {
        return {
            matched: true,
            value: true
        };
    }

    return {
        matched: true,
        value: event.end === null || event.end === undefined
    };
}

function resolveCameraObservableEventValue(event, observable, observableScopeId) {
    if (!event || typeof event !== "object") {
        return { matched: false };
    }

    const eventType = String(event.type || "").trim();
    const definition = getObservableDefinitions("camera").find((entry) => entry.id === observable);
    if (!definition || !definition.eventTypes.includes(eventType)) {
        return { matched: false };
    }

    if (observable === "digitalInput") {
        const inputState = String(firstDefinedValue(event, ["metadata.inputState.text", "metadata.inputState.value"]) || "").trim();
        return {
            matched: inputState === "circuitClosed" || inputState === "circuitOpen",
            eventTypeMatched: true,
            value: inputState === "circuitClosed"
        };
    }

    if (observable === "licensePlate") {
        const plates = extractLicensePlates(event);
        return {
            matched: plates.length > 0,
            eventTypeMatched: true,
            value: plates.length ? plates[0].text : undefined,
            plates
        };
    }

    if (definition.occurrence) {
        return {
            matched: true,
            eventTypeMatched: true,
            value: true
        };
    }

    const scopeDefinition = CAMERA_OBSERVABLE_SCOPE_DEFINITIONS[String(observable || "").trim()];
    if (scopeDefinition) {
        const configuredScopeId = normalizeScopeIdentifier(observableScopeId);
        if (configuredScopeId) {
            const eventScopeIds = extractObservableScopeIds(event, scopeDefinition.kind);
            if (eventScopeIds.size === 0 || !eventScopeIds.has(configuredScopeId)) {
                return {
                    matched: false,
                    eventTypeMatched: true,
                    scopeMatched: false
                };
            }
        }
    }

    return {
        matched: true,
        eventTypeMatched: true,
        value: event.end === null || event.end === undefined
    };
}

function resolveLightObservableEventValue(event, observable) {
    if (!event || typeof event !== "object") {
        return { matched: false };
    }

    const eventType = String(event.type || "").trim();
    if (observable === "motion" && eventType === "lightMotion") {
        return {
            matched: true,
            value: event.end === null || event.end === undefined
        };
    }

    return { matched: false };
}

function resolveFobObservableEventValue(event, observable) {
    if (!event || typeof event !== "object") {
        return { matched: false };
    }

    const eventType = String(event.type || "").trim();
    if (eventType !== "sensorButtonPressed") {
        return { matched: false };
    }

    const button = String(firstDefinedValue(event, [
        "metadata.button.text",
        "metadata.button.value",
        "metadata.button.name",
        "button"
    ]) || "").trim().toLowerCase();
    const selectedButton = String(observable || "").trim().toLowerCase();

    if (!button || !selectedButton || button !== selectedButton) {
        return {
            matched: false,
            eventTypeMatched: true
        };
    }

    return {
        matched: true,
        eventTypeMatched: true,
        value: true
    };
}

function resolveRelayObservableEventValue(event, observable) {
    if (!event || typeof event !== "object" || observable !== "inputChanged" || event.type !== "relayInputChanged") {
        return { matched: false };
    }

    const inputState = String(firstDefinedValue(event, [
        "metadata.inputState.text",
        "metadata.inputState.value",
        "inputState"
    ]) || "").trim();

    return {
        matched: true,
        eventTypeMatched: true,
        value: inputState === "circuitClosed"
    };
}

function resolveAlarmHubObservableEventValue(event, observable) {
    if (!event || typeof event !== "object") {
        return { matched: false };
    }

    const eventType = String(event.type || "").trim();
    if (observable === "entry") {
        if (eventType === "alarmHubEntryOpened") {
            return { matched: true, eventTypeMatched: true, value: true };
        }
        if (eventType === "alarmHubEntryClosed") {
            return { matched: true, eventTypeMatched: true, value: false };
        }
        return { matched: false };
    }

    if (observable === "deviceTamper") {
        if (eventType !== "alarmHubDeviceTamper") {
            return { matched: false };
        }
        const status = String(firstDefinedValue(event, ["metadata.status.text", "metadata.status.value"]) || "").trim();
        return {
            matched: status === "tampered" || status === "restored",
            eventTypeMatched: true,
            value: status === "tampered"
        };
    }

    const definition = ALARM_HUB_OBSERVABLE_DEFINITIONS.find((entry) => entry.id === observable);
    if (!definition || !definition.eventTypes.includes(eventType)) {
        return { matched: false };
    }

    return {
        matched: true,
        eventTypeMatched: true,
        value: definition.occurrence === true || event.end === null || event.end === undefined
    };
}

function normalizeBooleanState(value, fallbackValue) {
    if (typeof value === "boolean") {
        return value;
    }
    if (typeof value === "number") {
        return value > 0;
    }
    if (typeof value === "string") {
        const normalized = value.trim().toLowerCase();
        if (["true", "on", "open", "opened", "active", "detected", "alarm", "running", "low", "critical"].includes(normalized)) {
            return true;
        }
        if (["false", "off", "closed", "inactive", "normal", "ok"].includes(normalized)) {
            return false;
        }
    }

    return fallbackValue;
}

function normalizeNumericState(value, fallbackValue) {
    if (typeof value === "number") {
        return Number.isFinite(value)
            ? value
            : fallbackValue;
    }

    if (typeof value === "string") {
        const normalized = value.trim().replace(",", ".");
        const match = normalized.match(/-?\d+(\.\d+)?/);
        if (match) {
            const parsed = Number.parseFloat(match[0]);
            if (Number.isFinite(parsed)) {
                return parsed;
            }
        }
        return fallbackValue;
    }

    if (value && typeof value === "object" && !Array.isArray(value)) {
        const nested = firstDefinedValue(value, [
            "value",
            "current",
            "reading",
            "level",
            "amount",
            "percent",
            "percentage"
        ]);
        if (nested !== undefined) {
            return normalizeNumericState(nested, fallbackValue);
        }
    }

    return fallbackValue;
}

async function buildCameraObservableScopeField(context, selectedObservable, capabilityConfig) {
    const scopeDefinition = CAMERA_OBSERVABLE_SCOPE_DEFINITIONS[String(selectedObservable || "").trim()];
    if (!scopeDefinition) {
        return null;
    }

    let camera = context && context.device && typeof context.device === "object" && !Array.isArray(context.device)
        ? context.device
        : null;

    if (!camera && context && context.deviceId && typeof context.fetchDevice === "function") {
        camera = await context.fetchDevice("camera", context.deviceId);
    }

    const discoveredOptions = collectCameraObservableScopeOptions(camera, scopeDefinition.kind);
    const options = [{
        value: "",
        label: scopeDefinition.allLabel
    }].concat(discoveredOptions);
    const selectedScope = resolveSelectedObservableScope(options, capabilityConfig[OBSERVABLE_SCOPE_FIELD_ID]);

    return {
        id: OBSERVABLE_SCOPE_FIELD_ID,
        label: scopeDefinition.label,
        type: "select",
        options,
        defaultValue: selectedScope,
        helpText: discoveredOptions.length > 0
            ? `Optional filter: emit only ${scopeDefinition.kind} events for the selected ${scopeDefinition.kind}.`
            : `No ${scopeDefinition.kind} list was discovered for this camera. Events are emitted for all ${scopeDefinition.kind}s.`
    };
}

function resolveSelectedObservableScope(options, configuredScope) {
    const normalized = normalizeScopeIdentifier(configuredScope);
    if (!normalized) {
        return "";
    }

    return Array.isArray(options) && options.some((option) => String(option.value) === normalized)
        ? normalized
        : "";
}

function collectCameraObservableScopeOptions(camera, scopeKind) {
    if (!camera || typeof camera !== "object" || Array.isArray(camera)) {
        return [];
    }

    const branchPattern = scopeKind === "line"
        ? /(line|lines|smart.?detect.?line)/i
        : /(zone|zones|smart.?detect.?zone|loiter)/i;
    const options = [];
    const visited = new Set();

    function addOption(idValue, labelValue) {
        const id = normalizeScopeIdentifier(idValue);
        if (!id) {
            return;
        }

        options.push({
            value: id,
            label: resolveScopeOptionLabel(scopeKind, id, labelValue)
        });
    }

    function collectFromCandidate(candidate) {
        if (candidate === undefined || candidate === null) {
            return;
        }

        if (typeof candidate === "string" || typeof candidate === "number") {
            addOption(candidate, "");
            return;
        }

        if (Array.isArray(candidate)) {
            candidate.forEach((entry) => {
                if (entry && typeof entry === "object") {
                    const scopeId = firstDefinedValue(entry, scopeKind === "line"
                        ? ["lineId", "lineID", "line_id", "id", "index"]
                        : ["zoneId", "zoneID", "zone_id", "id", "index"]);
                    const scopeName = firstDefinedValue(entry, ["name", "displayName", "label", "title"]);
                    if (scopeId !== undefined && scopeId !== null && String(scopeId).trim() !== "") {
                        addOption(scopeId, scopeName);
                    }
                } else {
                    addOption(entry, "");
                }
            });
            return;
        }

        if (typeof candidate === "object") {
            const directId = firstDefinedValue(candidate, scopeKind === "line"
                ? ["lineId", "lineID", "line_id", "id"]
                : ["zoneId", "zoneID", "zone_id", "id"]);
            if (directId !== undefined && directId !== null && String(directId).trim() !== "") {
                addOption(directId, firstDefinedValue(candidate, ["name", "displayName", "label", "title"]));
            }

            Object.entries(candidate).forEach(([key, value]) => {
                if (/^-?\d+$/.test(String(key || ""))) {
                    addOption(key, value && typeof value === "object"
                        ? firstDefinedValue(value, ["name", "displayName", "label", "title"])
                        : "");
                    if (value && typeof value === "object") {
                        const keyedId = firstDefinedValue(value, scopeKind === "line"
                            ? ["lineId", "lineID", "line_id", "id"]
                            : ["zoneId", "zoneID", "zone_id", "id"]);
                        if (keyedId !== undefined && keyedId !== null && String(keyedId).trim() !== "") {
                            addOption(keyedId, firstDefinedValue(value, ["name", "displayName", "label", "title"]));
                        }
                    }
                }
            });
        }
    }

    function walk(current, depth) {
        if (!current || typeof current !== "object" || visited.has(current) || depth > 8) {
            return;
        }
        visited.add(current);

        Object.entries(current).forEach(([key, value]) => {
            if (branchPattern.test(String(key || ""))) {
                collectFromCandidate(value);
            }
            walk(value, depth + 1);
        });
    }

    walk(camera, 0);

    return deduplicateOptions(options).sort((left, right) => left.label.localeCompare(right.label));
}

function resolveScopeOptionLabel(scopeKind, id, labelValue) {
    const explicitLabel = String(labelValue || "").trim();
    if (explicitLabel) {
        return explicitLabel;
    }

    return scopeKind === "line"
        ? `Line ${id}`
        : `Zone ${id}`;
}

function normalizeScopeIdentifier(value) {
    if (value === undefined || value === null) {
        return "";
    }
    const normalized = String(value).trim();
    return normalized;
}

function extractObservableScopeIds(value, scopeKind) {
    const ids = new Set();
    const visited = new Set();
    const keyPattern = scopeKind === "line"
        ? /(lineIds?|smart.?detect.?lineIds?)/i
        : /(zoneIds?|smart.?detect.?zoneIds?|loiterZoneIds?)/i;

    function addIdentifier(entry) {
        const normalized = normalizeScopeIdentifier(entry);
        if (normalized) {
            ids.add(normalized);
        }
    }

    function collectIdentifiers(candidate) {
        if (candidate === undefined || candidate === null) {
            return;
        }

        if (typeof candidate === "string" || typeof candidate === "number") {
            addIdentifier(candidate);
            return;
        }

        if (Array.isArray(candidate)) {
            candidate.forEach((entry) => {
                if (entry && typeof entry === "object") {
                    const objectId = firstDefinedValue(entry, scopeKind === "line"
                        ? ["lineId", "lineID", "line_id", "id"]
                        : ["zoneId", "zoneID", "zone_id", "id"]);
                    if (objectId !== undefined) {
                        addIdentifier(objectId);
                    }
                } else {
                    addIdentifier(entry);
                }
            });
            return;
        }

        if (typeof candidate === "object") {
            const objectId = firstDefinedValue(candidate, scopeKind === "line"
                ? ["lineId", "lineID", "line_id", "id"]
                : ["zoneId", "zoneID", "zone_id", "id"]);
            if (objectId !== undefined) {
                addIdentifier(objectId);
            }
        }
    }

    function walk(current, depth) {
        if (!current || typeof current !== "object" || visited.has(current) || depth > 8) {
            return;
        }
        visited.add(current);

        Object.entries(current).forEach(([key, nestedValue]) => {
            if (keyPattern.test(String(key || ""))) {
                collectIdentifiers(nestedValue);
            }
            walk(nestedValue, depth + 1);
        });
    }

    walk(value, 0);

    return ids;
}

function firstDefinedValue(value, paths) {
    for (const path of paths) {
        const current = getValueAtPath(value, path);
        if (current !== undefined) {
            return current;
        }
    }
    return undefined;
}

function extractPtzPresetOptions(camera) {
    const optionsByValue = new Map();
    const visited = new Set();

    function addOption(slotValue, labelValue) {
        const value = slotValue === undefined || slotValue === null ? "" : String(slotValue).trim();
        if (!value || !/^-?\d+$/.test(value)) {
            return;
        }

        if (!optionsByValue.has(value)) {
            optionsByValue.set(value, {
                value,
                label: String(labelValue || `Preset ${value}`).trim() || `Preset ${value}`
            });
        }
    }

    function walk(value, pathSegments) {
        if (!value || typeof value !== "object" || visited.has(value)) {
            return;
        }
        visited.add(value);

        const inPresetBranch = pathSegments.some((segment) => /preset/i.test(segment));

        if (Array.isArray(value)) {
            if (inPresetBranch) {
                value.forEach((entry) => {
                    const slot = getPresetSlot(entry);
                    if (slot !== null) {
                        addOption(slot, getPresetLabel(entry, slot));
                    }
                });
            }

            value.forEach((entry, index) => {
                walk(entry, pathSegments.concat(String(index)));
            });
            return;
        }

        if (inPresetBranch) {
            Object.entries(value).forEach(([key, entry]) => {
                if (/^-?\d+$/.test(String(key))) {
                    addOption(key, getPresetLabel(entry, key));
                }

                const slot = getPresetSlot(entry);
                if (slot !== null) {
                    addOption(slot, getPresetLabel(entry, slot));
                }
            });
        }

        Object.entries(value).forEach(([key, entry]) => {
            walk(entry, pathSegments.concat(key));
        });
    }

    walk(camera, []);

    return Array.from(optionsByValue.values()).sort((left, right) => Number(left.value) - Number(right.value));
}

function getPresetSlot(entry) {
    if (!entry || typeof entry !== "object") {
        return null;
    }

    const candidateKeys = ["slot", "presetSlot", "slotId", "presetIndex", "index"];
    for (const key of candidateKeys) {
        if (entry[key] !== undefined && entry[key] !== null && String(entry[key]).trim() !== "") {
            return entry[key];
        }
    }

    return null;
}

function getPresetLabel(entry, fallbackValue) {
    if (!entry || typeof entry !== "object") {
        return `Preset ${fallbackValue}`;
    }

    const candidateKeys = ["name", "displayName", "label", "presetName"];
    for (const key of candidateKeys) {
        if (entry[key] !== undefined && entry[key] !== null && String(entry[key]).trim() !== "") {
            return entry[key];
        }
    }

    return `Preset ${fallbackValue}`;
}

function hasNestedKeyMatching(value, pattern, maxDepth) {
    const visited = new Set();

    function walk(current, depth) {
        if (!current || typeof current !== "object" || visited.has(current) || depth > maxDepth) {
            return false;
        }
        visited.add(current);

        return Object.entries(current).some(([key, nestedValue]) => {
            if (pattern.test(String(key || ""))) {
                return true;
            }

            return walk(nestedValue, depth + 1);
        });
    }

    return walk(value, 0);
}

function normalizeObject(value) {
    return value && typeof value === "object" && !Array.isArray(value)
        ? value
        : {};
}

module.exports = {
    getDeviceTypes,
    getDeviceTypeDefinition,
    getCapabilitiesForType,
    getCapabilityDefinition,
    buildDevicePath,
    buildCapabilityRequest,
    composeCapabilityExecution,
    getCapabilityOptions,
    getObservableOptions,
    resolveObservableState,
    resolveObservableEventValue,
    normalizeDeviceCollection,
    summarizeDevice
};
