// A sign-in link for the console: signed with CONSOLE_KEY from .env, good for 10 minutes and for one use
// (src/session.ts checks it). The part after # never leaves the browser, so it isn't in any server's log.
import { createHmac } from "node:crypto";

export function signInLink(url, key, now = Date.now()) {
  return `${url}/login#k=${now}.${createHmac("sha256", `${key}:link`).update(`signin:${now}`).digest("hex")}`;
}
