// Setup, in the console: your details (they make your profile), the Meta app, connecting Instagram and a test message.
// `npm run setup` puts AutoReply live on Cloudflare first (a page needs somewhere to run); everything after that is here.
// What's saved is read back by src/owner.ts at the start of every request.

import { esc, me, meAvatar, page } from "./admin";
import { getSetting, setSetting } from "./db";
import { loginErrors, MIN_PASSWORD, saveLogin } from "./login";
import { FB_GRAPH } from "./meta";
import { owner, profileComplete, seal, unseal, withOwner, type MetaApp, type Profile } from "./owner";
import { isPhone, sessionCookie } from "./session";
import type { Env } from "./setter";

// What the Meta app sends here. The same list as UNIFIED_FIELDS in scripts/setup.mjs.
export const WEBHOOK_FIELDS = ["messages", "messaging_postbacks", "messaging_seen", "messaging_referral", "message_reactions", "message_edit", "comments", "live_comments", "standby"];

// ---------- What was typed ----------

export const cleanHandle = (s: string) => s.trim().replace(/^(?:https?:\/\/)?(?:www\.)?instagram\.com\//i, "").replace(/^@/, "").replace(/[/?#].*$/, "").toLowerCase();
export const cleanSite = (s: string) => s.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
type Errors = Record<string, string>;

export function readProfile(f: FormData, lockedHandle: string | null): { profile: Profile; link: string; errors: Errors } {
  const str = (k: string) => String(f.get(k) ?? "").trim();
  const profile: Profile = { handle: lockedHandle ?? cleanHandle(str("handle")), business: str("business"), email: str("email"), site: cleanSite(str("site")) };
  const link = str("link") || (profile.handle ? `https://www.instagram.com/${profile.handle}/` : "");
  const errors: Errors = {};
  if (!/^[a-z0-9._]{1,30}$/.test(profile.handle)) errors.handle = "Type your Instagram username without spaces, like yourhandle.";
  if (!profile.business || profile.business.length > 100) errors.business = "Type your name or business name (up to 100 characters).";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile.email) || profile.email.length > 200) errors.email = "That doesn't look like an email address.";
  if (profile.site && (!/^\S+\.\S+$/.test(profile.site) || profile.site.length > 200)) errors.site = "That doesn't look like a website. Leave it empty if you don't have one.";
  if (link && (!/^https:\/\/[^\s/]+\.\S+$/.test(link) || link.length > 1000)) errors.link = "Paste the full link, starting with https://";
  return { profile, link, errors };
}

// ---------- Meta ----------

type Sub = { object?: string; active?: boolean; callback_url?: string; fields?: { name?: string }[] };
type Answer = { success?: boolean; data?: Sub[]; error?: { message?: string } };

// The Meta app's own settings, with the app's own token (App ID|App secret), like scripts/setup.mjs does it.
async function appCall(app: { id: string; secret: string }, method: "GET" | "POST", params: Record<string, string> = {}): Promise<Answer> {
  const q = new URLSearchParams({ ...params, access_token: `${app.id}|${app.secret}` });
  const url = `${FB_GRAPH}/${app.id}/subscriptions`;
  try {
    const res = await fetch(method === "GET" ? `${url}?${q}` : url, { method, ...(method === "POST" ? { body: q } : {}), signal: AbortSignal.timeout(20_000) });
    const body = (await res.json().catch(() => ({}))) as Answer;
    return res.ok || body.error ? body : { error: { message: `Meta answered ${res.status}` } };
  } catch {
    return { error: { message: "Meta didn't answer. Try again in a minute." } };
  }
}

const webhookOn = (a: Answer, callback: string) => {
  const ig = (a.data ?? []).find((s) => s.object === "instagram");
  const fields = (ig?.fields ?? []).map((f) => f.name);
  return Boolean(ig?.active && ig.callback_url === callback && fields.includes("messages") && fields.includes("comments"));
};

