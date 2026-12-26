// Log in with Instagram: the console's sign-in is the same Instagram business login the app already uses. Only the
// account this setter runs (src/owner.ts) gets in; the reward is a signed 90-day cookie. The
// other ways in: the username and password chosen in Setup (src/login.ts), and a one-time sign-in link, made by
// `npm run open` or, for a phone, on My Profile.

import * as db from "./db";
import { graph, hmacHex } from "./meta";
import { owner, setupDone } from "./owner";
import type { Env } from "./setter";
import { FAVICON, LOGO } from "./theme";

const COOKIE = "dms_session";
const TTL_S = 90 * 24 * 60 * 60;

const signKey = (env: Env) => env.SESSION_KEY || env.META_APP_SECRET;
const sign = (env: Env, exp: number) => hmacHex(`${signKey(env)}:session`, `owner:${exp}${env.SESSION_REV ? `:${env.SESSION_REV}` : ""}`);

export async function sessionCookie(env: Env, now: number): Promise<string> {
  const exp = Math.floor(now / 1000) + TTL_S;
  return `${COOKIE}=${exp}.${await sign(env, exp)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${TTL_S}`;
}

// ---------- Sign-in links ----------
// `<ms>.<signature>`, signed with CONSOLE_KEY (scripts/link.mjs makes the same one on the owner's computer). Good for 10
// minutes and one use: the newest one used is remembered, and only a newer one works after it.
const LINK_MS = 10 * 60_000;
const linkSig = (env: Env, at: number) => hmacHex(`${env.CONSOLE_KEY}:link`, `signin:${at}`);
export const linkToken = async (env: Env, now: number): Promise<string> => `${now}.${await linkSig(env, now)}`;

export async function takeLink(env: Env, token: string, now: number): Promise<boolean> {
  const m = token.match(/^(\d{13})\.([0-9a-f]{64})$/);
  if (!m || !env.CONSOLE_KEY) return false;
  const at = Number(m[1]);
  if (Math.abs(now - at) > LINK_MS) return false; // either way, so a computer clock that's a little off still works
  const expected = await linkSig(env, at);
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ m[2].charCodeAt(i);
  if (diff !== 0) return false;
  // One statement, so two uses at the same moment can't both win.
  const r = await env.DB.prepare(
    `INSERT INTO settings (key, value) VALUES ('signin_link_at', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE CAST(settings.value AS INTEGER) < CAST(excluded.value AS INTEGER) RETURNING value`,
  ).bind(String(at)).all();
  return r.results.length === 1;
}

export const clearCookie = `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

export async function hasSession(req: Request, env: Env, now = Date.now()): Promise<boolean> {
  const m = (req.headers.get("Cookie") ?? "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=(\\d+)\\.([0-9a-f]{64})`));
  if (!m || !signKey(env) || Number(m[1]) * 1000 < now) return false;
  const expected = await sign(env, Number(m[1]));
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ m[2].charCodeAt(i);
  return diff === 0;
}

// The account this setter runs, as Instagram ids it (17841...). Cached by the sync; asked from the live token otherwise.
export async function ownerId(env: Env): Promise<string | null> {
  const cached = await db.getSetting(env.DB, "ig_account_id");
  if (cached) return cached;
  const token = await db.getSetting(env.DB, "ig_token");
  if (!token) return null;
  const me = await graph<{ user_id: string }>(`/me?fields=user_id`, { headers: { Authorization: `Bearer ${token}` } });
  await db.setSetting(env.DB, "ig_account_id", me.user_id);
  return me.user_id;
}

// On an iPhone, Instagram's app claims instagram.com/consent/ (its "Allow" screen), so the Instagram button bounces
// into the app mid-sign-in. Phones use the username and password, or a link made on My Profile.
export const isPhone = (req: Request | null) => /iPhone|iPad|iPod|Android/i.test(req?.headers.get("User-Agent") ?? "");

