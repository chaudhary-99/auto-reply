// Who this AutoReply runs for, and the Meta app it uses, as filled in on the console's Setup page (src/setup.ts).
// Stored in the D1 `settings` table: `profile` (JSON) and `meta_app` (JSON, the App secret encrypted). Whatever isn't
// there falls back to src/brand.ts and the Worker's own vars, so an install set up from the terminal works as before.

import * as brand from "./brand";
import { parseLogin } from "./login";
import type { Env } from "./setter";

export interface Profile {
  handle: string; // the Instagram account, no @
  business: string;
  email: string;
  site: string;
}
export interface MetaApp {
  app_id: string;
  config_id: string;
  secret: string; // encrypted (seal below)
}
export interface Owner extends Profile {
  community: string; // what the optional AI sells, as the console names it
  saved: boolean; // the profile was filled in on the Setup page
  metaReady: boolean; // a Meta app is known: the Instagram login can work
  metaFrom: "files" | "console" | null; // where its details come from
  secretLost: boolean; // saved here, but it can't be read any more (INBOUND_SECRET changed): paste it again
  connected: boolean; // an Instagram account is connected
  login: string; // the console's username (src/login.ts); empty = none chosen yet
}

// A value setup hasn't filled in yet still reads REPLACE... (templates/).
const real = (v: string | undefined | null) => (v && !/REPLACE/.test(v) ? v : "");

const blank = (): Owner => ({
  handle: real(brand.IG_HANDLE),
  business: real(brand.BUSINESS),
  email: real(brand.CONTACT_EMAIL),
  site: real(brand.SITE),
  community: real(brand.COMMUNITY),
  saved: false,
  metaReady: false,
  metaFrom: null,
  secretLost: false,
  connected: false,
  login: "",
});

// Read at the start of every request, job and cron run (withOwner). One install has one owner, so requests that share an
// isolate only ever see the same values here.
let current: Owner = blank();
export const owner = (): Owner => current;
export const profileComplete = (o: Owner = current) => Boolean(o.handle && o.business && o.email);
export const setupDone = (o: Owner = current) => profileComplete(o) && o.metaReady && o.connected;

// ---------- The App secret, encrypted at rest ----------
// AES-GCM with a key made from INBOUND_SECRET, which lives only in the Worker's secrets: a copy of the database alone
// doesn't give the App secret away.

const enc = new TextEncoder();
async function keyFrom(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(`autoreply:meta-app:${secret}`));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function seal(env: Pick<Env, "INBOUND_SECRET">, text: string): Promise<string> {
  if (!env.INBOUND_SECRET) throw new Error("INBOUND_SECRET is missing");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await keyFrom(env.INBOUND_SECRET), enc.encode(text));
  return `${b64(iv)}.${b64(new Uint8Array(body))}`;
}
export async function unseal(env: Pick<Env, "INBOUND_SECRET">, sealed: string): Promise<string | null> {
  try {
    const [iv, body] = sealed.split(".");
    if (!env.INBOUND_SECRET || !iv || !body) return null;
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await keyFrom(env.INBOUND_SECRET), unb64(body)));
  } catch {
    return null; // another key, or not something we wrote
  }
}

// ---------- Loading ----------

function parse<T>(v: string | undefined): Partial<T> {
  try {
    return (JSON.parse(v ?? "{}") ?? {}) as Partial<T>;
  } catch {
    return {};
  }
}

// The Env everything else gets: the Worker's own, with the Meta app from the Setup page when the Worker has none.
// A Meta app set up from the terminal (its secret is in the Worker) always wins, so nothing changes under it.
export async function withOwner(env: Env): Promise<Env> {
  const { results } = await env.DB.prepare(`SELECT key, value FROM settings WHERE key IN ('profile', 'meta_app', 'ig_token', 'console_login')`).all<{ key: string; value: string }>();
  const s = new Map(results.map((r) => [r.key, r.value]));
  const p = parse<Profile>(s.get("profile"));
  const login = parseLogin(s.get("console_login"));
  const next: Owner = { ...blank(), saved: s.has("profile"), connected: Boolean(s.get("ig_token")), login: login?.user ?? "" };
  if (next.saved) Object.assign(next, { handle: p.handle || next.handle, business: p.business || next.business, email: p.email || next.email, site: p.site ?? "", community: next.community || p.business || "" });

  const fromFiles = Boolean(env.META_APP_SECRET && real(env.META_IG_APP_ID)) && !env.SESSION_KEY; // SESSION_KEY: this Env already came from here
  const out: Env = { ...env, SESSION_REV: login?.rev ?? "", META_IG_APP_ID: real(env.META_IG_APP_ID), META_LOGIN_CONFIG_ID: real(env.META_LOGIN_CONFIG_ID) };
  // The console's session cookie is signed with the App secret (src/session.ts). Without one in the Worker it's signed
  // with INBOUND_SECRET, so signing in works before the Meta app exists and saving the App secret never logs you out.
  if (!fromFiles) Object.assign(out, { SESSION_KEY: env.INBOUND_SECRET, META_IG_APP_ID: "", META_LOGIN_CONFIG_ID: "", META_APP_SECRET: "" });
  if (fromFiles) {
    next.metaReady = true;
    next.metaFrom = "files";
  } else if (s.has("meta_app")) {
    const m = parse<MetaApp>(s.get("meta_app"));
    const secret = m.secret ? await unseal(env, m.secret) : null;
    next.secretLost = !secret;
    next.metaFrom = "console";
    if (secret && m.app_id && m.config_id) {
      Object.assign(out, { META_IG_APP_ID: m.app_id, META_LOGIN_CONFIG_ID: m.config_id, META_APP_SECRET: secret });
      next.metaReady = true;
    }
  }
  current = next;
  return out;
}