// Points the Meta app's webhook at this Worker. Meta checks the address while it answers (GET /meta with the verify
// token), then the setting is read back, so "on" means Meta says so. Null = on; a string = what went wrong.
async function setWebhook(env: Env, app: { id: string; secret: string }, origin: string): Promise<string | null> {
  const callback = `${origin}/meta`;
  if (!env.META_VERIFY_TOKEN) return "The Worker has no META_VERIFY_TOKEN. Run npm run setup again.";
  const set = await appCall(app, "POST", { object: "instagram", callback_url: callback, verify_token: env.META_VERIFY_TOKEN, fields: WEBHOOK_FIELDS.join(",") });
  if (!set.success) return set.error?.message ?? "Meta didn't accept it.";
  const back = await appCall(app, "GET");
  if (!webhookOn(back, callback)) return back.error?.message ?? "Meta accepted it but doesn't show it as on yet.";
  await setSetting(env.DB, "meta_webhook", `${app.id} ${callback}`);
  return null;
}

// Both are the end of connecting Instagram (src/index.ts, /auth/callback). Neither may fail the login: the Setup page
// shows what's still missing.
export async function ensureWebhook(env: Env, origin: string): Promise<void> {
  if (owner().metaFrom !== "console") return;
  try {
    if ((await getSetting(env.DB, "meta_webhook")) !== `${env.META_IG_APP_ID} ${origin}/meta`) await setWebhook(env, { id: env.META_IG_APP_ID, secret: env.META_APP_SECRET }, origin);
  } catch (e) {
    console.error("the webhook wasn't set while connecting:", e);
  }
}
export async function rememberHandle(env: Env, username: string | undefined): Promise<void> {
  const o = owner();
  if (o.metaFrom !== "console" || !username || username.toLowerCase() === o.handle.toLowerCase()) return;
  const profile: Profile = { handle: username.toLowerCase(), business: o.business, email: o.email, site: o.site };
  // The link was only ever the old profile's address: it follows. One that was typed stays.
  if ((await getSetting(env.DB, "skool_link")) === `https://www.instagram.com/${o.handle}/`) await setSetting(env.DB, "skool_link", `https://www.instagram.com/${profile.handle}/`);
  await setSetting(env.DB, "profile", JSON.stringify(profile));
}

// ---------- The page ----------

interface State {
  errors?: Errors;
  typed?: Record<string, string>; // what was typed, when it has to be corrected. Never the App secret or a password
  notice?: string;
  warning?: string;
}

const CSS = `<style>
.m-setup .wrap{max-width:820px}
.su-top{display:flex;align-items:center;gap:16px}.su-top .av{width:64px;height:64px;font-size:26px}
.su-top b{font-size:18px;line-height:24px}.su-top small{color:var(--mut);display:block;overflow-wrap:anywhere}
.su-bar{height:6px;border-radius:3px;background:var(--soft);margin:18px 0 6px;overflow:hidden}.su-bar i{display:block;height:100%;background:var(--pri)}
.su-h{display:flex;align-items:center;gap:12px;margin-bottom:4px}.su-h h2{flex:1}
.su-n{display:grid;place-items:center;width:28px;height:28px;border-radius:50%;background:var(--soft);font-weight:700;font-size:13px;flex:none}
.su-n.ok{background:var(--pri);color:#fff}
.su-st{font-size:12px;font-weight:600;color:var(--mut);white-space:nowrap}
.su-d{color:var(--mut);margin:0 0 14px;line-height:20px}
.su-e{color:var(--red);font-size:13px;margin:-4px 0 10px}
.su-msg{border-radius:8px;padding:12px 16px;margin:0 0 16px;background:var(--soft);line-height:20px;overflow-wrap:anywhere}.su-msg.bad{border:1px solid var(--red)}
.su-two{display:grid;grid-template-columns:1fr 1fr;gap:0 16px}
.su-btn{display:inline-block;background:var(--pri);color:#fff;font-weight:600;border-radius:8px;padding:9px 18px;margin-top:4px}
.su-ol{margin:0 0 18px;padding:0;list-style:none;border-top:1px solid var(--line)}
.su-ol li{display:flex;align-items:flex-start;gap:12px;padding:14px 0;border-bottom:1px solid var(--line);line-height:21px}
.su-ol input{margin:4px 0 0;flex:none}.su-ol li>div{flex:1;min-width:0}.su-ol li.did{opacity:.55}
.su-ol p{margin:6px 0 0;color:var(--mut)}
.su-cp{display:flex;align-items:center;gap:8px;margin-top:8px}.su-cp span{flex:none;width:130px;color:var(--mut);font-size:12px}
.su-cp code{flex:1;min-width:0;background:var(--soft);border-radius:6px;padding:7px 10px;font-size:12px;overflow-wrap:anywhere}
.su-cp button{margin:0;padding:6px 12px;font-size:12px}
@media (max-width:767px){.su-two{grid-template-columns:1fr}.su-cp{flex-wrap:wrap}.su-cp span{width:100%}}
</style>`;

