const WebSocket = require("ws");
const {
  heartbeatDevice,
  registerDevice,
  getDevice,
  updateDeviceName,
  deleteDevice,
  listDevices
} = require("./services/deviceService");
const { updateStatus, getStatus } = require("./services/statusService");
const { getRecoveryState } = require("./services/recoveryService");
const { Client, Account, Query } = require("node-appwrite");
const databases = require("./config/appwrite");
const { sendCommand } = require("./services/commandService");
const { getHistory, clearHistory } = require("./services/historyService");

const deviceConnections = new Map();
const inFlightCommands = new Map();

function setupWebSocket(server) {
  const wss = new WebSocket.Server({ server });

  // Detect dead ESP32 WebSocket connections without Appwrite polling.
  const heartbeatInterval = setInterval(() => {
    wss.clients.forEach((ws) => {
      if (ws.isAlive === false) {
        console.log("[WS] Dead connection detected - terminating");
        ws.terminate();
        return;
      }

      ws.isAlive = false;
      ws.ping();
    });
  }, 30000);

  wss.on("close", () => {
    clearInterval(heartbeatInterval);
  });

  wss.on("connection", (ws) => {
    ws.isAlive = true;

    ws.on("pong", () => {
      ws.isAlive = true;
    });
    console.log("[WS] ESP32 connected");

    ws.send(JSON.stringify({
      type: "connected",
      message: "Gemini Pump AI WebSocket connected"
    }));

    ws.on("message", (data) => {
      try {
        const message = JSON.parse(data.toString());

        if (message.action === "clientAuth") {
          (async () => {
            try {
              const token = String(message.token || "").trim();
              if (!token) throw new Error("Authentication token missing");

              const client = new Client()
                .setEndpoint(process.env.APPWRITE_ENDPOINT)
                .setProject(process.env.APPWRITE_PROJECT_ID)
                .setJWT(token);

              const account = new Account(client);
              const user = await account.get();

              ws.clientUserId = user.$id;
              ws.clientAuthenticated = true;

              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({
                  type: "clientAuthenticated",
                  userId: user.$id
                }));
              }

              console.log("[WS] App client authenticated:", user.$id);
            } catch (error) {
              console.error("[WS] App authentication failed:", error.message);
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({
                  type: "clientAuthError",
                  error: "Invalid or expired authentication"
                }));
                ws.close(4401, "Authentication failed");
              }
            }
          })();
          return;
        }

        if (
          [
            "clientGetDevice",
            "clientListDevices",
            "clientRegisterDevice",
            "clientUpdateDeviceName",
            "clientDeleteDevice",
            "clientGetStatus"
          ].includes(message.action)
        ) {
          (async () => {
            const requestId = message.requestId || null;
            const action = message.action;

            try {
              if (!ws.clientAuthenticated || !ws.clientUserId) {
                throw new Error("WebSocket authentication required");
              }

              const databaseId = process.env.APPWRITE_DATABASE_ID;
              const collectionId =
                process.env.APPWRITE_DEVICES_COLLECTION_ID || "devices";

              let result;

              if (action === "clientListDevices") {
                result = {
                  success: true,
                  devices: await listDevices(ws.clientUserId)
                };
              } else if (action === "clientRegisterDevice") {
                const deviceId = String(message.deviceId || "").trim();
                const deviceName = String(message.deviceName || deviceId).trim();

                if (!deviceId) throw new Error("deviceId is required");
                if (!deviceName) throw new Error("deviceName is required");

                const existing = await databases.listDocuments(
                  databaseId,
                  collectionId,
                  [Query.equal("deviceId", deviceId), Query.limit(1)]
                );

                if (existing.documents.length) {
                  throw new Error("Device already exists");
                }

                const device = await registerDevice(
                  deviceId,
                  deviceName,
                  ws.clientUserId
                );
                result = { success: true, device };
              } else {
                const deviceId = String(message.deviceId || "").trim();
                if (!deviceId) throw new Error("Valid deviceId is required");

                const found = await databases.listDocuments(
                  databaseId,
                  collectionId,
                  [Query.equal("deviceId", deviceId), Query.limit(1)]
                );

                const device = found.documents[0];
                if (!device) throw new Error("Device not found");
                if (device.ownerId !== ws.clientUserId) {
                  throw new Error("You do not own this device");
                }

                if (action === "clientGetStatus") {
                  result = await getStatus(deviceId);
                } else if (action === "clientGetDevice") {
                  const d = await getDevice(deviceId);
                  result = {
                    success: true,
                    deviceId: d.deviceId,
                    deviceName: d.deviceName || d.deviceId,
                    deviceType: d.deviceType || "GENERIC",
                    sensorEnabled: d.sensorEnabled === true,
                    sensors: {
                      voltage: d.voltageSensor === true,
                      current: d.currentSensor === true,
                      float: d.floatSensor === true,
                      pressure: d.pressureSensor === true,
                      temperature: d.temperatureSensor === true
                    },
                    wifiStatus: d.wifiStatus,
                    lastSeen: d.lastSeen
                  };
                } else if (action === "clientUpdateDeviceName") {
                  const deviceName = String(message.deviceName || "").trim();
                  if (!deviceName) throw new Error("Device name is required");

                  const updated = await updateDeviceName(deviceId, deviceName);
                  result = {
                    success: true,
                    deviceId: updated.deviceId,
                    deviceName: updated.deviceName
                  };
                } else if (action === "clientDeleteDevice") {
                  await deleteDevice(device.$id);
                  result = {
                    success: true,
                    deviceId: device.deviceId,
                    deviceName: device.deviceName
                  };
                }
              }

              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({
                  type: "clientDeviceResult",
                  requestId,
                  action,
                  success: true,
                  result
                }));
              }
            } catch (error) {
              console.error("[WS] Device request failed (" + action + "):", error.message);
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({
                  type: "clientDeviceResult",
                  requestId,
                  action,
                  success: false,
                  error: error.message
                }));
              }
            }
          })();
          return;
        }

        if (message.action === "clientCommand") {
          (async () => {
            const requestId = message.requestId || null;
            try {
              if (!ws.clientAuthenticated || !ws.clientUserId) {
                throw new Error("WebSocket authentication required");
              }

              const deviceId = String(message.deviceId || "").trim();
              const command = String(message.command || "").toUpperCase();

              if (!deviceId || !["ON", "OFF"].includes(command)) {
                throw new Error("Valid deviceId and ON/OFF command are required");
              }

              const result = await databases.listDocuments(
                process.env.APPWRITE_DATABASE_ID,
                process.env.APPWRITE_DEVICES_COLLECTION_ID || "devices",
                [
                  Query.equal("deviceId", deviceId),
                  Query.limit(1)
                ]
              );

              const device = result.documents[0];

              if (!device) throw new Error("Device not found");
              if (!device.ownerId || device.ownerId !== ws.clientUserId) {
                throw new Error("You do not own this device");
              }

              const deviceSocket = deviceConnections.get(deviceId);
              if (!deviceSocket || deviceSocket.readyState !== WebSocket.OPEN) {
                throw new Error("Device offline");
              }

              const commandResult = await sendCommand(deviceId, command);

              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({
                  type: "clientCommandResult",
                  requestId,
                  success: true,
                  deviceId,
                  command,
                  result: commandResult
                }));
              }
            } catch (error) {
              console.error("[WS] App command rejected:", error.message);
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({
                  type: "clientCommandResult",
                  requestId,
                  success: false,
                  error: error.message
                }));
              }
            }
          })();
          return;
        }


        if (
          message.action === "clientGetHistory" ||
          message.action === "clientClearHistory"
        ) {
          (async () => {
            const requestId = message.requestId || null;
            const operation = message.action === "clientGetHistory" ? "get" : "clear";

            try {
              if (!ws.clientAuthenticated || !ws.clientUserId) {
                throw new Error("WebSocket authentication required");
              }

              const deviceId = String(message.deviceId || "").trim();
              if (!deviceId) throw new Error("Valid deviceId is required");

              const deviceResult = await databases.listDocuments(
                process.env.APPWRITE_DATABASE_ID,
                process.env.APPWRITE_DEVICES_COLLECTION_ID || "devices",
                [
                  Query.equal("deviceId", deviceId),
                  Query.limit(1)
                ]
              );

              const device = deviceResult.documents[0];
              if (!device) throw new Error("Device not found");
              if (!device.ownerId || device.ownerId !== ws.clientUserId) {
                throw new Error("You do not own this device");
              }

              const result = operation === "get"
                ? await getHistory(deviceId)
                : await clearHistory(deviceId);

              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({
                  type: "clientHistoryResult",
                  requestId,
                  success: true,
                  operation,
                  deviceId,
                  result
                }));
              }
            } catch (error) {
              console.error("[WS] History request failed:", error.message);
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({
                  type: "clientHistoryResult",
                  requestId,
                  success: false,
                  operation,
                  error: error.message
                }));
              }
            }
          })();
          return;
        }

        if (message.action === "heartbeat") {
          // WebSocket library heartbeat already keeps the connection alive.
          // Do NOT write heartbeat data to Appwrite on every interval.
          return;
        }

        if (message.action === "recoveryComplete") {
          const deviceId = message.deviceId;
          const status = String(message.status || "").toUpperCase();

          if (!deviceId || (status !== "ON" && status !== "OFF")) {
            console.error("[WS] Invalid recoveryComplete message");
            return;
          }

          if (deviceConnections.get(deviceId) !== ws) {
            console.error(`[WS] Unauthorized recoveryComplete: ${deviceId}`);
            return;
          }

          updateStatus(deviceId, status)
            .then(() => {
              console.log(
                `[WS] Recovery completed: ${deviceId} -> ${status}`
              );
            })
            .catch((error) => {
              console.error(
                `[WS] Recovery status failed: ${deviceId} | ${error.message}`
              );
            });

          return;
        }

        if (message.action === "commandComplete") {
          const deviceId = message.deviceId;
          const commandId = message.commandId;

          if (!deviceId || !commandId) {
            console.error("[WS] Invalid commandComplete message");
            return;
          }

          if (deviceConnections.get(deviceId) !== ws) {
            console.error(`[WS] Unauthorized commandComplete: ${deviceId}`);
            return;
          }

          const { completeCommand } = require("./services/commandService");

          completeCommand(commandId)
            .then(async () => {
              console.log(
                `[WS FLOW] ESP32 ACK RECEIVED | device=${deviceId}` +
                ` | commandId=${commandId}`
              );
              const active = inFlightCommands.get(deviceId);
              if (active && active.commandId === commandId && active.ws === ws) {
                inFlightCommands.delete(deviceId);
              }
              const { dispatchNextPendingCommand } = require("./services/commandService");
              await dispatchNextPendingCommand(deviceId);
            })
            .catch((error) => {
              console.error(
                `[WS] Command completion failed: ${commandId} | ${error.message}`
              );
            });

          return;
        }

        if (message.action === "register") {
          const devices = Array.isArray(message.devices)
            ? message.devices
            : message.deviceId
              ? [message.deviceId]
              : [];

          for (const deviceId of devices) {
            if (!deviceId) continue;

            if (deviceConnections.get(deviceId) !== ws) {
              inFlightCommands.delete(deviceId);
            }
            deviceConnections.set(deviceId, ws);
            console.log(`[WS] Device registered: ${deviceId}`);

            heartbeatDevice(deviceId, "CONNECTED")
              .then(() => {
                console.log(`[WS] Presence ONLINE: ${deviceId}`);
              })
              .catch((error) => {
                console.error(
                  `[WS] Presence ONLINE failed: ${deviceId} | ${error.message}`
                );
              });

            getRecoveryState(deviceId)
              .then((recovery) => {
                if (ws.readyState !== WebSocket.OPEN) return;

                ws.send(JSON.stringify({
                  type: "recovery",
                  deviceId,
                  command: recovery.command
                }));

                console.log(
                  `[WS] Recovery sent: ${recovery.command} -> ${deviceId}`
                );
              })
              .catch((error) => {
                console.error(
                  `[WS] Recovery failed: ${deviceId} | ${error.message}`
                );
              });
          }

          ws.send(JSON.stringify({
            type: "registered",
            devices
          }));

          return;
        }

        console.log("[WS] Received:", message);
      } catch (error) {
        console.error("[WS] Invalid message:", error.message);
      }
    });

    ws.on("close", () => {
      for (const [deviceId, connection] of deviceConnections.entries()) {
        if (connection === ws) {
          deviceConnections.delete(deviceId);
          const active = inFlightCommands.get(deviceId);
          if (active && active.ws === ws) inFlightCommands.delete(deviceId);
          console.log(`[WS] Device disconnected: ${deviceId}`);

          heartbeatDevice(deviceId, "DISCONNECTED")
            .then(() => {
              console.log(`[WS] Presence OFFLINE: ${deviceId}`);
            })
            .catch((error) => {
              console.error(
                `[WS] Presence OFFLINE failed: ${deviceId} | ${error.message}`
              );
            });
        }
      }

      console.log("[WS] ESP32 disconnected");
    });

    ws.on("error", (error) => {
      console.error("[WS] Error:", error.message);
    });
  });

  console.log("[WS] WebSocket server initialized");
  return wss;
}

