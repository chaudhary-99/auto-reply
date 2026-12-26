// The console's username and password, chosen on the Setup page (step 1). It is AutoReply's own login, never the
// Instagram one. Stored in the D1 `settings` table as `console_login`: the username and a salted hash, never the password.

import { getSetting, setSetting } from "./db";
import { hmacHex } from "./meta";
import type { Env } from "./setter";

export interface Login {
  user: string;
  salt: string;
  hash: string;
  iter: number;
  rev: string; // new with every password: sessions are signed with it (src/session.ts), so a new password signs the others out
}

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const random = (n: number) => hex(crypto.getRandomValues(new Uint8Array(n)));

// PBKDF2 over the password mixed with CONSOLE_KEY, which lives only in the Worker's secrets: a copy of the database
// alone can't be used to guess passwords. That is why the rounds can stay low enough for Cloudflare's free plan (10 ms).
const ITER = 10_000;
async function hashOf(env: Pick<Env, "CONSOLE_KEY">, password: string, salt: string, iter: number): Promise<string> {
  const mixed = new TextEncoder().encode(await hmacHex(`${env.CONSOLE_KEY}:password`, password.normalize("NFKC")));
  const key = await crypto.subtle.importKey("raw", mixed, "PBKDF2", false, ["deriveBits"]);
  return hex(new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations: iter }, key, 256)));
}

export function parseLogin(v: string | null | undefined): Login | null {
  try {
    const l = JSON.parse(v ?? "null") as Login | null;
    return l?.user && l.salt && l.hash && l.iter && l.rev ? l : null;
  } catch {
    return null;
  }
}

export const MIN_PASSWORD = 10;
// What's wrong with a username and password someone chose, by form field. An empty password is fine once there is one: it stays.
export function loginErrors(user: string, password: string, repeat: string, has: boolean): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!/^[a-z0-9._@+-]{3,60}$/i.test(user)) errors.login_user = "Use 3 to 60 letters or numbers, without spaces. An email address works too.";
  if (!password && !repeat && has) return errors;
  if (password.length < MIN_PASSWORD) errors.login_pass = `Use at least ${MIN_PASSWORD} characters.`;
  else if (password.length > 200) errors.login_pass = "Use up to 200 characters.";
  else if (password.toLowerCase() === user.toLowerCase()) errors.login_pass = "The password can't be the same as the username.";
  else if (password !== repeat) errors.login_pass2 = "The two passwords aren't the same.";
  return errors;
}

// Saves the login; an empty password keeps the one there is. Returns the new `rev`, or null when the password stayed.
export async function saveLogin(env: Env, user: string, password: string): Promise<string | null> {
  const old = parseLogin(await getSetting(env.DB, "console_login"));
  if (!password) {
    if (old) await setSetting(env.DB, "console_login", JSON.stringify({ ...old, user }));
    return null;
  }
  if (!env.CONSOLE_KEY) throw new Error("CONSOLE_KEY is missing");
  const salt = random(16);
  const next: Login = { user, salt, hash: await hashOf(env, password, salt, ITER), iter: ITER, rev: random(8) };
  await setSetting(env.DB, "console_login", JSON.stringify(next));
  return next.rev;
}

// ---------- Logging in ----------

const WINDOW_MS = 15 * 60_000;
const PER_ADDRESS = 8;
const EVERYONE = 200;

// One home or office: an IPv4 address, or the first half of an IPv6 one (each connection gets that many of its own).
export function network(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [a, b] = ip.toLowerCase().split("::");
  const left = a ? a.split(":") : [];
  const right = b ? b.split(":") : [];
  const all = b === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return all.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, "")).join(":");
}

// Counts the try before the password is looked at, in one statement each, so many at once can't slip past the limit.
async function mayTry(env: Env, ip: string, now: number): Promise<string | null> {
  const slot = `login_try:${Math.floor(now / WINDOW_MS)}:`;
  const mine = slot + (await hmacHex(`${env.CONSOLE_KEY}:address`, network(ip))).slice(0, 20);
  const count = async (key: string) =>
    Number((await env.DB.prepare(`INSERT INTO settings (key, value) VALUES (?1, '1') ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(settings.value AS INTEGER) + 1 AS TEXT) RETURNING value`).bind(key).first<{ value: string }>())?.value ?? 1);
  const n = await count(mine);
  if (n > PER_ADDRESS) return null;
  const all = await count(`${slot}all`);
  if (all === 1) await env.DB.prepare(`DELETE FROM settings WHERE key >= 'login_try:' AND key < 'login_try;' AND substr(key, 1, ?2) != ?1`).bind(slot, slot.length).run();
  return all > EVERYONE ? null : mine;
}

export async function tryLogin(env: Env, user: string, password: string, ip: string, now: number): Promise<"ok" | "wrong" | "wait"> {
  const mine = await mayTry(env, ip, now);
  if (!mine) return "wait";
  const l = parseLogin(await getSetting(env.DB, "console_login"));
  if (!l || !env.CONSOLE_KEY || password.length > 200) return "wrong";
  const got = await hashOf(env, password, l.salt, l.iter); // also for a wrong username, so the answer takes as long
  let diff = user.trim().toLowerCase() === l.user.toLowerCase() ? 0 : 1;
  for (let i = 0; i < l.hash.length; i++) diff |= l.hash.charCodeAt(i) ^ got.charCodeAt(i);
  if (diff !== 0) return "wrong";
  await env.DB.prepare(`DELETE FROM settings WHERE key = ?1`).bind(mine).run();
  return "ok";
}