const copy = (label: string, value: string) => `<div class="su-cp"><span>${label}</span><code>${esc(value)}</code><button type="button" class="ghost" onclick="suCopy(this)">Copy</button></div>`;

// The clicks on Meta's site, with this install's own addresses filled in. The same steps as metaSteps in
// scripts/setup.mjs (Unified login, the only kind Meta gives new apps).
function metaSteps(origin: string, handle: string): string[] {
  const at = `<b>@${esc(handle)}</b>`;
  const out = (href: string, text: string) => `<a href="${href}" target="_blank" rel="noopener">${text}</a>`;
  return [
    `Open ${out("https://developers.facebook.com/apps", "developers.facebook.com/apps")} and log in with the Facebook account that manages your Instagram. Register as a developer if it asks (free).`,
    `Click <b>Create app</b> and give it any name. On <b>Use cases</b> pick <b>Content management</b>, then <b>Manage messaging &amp; content on Instagram</b>. On <b>Business</b> pick your business portfolio, or make one (free). Click <b>Next</b> until <b>Create app</b>.`,
    `Open ${out("https://business.facebook.com/settings", "business.facebook.com/settings")} → <b>Accounts → Instagram accounts</b>. If ${at} isn't there, click <b>Add</b>. Click the account: under <b>Connected assets</b> there must be a Facebook Page. If there's none, add one. No Page yet? Make one under <b>Accounts → Pages → Add</b> (it can stay empty).<p>Don't skip the Page: your DMs are sent through it.</p>`,
    `Back in your app, click <b>Customize the Manage messaging &amp; content on Instagram use case</b>.<p>Does it say <b>Business portfolio selection is mandatory</b>? Click <b>+ Business portfolio</b> on the right, choose the portfolio from step 3 (the one with ${at} and its Facebook Page) and confirm. Then refresh the page and open <b>API setup with Unified login</b> again. You need full control of that portfolio; otherwise its owner has to approve first.</p><p>Under <b>1. Configure your app</b> click <b>Create new configuration → Create from template</b>. Copy the <b>Configuration ID</b> into the form below.</p>`,
    `On the same page, under <b>Register a new redirect URL</b>, paste this and click <b>Save</b>.${copy("Redirect URL", `${origin}/auth/callback`)}`,
    `Open <b>Use cases → Customize → Permissions and features</b>. Click <b>Add</b> on these two.${copy("Permission", "business_management")}${copy("Permission", "pages_show_list")}`,
    `Open <b>Facebook Login for Business → Configurations</b>, click <b>Edit</b>, then <b>Next</b> to the end.<p>Assets: tick <b>Pages</b>, untick <b>Ad accounts</b>.</p><p>Permissions: tick business_management and pages_show_list. Keep instagram_basic, instagram_manage_messages and instagram_manage_comments. Untick the ads ones and instagram_content_publish. Click <b>Save</b>.</p>`,
    `Open <b>App settings → Basic</b>, fill these in, choose any category that fits, and click <b>Save changes</b>.${copy("App domains", new URL(origin).host)}${copy("Privacy policy URL", `${origin}/privacy`)}${copy("Terms of service URL", `${origin}/terms`)}${copy("Data deletion callback URL", `${origin}/data-deletion`)}<p>The <b>App ID</b> and <b>App secret</b> (click Show) are at the top of that page: put them in the form below. Then click <b>Publish</b> in the left menu, and <b>Publish</b> again. You don't need App Review for your own account.</p>`,
    `Open <b>App roles → Roles → Add people</b>, choose <b>Instagram tester</b> and add ${at}. Then in Instagram: <b>Settings → Website permissions → Apps and websites → Tester invites → Accept</b>.`,
  ];
}