function sendCommandToDevice(deviceId, command, commandId) {
  console.log(
    `[WS FLOW] SEND REQUEST | device=${deviceId}` +
    ` | command=${command} | commandId=${commandId}`
  );

  const ws = deviceConnections.get(deviceId);
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    console.warn(
      `[WS FLOW] SEND BLOCKED | device=${deviceId}` +
      ` | command=${command} | reason=${!ws ? "not-connected" : "socket-not-open"}` +
      ` | readyState=${ws ? ws.readyState : "NO_SOCKET"}`
    );
    return false;
  }

  const active = inFlightCommands.get(deviceId);
  if (active) {
    console.log(
      `[WS FLOW] QUEUED WAITING | device=${deviceId}` +
      ` | newCommand=${command} | activeCommandId=${active.commandId}`
    );
    return false; // Still queued; active command must finish first.
  }

  inFlightCommands.set(deviceId, { commandId, ws });
  try {
    ws.send(JSON.stringify({ type: "command", deviceId, command, commandId }));
    console.log(
      `[WS FLOW] SEND SUCCESS | device=${deviceId}` +
      ` | command=${command} | commandId=${commandId}`
    );
    return true;
  } catch (error) {
    if (inFlightCommands.get(deviceId)?.commandId === commandId) {
      inFlightCommands.delete(deviceId);
    }
    console.error(
      `[WS FLOW] SEND ERROR | device=${deviceId}` +
      ` | command=${command} | commandId=${commandId}` +
      ` | error=${error.message}`
    );
    return false;
  }
}

module.exports = {
  setupWebSocket,
  sendCommandToDevice
};
