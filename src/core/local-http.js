import { request } from "node:http";

// Upper bound for one script node request: 16 steps x 3600 s (schema maximums) plus margin.
export const SCRIPT_REQUEST_BUDGET_MS = 16 * 3600 * 1000 + 120_000;

// POST over node:http so a long-running script is not cut by fetch's 300 s headers timeout. Returns { status, json }.
export function postLong(url, { headers = {}, body, timeoutMs = SCRIPT_REQUEST_BUDGET_MS } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const outgoing = request(url, { method: "POST", headers: { ...headers, ...(payload === undefined ? {} : { "content-length": Buffer.byteLength(payload) }) } }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        clearTimeout(timer);
        let json;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { json = undefined; }
        resolve({ status: response.statusCode, ok: response.statusCode >= 200 && response.statusCode < 300, json });
      });
      response.on("error", (error) => { clearTimeout(timer); reject(error); });
    });
    const timer = setTimeout(() => outgoing.destroy(Object.assign(new Error("request timed out"), { code: "ETIMEDOUT" })), timeoutMs);
    outgoing.on("error", (error) => { clearTimeout(timer); reject(error); });
    outgoing.end(payload);
  });
}
