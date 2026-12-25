import { account } from "./appwrite";

const WS_URL = "wss://geminipumpai.onrender.com";
const JWT_KEY = "geminiPumpJWT";
const JWT_TIME_KEY = "geminiPumpJWTCreatedAt";
const JWT_CACHE_MS = 14 * 60 * 1000;

let socket = null;
let connectionPromise = null;
let requestCounter = 0;

const pendingRequests = new Map();

async function getAppwriteJWT() {
  let jwt = sessionStorage.getItem(JWT_KEY);
  const createdAt = Number(sessionStorage.getItem(JWT_TIME_KEY) || 0);

  if (!jwt || !createdAt || Date.now() - createdAt >= JWT_CACHE_MS) {
    const result = await account.createJWT();
    jwt = result.jwt;

    sessionStorage.setItem(JWT_KEY, jwt);
    sessionStorage.setItem(JWT_TIME_KEY, String(Date.now()));
  }

  return jwt;
}

function rejectPendingRequests(error) {
  for (const [id, request] of pendingRequests.entries()) {
    clearTimeout(request.timeout);
    request.reject(error);
    pendingRequests.delete(id);
  }
}

export function connectPumpWebSocket() {
  if (
    socket &&
    socket.readyState === WebSocket.OPEN &&
    socket.clientAuthenticated
  ) {
    return Promise.resolve(socket);
  }

  if (connectionPromise) return connectionPromise;

  connectionPromise = new Promise(async (resolve, reject) => {
    let settled = false;

    const finish = (error, ws) => {
      if (settled) return;
      settled = true;
      clearTimeout(authTimeout);

      if (error) {
        connectionPromise = null;
        reject(error);
      } else {
        resolve(ws);
      }
    };

    const authTimeout = setTimeout(() => {
      finish(new Error("WebSocket authentication timeout"));
      if (socket) socket.close();
    }, 15000);

    try {
      const jwt = await getAppwriteJWT();
      const ws = new WebSocket(WS_URL);
      socket = ws;

      ws.onopen = () => {
        ws.send(JSON.stringify({
          action: "clientAuth",
          token: jwt
        }));
      };

      ws.onmessage = (event) => {
        let message;

        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }

        if (message.type === "clientAuthenticated") {
          ws.clientAuthenticated = true;
          finish(null, ws);
          return;
        }

        if (message.type === "clientAuthError") {
          finish(new Error(message.error || "WebSocket authentication failed"));
          return;
        }

        if (message.type === "clientDeviceResult") {
          const request = pendingRequests.get(message.requestId);
          if (!request) return;

          clearTimeout(request.timeout);
          pendingRequests.delete(message.requestId);

          if (message.success) {
            request.resolve(message.result);
          } else {
            request.reject(new Error(message.error || "Device request failed"));
          }
          return;
        }

        if (message.type === "clientHistoryResult") {
          const request = pendingRequests.get(message.requestId);
          if (!request) return;

          clearTimeout(request.timeout);
          pendingRequests.delete(message.requestId);

          if (message.success) {
            request.resolve(message.result);
          } else {
            request.reject(new Error(message.error || "History request failed"));
          }
          return;
        }

        if (message.type === "clientCommandResult") {
          const request = pendingRequests.get(message.requestId);
          if (!request) return;

          clearTimeout(request.timeout);
          pendingRequests.delete(message.requestId);

          if (message.success) {
            request.resolve(message.result);
          } else {
            request.reject(new Error(message.error || "Pump command failed"));
          }
        }
      };

      ws.onerror = () => {
        finish(new Error("WebSocket connection failed"));
      };

      ws.onclose = () => {
        ws.clientAuthenticated = false;

        if (socket === ws) socket = null;

        finish(new Error("WebSocket connection closed"));
        connectionPromise = null;

        rejectPendingRequests(new Error("WebSocket disconnected"));
      };

    } catch (error) {
      finish(error);
    }
  });

  return connectionPromise;
}

export async function sendPumpCommand(deviceId, command) {
  if (!deviceId || !["ON", "OFF"].includes(command)) {
    throw new Error("Valid deviceId and ON/OFF command are required");
  }

  const ws = await connectPumpWebSocket();

  if (ws.readyState !== WebSocket.OPEN || !ws.clientAuthenticated) {
    throw new Error("WebSocket is not authenticated");
  }

  const requestId = `${Date.now()}-${++requestCounter}`;

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pendingRequests.delete(requestId);
      reject(new Error("Pump command response timeout"));
    }, 15000);

    pendingRequests.set(requestId, {
      resolve,
      reject,
      timeout
    });

    try {
      ws.send(JSON.stringify({
        action: "clientCommand",
        requestId,
        deviceId,
        command
      }));
    } catch (error) {
      clearTimeout(timeout);
      pendingRequests.delete(requestId);
      reject(error);
    }
  });
}


async function sendHistoryRequest(action, deviceId) {
  if (!deviceId) throw new Error("A valid deviceId is required");

  const ws = await connectPumpWebSocket();

  if (ws.readyState !== WebSocket.OPEN || !ws.clientAuthenticated) {
    throw new Error("WebSocket is not authenticated");
  }

  const requestId = `${Date.now()}-${++requestCounter}`;

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pendingRequests.delete(requestId);
      reject(new Error("History response timeout"));
    }, 15000);

    pendingRequests.set(requestId, { resolve, reject, timeout });

    try {
      ws.send(JSON.stringify({ action, requestId, deviceId }));
    } catch (error) {
      clearTimeout(timeout);
      pendingRequests.delete(requestId);
      reject(error);
    }
  });
}

async function sendDeviceRequest(action, payload = {}) {
  const ws = await connectPumpWebSocket();

  if (ws.readyState !== WebSocket.OPEN || !ws.clientAuthenticated) {
    throw new Error("WebSocket is not authenticated");
  }

  const requestId = `${Date.now()}-${++requestCounter}`;

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pendingRequests.delete(requestId);
      reject(new Error("Device response timeout"));
    }, 15000);

    pendingRequests.set(requestId, { resolve, reject, timeout });

    try {
      ws.send(JSON.stringify({ action, requestId, ...payload }));
    } catch (error) {
      clearTimeout(timeout);
      pendingRequests.delete(requestId);
      reject(error);
    }
  });
}

export function getPumpStatus(deviceId) {
  if (!deviceId) throw new Error("A valid deviceId is required");
  return sendDeviceRequest("clientGetStatus", { deviceId });
}

export function getPumpDevice(deviceId) {
  if (!deviceId) throw new Error("A valid deviceId is required");
  return sendDeviceRequest("clientGetDevice", { deviceId });
}

export async function listPumpDevices() {
  const result = await sendDeviceRequest("clientListDevices");
  return result.devices || [];
}

export function registerPumpDevice(deviceId, deviceName) {
  return sendDeviceRequest("clientRegisterDevice", { deviceId, deviceName });
}

export function updatePumpDeviceName(deviceId, deviceName) {
  return sendDeviceRequest("clientUpdateDeviceName", { deviceId, deviceName });
}

export function deletePumpDevice(deviceId) {
  return sendDeviceRequest("clientDeleteDevice", { deviceId });
}

export function getPumpHistory(deviceId) {
  return sendHistoryRequest("clientGetHistory", deviceId);
}

export function clearPumpHistory(deviceId) {
  return sendHistoryRequest("clientClearHistory", deviceId);
}
