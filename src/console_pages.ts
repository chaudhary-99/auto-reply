// My Profile, at the bottom of the sidebar (the connected Instagram account, light / dark, a link to Help, log out), and
// Help, reached from it (the questions that come up running DM automations on Instagram, a line or two each).

import { me, meAvatar, esc, page, type Role } from "./admin";
import { owner } from "./owner";
import type { Env } from "./setter";
import { icon } from "./theme";

// The link signs in whoever opens it, so it's made on a tap, works once, and only for 10 minutes.
const PHONE = `<div class="card"><div class="ph"><div><h2>Sign in on your phone</h2><p>Makes a link that signs one phone in. It works once, for 10 minutes. Send it only to yourself.</p></div><button type="button" class="btn" id="ph-go">Make a link</button></div>
<div id="ph-out" hidden><input id="ph-url" readonly aria-label="Sign-in link" style="width:100%;box-sizing:border-box"><p class="d" id="ph-say" role="status"></p></div></div>
<script>document.getElementById("ph-go").onclick=function(){var o=document.getElementById("ph-out"),u=document.getElementById("ph-url"),s=document.getElementById("ph-say");
fetch("/admin/phone-link",{method:"POST"}).then(function(r){if(!r.ok)throw 0;return r.json()}).then(function(j){o.hidden=false;u.hidden=false;u.value=j.url;u.select();s.textContent="Copy it and open it on your phone.";
return navigator.clipboard.writeText(j.url).then(function(){s.textContent="Copied. Open it on your phone."},function(){})}).catch(function(){o.hidden=false;u.hidden=true;s.textContent="That didn't work. Reload the page and try again."})}</script>`;

export async function profilePage(env: Env, who: Role): Promise<Response> {
  const acct = await me(env);
  const o = owner();
  const line = (k: string, v: string) => `<div class="opt"><div class="d" style="margin:0">${k}</div><div class="t" style="overflow-wrap:anywhere;text-align:right">${v ? esc(v) : "Not set"}</div></div>`;
  const account = acct?.username
    ? `<div class="acct">${meAvatar(acct)}<div><b>${esc(acct.name || acct.username)}</b><br><small>@${esc(acct.username)} · the Instagram account AutoReply sends from</small></div></div>`
    : `<div class="acct">${meAvatar(null)}<div><b>No Instagram account connected</b><br><small>Connect one to start receiving DMs and comments.</small></div></div>`;
  const link = /REPLACE/.test(env.SKOOL_LINK) ? "" : env.SKOOL_LINK;
  const business = `<div class="card"><div class="ph"><div><h2>Your details</h2><p>Name and email also show on your public <a href="/privacy" target="_blank">privacy page</a>.</p></div>${who === "admin" ? `<a href="/admin/setup">Edit in Setup</a>` : ""}</div>
${line("Instagram username", acct?.username || o.handle ? `@${acct?.username || o.handle}` : "")}${line("Name or business", o.business)}${line("Contact email", o.email)}${line("Website", o.site)}${line("Link your DMs send", link)}${line("Username for logging in", o.login)}</div>`;
  return page(
    "Profile",
    `<div class="card"><div class="ph"><div><h2>Instagram account</h2></div>${who === "admin" ? `<a href="${o.metaReady ? "/auth/start" : "/admin/setup"}">${acct?.username ? "Reconnect" : "Connect Instagram"}</a>` : ""}</div>${account}</div>
${business}
${who === "admin" ? PHONE : ""}
<div class="card"><div class="ph"><div><h2>Appearance</h2><p>Saved in this browser.</p></div></div>
<div class="seg" role="group" aria-label="Theme"><button type="button" data-theme-btn="" onclick="setTheme('')">Match system</button><button type="button" data-theme-btn="light" onclick="setTheme('light')">Light</button><button type="button" data-theme-btn="dark" onclick="setTheme('dark')">Dark</button></div></div>
<div class="card"><div class="ph"><div><h2>Help and session</h2><p>${who === "admin" ? "You're signed in as the owner." : "You're signed in with the reviewer login: test threads only."}</p></div></div>
<a class="li" href="/admin/help" style="margin:0 -12px">${icon("help", 20, 1.8)}<div class="grow"><div class="t">Help</div><div class="s">Common questions about DMs and automations</div></div>${icon("chevron")}</a>
<a class="li" href="/logout" style="margin:0 -12px">${icon("logout", 20, 1.8)}<div class="grow"><div class="t">Log out</div></div></a></div>`,
    who,
    env,
  );
}

const HELP: [q: string, a: string][] = [
  [
    "Why didn't a DM send?",
    "Instagram only lets automations message someone within 24 hours of their last message, comment or button tap. After that the window is closed until they write again. You can still reply by hand from the Instagram app, which has no limit.",
  ],
  [
    "Why does Opened look low?",
    "Opened counts read receipts, and Instagram only sends those for people who share them. Treat it as a floor: at least this many people opened it.",
  ],
  ["Why can't I see my buttons on desktop?", "Instagram draws buttons and quick replies in its phone app only. On instagram.com the message shows as plain text. Test automations from a phone."],
  [
    "How do I test an automation without touching its stats?",
    "Open it, press Test, and DM the 3-digit code to your account from another Instagram account. It runs the version on your screen, as many times as you like, on a hidden copy.",
  ],
  [
    "What do the Home numbers count?",
    "Messages received leaves out button taps. Automation reach is people who got an automation DM, not messages. Reply rate is the share of them who wrote back afterward. Click-through rate is the share who tapped any button or link. The arrows compare with the same number of days just before the range.",
  ],
  ["Can I DM new followers?", "Not through Instagram's API: it has no follow event. Comment keywords, story replies, DM keywords and the welcome message are the triggers that exist."],
  [
    "A comment got no DM. What happened?",
    "Each person gets one DM per automation, so a second comment is skipped. Instagram also caps private replies per hour: past the cap they wait in a queue and go out as room opens. Failures show under Delivery problems on Home.",
  ],
  ["Where did the AI switch go?", "The AI setter has its own page now. Turn it on or off there, per account, or from any thread in the Inbox for just that conversation."],
];

export async function helpPage(env: Env, who: Role): Promise<Response> {
  return page("Help", `<div class="card">${HELP.map(([q, a]) => `<div class="qa"><h3>${q}</h3><p>${a}</p></div>`).join("")}</div>`, who, env);
}
