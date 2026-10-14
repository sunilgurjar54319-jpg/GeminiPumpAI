const WebSocket = require("ws");
const { heartbeatDevice } = require("./services/deviceService");
const { updateStatus } = require("./services/statusService");
const { getRecoveryState } = require("./services/recoveryService");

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
              console.log(`[WS] Command completed: ${commandId} -> ${deviceId}`);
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
  const ws = deviceConnections.get(deviceId);
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;

  const active = inFlightCommands.get(deviceId);
  if (active) {
    console.log(`[WS] Waiting for command acknowledgement: ${active.commandId}`);
    return true; // This command remains persisted in Appwrite's queue.
  }

  inFlightCommands.set(deviceId, { commandId, ws });
  try {
    ws.send(JSON.stringify({ type: "command", deviceId, command, commandId }));
    console.log(`[WS] Command sent: ${command} -> ${deviceId} | commandId=${commandId}`);
    return true;
  } catch (error) {
    if (inFlightCommands.get(deviceId)?.commandId === commandId) {
      inFlightCommands.delete(deviceId);
    }
    console.error(`[WS] Send failed: ${deviceId} | ${error.message}`);
    return false;
  }
}

module.exports = {
  setupWebSocket,
  sendCommandToDevice
};
