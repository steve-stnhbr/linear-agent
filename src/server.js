import { createServer } from "node:http";
import { handleLinearEvent } from "./agent.js";
import { loadConfig } from "./config.js";
import { verifyLinearSignature } from "./signature.js";

const config = loadConfig();

const MAX_BODY_BYTES = 1_000_000;
const deliveryCache = new Map();
const DELIVERY_TTL_MS = 15 * 60 * 1000;

function cleanupDeliveries() {
  const now = Date.now();
  for (const [deliveryId, timestamp] of deliveryCache) {
    if (now - timestamp > DELIVERY_TTL_MS) {
      deliveryCache.delete(deliveryId);
    }
  }
}

function trackDelivery(deliveryId) {
  cleanupDeliveries();
  if (!deliveryId) {
    return false;
  }

  if (deliveryCache.has(deliveryId)) {
    return true;
  }

  deliveryCache.set(deliveryId, Date.now());
  return false;
}

function readRawBody(request) {
  return new Promise((resolve, reject) => {
    let totalBytes = 0;
    const chunks = [];

    request.on("data", (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        reject(new Error("Request body too large."));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });

    request.on("error", reject);
    request.on("end", () => {
      resolve(Buffer.concat(chunks));
    });
  });
}

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload));
}

function debugLog(...args) {
  if (config.debug) {
    console.log("[debug]", ...args);
  }
}

function infoLog(...args) {
  console.log("[server]", ...args);
}

const server = createServer(async (request, response) => {
  if (request.method === "GET" && request.url === "/health") {
    sendJson(response, 200, { ok: true });
    return;
  }

  if (request.method !== "POST" || request.url !== "/linear/webhook") {
    sendJson(response, 404, { error: "Not found." });
    return;
  }

  let rawBody;
  try {
    rawBody = await readRawBody(request);
  } catch (error) {
    sendJson(response, 413, { error: error?.message || "Invalid request body." });
    return;
  }

  const signatureHeader = request.headers["linear-signature"];
  const isValid = verifyLinearSignature(rawBody, signatureHeader, config.linearWebhookSecret);
  if (!isValid) {
    sendJson(response, 401, { error: "Invalid webhook signature." });
    return;
  }

  const deliveryId = String(request.headers["linear-delivery"] || "");
  if (trackDelivery(deliveryId)) {
    sendJson(response, 200, { ok: true, duplicate: true });
    return;
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    sendJson(response, 400, { error: "Body must be valid JSON." });
    return;
  }

  infoLog("webhook received", {
    deliveryId,
    type: payload?.type || "",
    action: payload?.action || "",
    issueId: payload?.data?.issueId || "",
    commentId: payload?.data?.id || ""
  });
  debugLog("webhook payload", payload);

  sendJson(response, 200, { ok: true });

  try {
    const result = await handleLinearEvent(config, payload);
    infoLog("webhook processed", {
      deliveryId,
      ignored: Boolean(result?.ignored),
      action: result?.action || "",
      issue: result?.issue || "",
      reason: result?.reason || "",
      error: result?.error || ""
    });
    debugLog("event processed", result);
  } catch (error) {
    console.error("Unhandled event processing error:", error);
  }
});

server.listen(config.port, () => {
  console.log(`Linear agent listening on port ${config.port}`);
});