export function loginPage(error: string | null = null, req: Request | null = null, status = error ? 403 : 200): Response {
  const phone = isPhone(req);
  const o = owner();
  // Before the Meta app exists the Instagram button could only fail: a new install signs in with the link setup opens.
  const first = !o.metaReady;
  const ig = `<a class="btn" href="/auth/login">Log in with Instagram</a>`;
  const open = `In Terminal, go to your AutoReply folder and run <code>npm run open</code>. It opens this console, signed in.`;
  const form = `<form method="post" action="/login" class="pw"><input name="username" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="60" placeholder="Username" aria-label="Username" required>
<input type="password" name="password" autocomplete="current-password" maxlength="200" placeholder="Password" aria-label="Password" required><button>Log in</button></form>`;
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Log in · AutoReply</title>${FAVICON}
<style>
:root{--bg:#fff;--ink:#000;--mut:#737373;--line:#dbdbdb}
@media (prefers-color-scheme:dark){:root{--bg:#000;--ink:#f5f5f5;--mut:#a8a8a8;--line:#262626}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font:14px/18px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
main{width:min(350px,calc(100vw - 32px));text-align:center;padding:40px 0}
.logo{width:56px;height:56px;margin:0 auto 18px;display:grid;place-items:center;font:52px/1 "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif}
h1{font-size:22px;line-height:28px;margin:0 0 6px}p{color:var(--mut);margin:0 0 28px}
a.btn{display:flex;align-items:center;justify-content:center;gap:10px;height:44px;border-radius:10px;background:#0095f6;color:#fff;font-weight:600;text-decoration:none}
a.btn:hover{background:#1877f2}.err{color:#ed4956;margin:0 0 18px}.alt{display:block;margin-top:22px;color:var(--mut);font-size:12px;text-decoration:none}
.pw{display:grid;gap:8px}.pw input,.pw button{box-sizing:border-box;width:100%;height:44px;border-radius:10px;font:inherit;font-size:16px}
.pw input{border:1px solid var(--line);background:transparent;color:var(--ink);padding:0 14px}.pw button{border:0;background:#0095f6;color:#fff;font-weight:600;cursor:pointer}.pw button:hover{background:#1877f2}
.or{color:var(--mut);font-size:12px;margin:14px 0}
.hint code{font:12px ui-monospace,Menlo,monospace;color:var(--ink)}
.hint{color:var(--mut);font-size:12px;margin:10px 0 0}
</style></head><body><main>
<div class="logo" aria-hidden="true">${LOGO}</div>
<h1>AutoReply</h1><p>${o.login ? "Log in to your console." : first ? "Open your console from your computer." : phone ? "Sign in on this phone with a link." : "Log in with the Instagram account AutoReply runs on."}</p>
${error ? `<p class="err">${error.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)}</p>` : ""}
${o.login ? `${form}${first || phone ? "" : `<div class="ig"><div class="or">or</div>${ig}</div>`}<p class="hint">Forgot your password? ${open} Then choose a new one on the Setup page.</p>` : first ? `<p class="hint">${open}</p>` : phone ? `<p class="hint">On your computer, open the console, then <b>My Profile</b> and <b>Sign in on your phone</b>. Open the link it makes on this phone.</p>` : `<div class="ig">${ig}</div><p class="hint">Button not working? ${open}</p>`}
${error && !setupDone(o) && !o.login ? `<a class="alt" href="/admin/setup">Back to setup</a>` : ""}
</main><script>/* A sign-in link: hand its one-time code over, and take it out of the address bar first */
function take(){var m=location.hash.match(/^#k=([0-9.a-f]+)$/);if(!m)return;history.replaceState(null,"","/login");
var f=document.createElement("form");f.method="post";f.action="/login";var i=document.createElement("input");i.type="hidden";i.name="link";i.value=m[1];f.appendChild(i);document.body.appendChild(f);f.submit()}
take();addEventListener("hashchange",take); // the link opened in a tab already showing this page
/* iPads and "desktop site" phones look like a Mac to the server: drop the Instagram button on touch screens */
if (navigator.maxTouchPoints > 1) document.querySelectorAll(".ig").forEach((e) => e.remove());</script></body></html>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );
}
