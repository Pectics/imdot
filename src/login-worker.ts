import { parentPort, workerData } from "node:worker_threads";
import { safeError } from "./errors.js";
import { authorizeMicrosoft } from "./microsoft.js";

// MSAL owns the browser callback server and doesn't expose a cancellation
// handle. Keep that listener and device polling scoped to this login attempt.
try {
  const login = await authorizeMicrosoft(workerData.clientId, workerData.method);
  parentPort!.postMessage({ login });
} catch (error) {
  parentPort!.postMessage({ error: safeError(error).message });
}