const SCRIPT = `<script>
function suCopy(b){navigator.clipboard.writeText(b.parentNode.querySelector("code").textContent).then(function(){b.textContent="Copied";setTimeout(function(){b.textContent="Copy"},1500)})}
(function(){var k="autoreply-meta-steps",done=[];try{done=JSON.parse(localStorage.getItem(k)||"[]")}catch(e){}
document.querySelectorAll(".su-ol input").forEach(function(c,i){c.checked=done.indexOf(i)>=0;var li=c.closest("li");li.classList.toggle("did",c.checked);
c.onchange=function(){li.classList.toggle("did",c.checked);done=done.filter(function(x){return x!==i});if(c.checked)done.push(i);try{localStorage.setItem(k,JSON.stringify(done))}catch(e){}}});
document.querySelectorAll("form[data-busy]").forEach(function(f){f.addEventListener("submit",function(){var b=f.querySelector("button:not([type=button])");b.disabled=true;b.textContent=f.dataset.busy})});
if(document.querySelector("[data-wait]"))setInterval(function(){fetch("/admin/setup/status").then(function(r){return r.json()}).then(function(s){if(s.heard)location.href="/admin/setup"}).catch(function(){})},5000)})()</script>`;

export async function setupPage(env: Env, req: Request, st: State = {}): Promise<Response> {
  const origin = new URL(req.url).origin;
  const o = owner();
  const { results } = await env.DB.prepare(`SELECT key, value FROM settings WHERE key IN ('meta_app', 'meta_webhook', 'webhook_at', 'page_id', 'ig_account_id')`).all<{ key: string; value: string }>();
  const s = new Map(results.map((r) => [r.key, r.value]));
  const acct = o.connected ? await me(env) : null;
  const handle = acct?.username || o.handle;
  const link = /REPLACE/.test(env.SKOOL_LINK ?? "") ? "" : (env.SKOOL_LINK ?? "");
  const files = o.metaFrom === "files";
  const app = files ? null : (JSON.parse(s.get("meta_app") ?? "null") as MetaApp | null);
  const hook = files || s.get("meta_webhook") === `${env.META_IG_APP_ID} ${origin}/meta`;
  const heard = Number(s.get("webhook_at") ?? 0);
  // Once the Meta app is saved it's never asked for again: connecting is one button, first on the page, and the app's
  // details move to a closed box at the end. Only a fresh install sees them as a step.
  const simple = o.metaReady;
  const did = { profile: profileComplete(o) && Boolean(o.login), meta: o.metaReady && hook, connect: o.connected && (!simple || hook), test: o.connected && heard > 0 };
  type Step = keyof typeof did;
  const order: Step[] = simple ? ["connect", "profile", "test"] : ["profile", "meta", "connect", "test"];
  const count = order.filter((k) => did[k]).length;
  const phone = isPhone(req);

  const v = (k: string, saved: string) => esc(st.typed?.[k] ?? saved);
  const err = (k: string) => (st.errors?.[k] ? `<p class="su-e" role="alert">${esc(st.errors[k])}</p>` : "");
  const head = (k: Step, title: string, waiting = "To do") =>
    `<div class="su-h"><span class="su-n${did[k] ? " ok" : ""}">${did[k] ? "✓" : order.indexOf(k) + 1}</span><h2>${title}</h2><span class="su-st">${did[k] ? "Done" : waiting}</span></div>`;

  const top = `<div class="card"><div class="su-top">${meAvatar(acct ?? { username: handle || null, name: o.business || null, pic: null })}<div><b>${esc(acct?.name || o.business || "Your profile")}</b>
<small>${handle ? `@${esc(handle)}` : "Fill in step 1 and your profile appears here"}${o.email ? ` · ${esc(o.email)}` : ""}</small>${o.site ? `<small>${esc(o.site)}</small>` : ""}</div></div>
<div class="su-bar"><i style="width:${Math.round((count / order.length) * 100)}%"></i></div><small style="color:var(--mut)">${count === order.length ? "Everything is set up." : `${count} of ${order.length} steps done`}</small></div>`;

  const profile = `<div class="card" id="profile">${head("profile", "Your details and login")}
<p class="su-d">This makes your profile. Your name and email also show on the public privacy page that Meta requires.</p>
<form method="post" action="/admin/setup/profile" data-busy="Saving…"><div class="su-two">
<div><label for="su-handle">Instagram username</label><input id="su-handle" name="handle" value="${o.connected ? esc(handle) : v("handle", o.handle)}" placeholder="yourhandle" autocapitalize="none" autocomplete="off" spellcheck="false" required${o.connected ? " readonly" : ""}>${err("handle")}</div>
<div><label for="su-business">Your name or business name</label><input id="su-business" name="business" value="${v("business", o.business)}" maxlength="100" required>${err("business")}</div>
<div><label for="su-email">Contact email (public)</label><input id="su-email" type="email" name="email" value="${v("email", o.email)}" required>${err("email")}</div>
<div><label for="su-site">Website (optional)</label><input id="su-site" name="site" value="${v("site", o.site)}" placeholder="example.com">${err("site")}</div></div>
<label for="su-link">Link your DMs can send (optional; empty = your Instagram profile)</label><input id="su-link" name="link" value="${v("link", link)}" placeholder="https://">${err("link")}
<h3 style="margin:14px 0 4px">Your login</h3>
<p class="su-d">${o.login ? "Leave the password empty to keep it. A new one logs out your other devices." : "Choose a username and password for this console. You'll use them to log in here on any device."} <b>Don't use your Instagram password.</b></p>
<label for="su-user">Username</label><input id="su-user" name="login_user" value="${v("login_user", o.login)}" maxlength="60" autocomplete="username" autocapitalize="none" spellcheck="false" required>${err("login_user")}
<div class="su-two"><div><label for="su-pass">${o.login ? "New password (optional)" : "Password"}, at least ${MIN_PASSWORD} characters</label><input id="su-pass" type="password" name="login_pass" maxlength="200" autocomplete="new-password"${o.login ? "" : " required"}>${err("login_pass")}</div>
<div><label for="su-pass2">Type it again</label><input id="su-pass2" type="password" name="login_pass2" maxlength="200" autocomplete="new-password"${o.login ? "" : " required"}>${err("login_pass2")}</div></div>
<button>${did.profile ? "Save changes" : "Save"}</button></form></div>`;

  const form = `<form method="post" action="/admin/setup/meta" data-busy="Checking with Meta…" autocomplete="off"><div class="su-two">
<div><label for="su-app">App ID</label><input id="su-app" name="app_id" inputmode="numeric" value="${v("app_id", app?.app_id ?? "")}" required>${err("app_id")}</div>
<div><label for="su-config">Configuration ID</label><input id="su-config" name="config_id" inputmode="numeric" value="${v("config_id", app?.config_id ?? "")}" required>${err("config_id")}</div></div>
<label for="su-secret">App secret${app && !o.secretLost ? " (saved; leave empty to keep it)" : ""}</label><input id="su-secret" type="password" name="app_secret" autocomplete="new-password" spellcheck="false"${app && !o.secretLost ? "" : " required"}>${err("app_secret")}
<p class="note">The App secret is checked with Meta, then stored encrypted. It is never shown again.</p>
<button>${o.metaReady ? "Save changes" : "Check and save"}</button></form>`;
  const steps = profileComplete(o) ? `<ol class="su-ol">${metaSteps(origin, handle).map((t, i) => `<li><input type="checkbox" aria-label="Step ${i + 1} done"><div><b>${i + 1}.</b> ${t}</div></li>`).join("")}</ol>` : "";
  const again = `<div class="su-msg bad">Instagram isn't sending messages here yet.<form method="post" action="/admin/setup/webhook" data-busy="Trying…"><button>Try again</button></form></div>`;
  // Saved: nothing here needs doing, so it's closed and last.
  const saved = `<details class="card" id="meta"${st.errors && (st.errors.app_id || st.errors.config_id || st.errors.app_secret) ? " open" : ""}><summary>Meta app settings: saved, nothing to do here</summary><div style="margin-top:14px">${
    files
      ? `<p class="su-d" style="margin:0">Set up from your AutoReply folder (App ID ${esc(env.META_IG_APP_ID)}). To change it, edit it there and run <b>npm run setup</b>.</p>`
      : `<p class="su-d">Only for changing to another Meta app, or after making a new App secret at Meta.</p>${steps}${form}`
  }</div></details>`;
  const meta = `<div class="card" id="meta">${head("meta", "Your Meta app", profileComplete(o) ? "To do" : "After step 1")}
<p class="su-d">Instagram only lets an app send DMs for you if you register that app with Meta. It's free, takes about 15 minutes, and you only do it once: after this, connecting is one button.</p>${
    !profileComplete(o) ? "" : `${o.secretLost ? `<p class="su-msg bad">The saved App secret can't be read any more. Paste it again.</p>` : ""}${steps}${form}`
  }</div>`;

  // Off, Instagram refuses every DM ("The account owner has disabled access to Instagram Direct Messaging Outside of
  // Instagram App"), and nothing in Meta's login mentions it. Only the owner can switch it on, so it stays in view.
  const allow = `<div class="su-msg" id="allow" style="margin:16px 0 0"><b>Also turn on message access${handle ? ` for @${esc(handle)}` : ""}.</b> While it's off, Instagram blocks every DM AutoReply sends.
<p style="margin:8px 0 0">In the Instagram app on your phone: <b>Profile → ☰ → Messages and story replies → Message controls → Connected tools</b>, then switch on <b>Allow access to messages</b>. You may not find it on Instagram's website.</p></div>`;
  const connect = `<div class="card" id="connect">${head("connect", "Connect Instagram", o.metaReady ? "To do" : "After step 2")}${simple && !hook ? again : ""}${
    o.connected
      ? `<p class="su-d">Connected${handle ? ` as <b>@${esc(handle)}</b>` : ""}. If it ever stops working, connect again: log in, approve, done.</p><a class="su-btn" href="/auth/start">Reconnect Instagram</a>${
          env.META_LOGIN_CONFIG_ID && !s.get("page_id") ? `<p class="su-msg bad" style="margin-top:14px">Your Facebook Page wasn't shared, so DMs can arrive late or not at all. Click Reconnect Instagram and pick the Page when Meta asks.</p>` : ""
        }`
      : `<p class="su-d">Click the button, log in with Instagram or Facebook, and approve. When Meta asks what to share, pick your business portfolio, <b>the Facebook Page linked to your Instagram</b>${handle ? ` and <b>@${esc(handle)}</b>` : ""} only.</p>${
          !o.metaReady ? "" : phone ? `<p class="su-msg">Open this page on a computer for this step.</p>` : `<a class="su-btn" href="/auth/start">Connect Instagram</a>`
        }`
  }${o.metaReady ? allow : ""}</div>`;

  const test = `<div class="card" id="test">${head("test", "Send a test message", o.connected ? "Waiting" : "After connecting")}${
    did.test
      ? `<p class="su-d">Instagram is sending AutoReply your messages. Last one: <time data-t="${heard}"></time>.</p><a class="su-btn" href="/admin/automations">Make your first automation</a>`
      : `<p class="su-d">From <b>another</b> Instagram account, send ${handle ? `@${esc(handle)}` : "your account"} a DM. ${o.connected ? "This page updates by itself when it arrives." : ""}</p>${o.connected ? `<span data-wait></span>` : ""}`
  }</div>`;

  const msg = `${st.notice ? `<div class="su-msg" role="status">${esc(st.notice)}</div>` : ""}${st.warning ? `<div class="su-msg bad" role="alert">${esc(st.warning)}</div>` : ""}`;
  const res = await page("Setup", `${CSS}${msg}${top}${phone && !o.connected ? `<div class="su-msg">Connecting Instagram works on a computer.</div>` : ""}${simple ? connect + profile + test + saved : profile + meta + connect + test}${SCRIPT}`, "admin", env);
  res.headers.set("Cache-Control", "no-store");
  return new Response(res.body, { status: st.errors ? 400 : 200, headers: res.headers });
}

// ---------- Routes (admins only: src/dashboard.ts checks) ----------

const NOTICES: Record<string, string> = {
  profile: "Saved. Your profile and login are ready.",
  meta: "Meta accepted your app, and Instagram will send your messages here. Now connect Instagram.",
  connect: "Instagram is connected.",
};

export async function setupRoute(env: Env, req: Request, pathname: string): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === "GET") {
    if (pathname === "/admin/setup/status") return Response.json({ heard: Number((await getSetting(env.DB, "webhook_at")) ?? 0) > 0 }, { headers: { "Cache-Control": "no-store" } });
    return pathname === "/admin/setup" ? setupPage(env, req, { notice: url.searchParams.get("ok") === "connect" && !owner().connected ? undefined : NOTICES[url.searchParams.get("ok") ?? ""] }) : new Response("not found", { status: 404 });
  }
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  // These forms hold credentials: only this console's own pages may send them.
  const from = req.headers.get("Origin");
  if (from && from !== url.origin) return new Response("forbidden", { status: 403 });
  const done = (k: string) => new Response(null, { status: 303, headers: { Location: `${url.origin}/admin/setup?ok=${k}` } });
  // Saved: the page has to show what's true now, not what this request started with.
  const again = async (st: State) => setupPage({ ...(await withOwner(env)), SKOOL_LINK: env.SKOOL_LINK }, req, st);
  const f = await req.formData();
  const str = (k: string) => String(f.get(k) ?? "").trim();

  if (pathname === "/admin/setup/profile") {
    const o = owner();
    const { profile, link, errors } = readProfile(f, o.connected ? (await me(env))?.username || o.handle : null);
    const [pass, pass2] = [String(f.get("login_pass") ?? ""), String(f.get("login_pass2") ?? "")]; // exactly as typed
    Object.assign(errors, loginErrors(str("login_user"), pass, pass2, Boolean(o.login)));
    if (Object.keys(errors).length) return setupPage(env, req, { errors, typed: Object.fromEntries(["handle", "business", "email", "site", "link", "login_user"].map((k) => [k, str(k)])) });
    await setSetting(env.DB, "profile", JSON.stringify(profile));
    await setSetting(env.DB, "skool_link", link);
    const rev = await saveLogin(env, str("login_user"), pass);
    const res = done("profile");
    if (rev) res.headers.append("Set-Cookie", await sessionCookie({ ...env, SESSION_REV: rev }, Date.now())); // this browser stays in
    return res;
  }

  if (owner().metaFrom === "files") return new Response("The Meta app is set in your AutoReply folder.", { status: 409 });

  if (pathname === "/admin/setup/meta") {
    if (!profileComplete()) return setupPage(env, req, { errors: {}, warning: "Fill in step 1 first." });
    const saved = JSON.parse((await getSetting(env.DB, "meta_app")) ?? "null") as MetaApp | null;
    const [app_id, config_id] = [str("app_id"), str("config_id")];
    const secret = str("app_secret") || (saved ? await unseal(env, saved.secret) : null) || "";
    const errors: Errors = {};
    if (!/^\d{8,20}$/.test(app_id)) errors.app_id = "The App ID is only digits. It's on App settings → Basic.";
    if (!/^\d{6,24}$/.test(config_id)) errors.config_id = "The Configuration ID is only digits. It's from step 4 of the list.";
    if (!/^[0-9a-f]{20,64}$/i.test(secret)) errors.app_secret = "That doesn't look like an App secret (about 32 letters a-f and numbers).";
    const typed = { app_id, config_id };
    if (Object.keys(errors).length) return setupPage(env, req, { errors, typed });
    // Ask Meta before saving: a wrong pair would only show up later, as a login that fails.
    const check = await appCall({ id: app_id, secret }, "GET");
    if (check.error) return setupPage(env, req, { errors: { app_secret: `Not saved. Meta said: ${check.error.message ?? "no answer"}` }, typed });
    const row: MetaApp = { app_id, config_id, secret: await seal(env, secret) };
    await setSetting(env.DB, "meta_app", JSON.stringify(row));
    const why = await setWebhook(env, { id: app_id, secret }, url.origin);
    if (why) return again({ warning: `Your details are saved, but the message connection isn't on yet. Meta said: ${why}` });
    if (saved && saved.app_id !== app_id && owner().connected) return again({ warning: "You changed the Meta app. Click Reconnect Instagram so it uses the new one." });
    return done("meta");
  }

  if (pathname === "/admin/setup/webhook") {
    if (!owner().metaReady) return setupPage(env, req, { warning: "Fill in step 2 first." });
    const why = await setWebhook(env, { id: env.META_IG_APP_ID, secret: env.META_APP_SECRET }, url.origin);
    return why ? again({ warning: `Still not on. Meta said: ${why}` }) : done("meta");
  }
  return new Response("not found", { status: 404 });
}
