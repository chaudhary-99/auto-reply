import { network, tryLogin } from "../src/login";
import { signInLink } from "../scripts/link.mjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// src/brand.ts as the template leaves it: every value still a REPLACE marker (test/brand.ts is filled in).
vi.mock("./brand", () => ({ ORIGIN: "https://x", IG_HANDLE: "REPLACE_IG_HANDLE", BUSINESS: "REPLACE_BUSINESS_NAME", SITE: "REPLACE_WEBSITE", CONTACT_EMAIL: "REPLACE_CONTACT_EMAIL", COMMUNITY: "REPLACE_COMMUNITY_NAME", SKOOL_GROUPS: [], LINK_RE: /\/l\//i, skoolLinkSql: () => "0" }));

import { makeD1 } from "./d1shim";
import * as db from "../src/db";
import worker from "../src/index";
import { hmacHex, useAccount, useMetaState, useOtherToken, usePage } from "../src/meta";
import { owner, seal, unseal, withOwner } from "../src/owner";
import type { Env } from "../src/setter";

const SECRET = "0123456789abcdef0123456789abcdef";
const APP = "123456789012345";
const CONFIG = "987654321098765";
const HOST = "https://x";
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

// A Worker as `npm run setup` leaves it: live, with its own keys, and nothing known about Meta yet.
const freshEnv = (over: Partial<Env> = {}): Env =>
  ({
    DB: makeD1(),
    AI: {} as Ai,
    ANTHROPIC_API_KEY: "",
    MANYCHAT_API_KEY: "",
    INBOUND_SECRET: "inbound-key",
    CONSOLE_KEY: "pw",
    REVIEW_KEY: "rv",
    SKOOL_LINK: "https://REPLACE_YOUR_LINK",
    AUTOPILOT: "false",
    REPLY_DELAY_MIN_S: "2",
    REPLY_DELAY_MAX_S: "5",
    TRANSPORT: "meta",
    META_IG_APP_ID: "REPLACE_INSTAGRAM_APP_ID",
    META_LOGIN_CONFIG_ID: "REPLACE_LOGIN_CONFIG_ID",
    META_VERIFY_TOKEN: "vt",
    ...over,
  }) as Env;

let env: Env;
let hook: { callback: string; fields: string[] } | null;
let refuse: string | null; // Meta's answer to the webhook call
let account: string;
let posts: { url: string; body: string }[];
beforeEach(() => {
  env = freshEnv();
  hook = null;
  refuse = null;
  account = "my.shop";
  posts = [];
  useAccount(null);
  usePage(null);
  useOtherToken(null);
  useMetaState(env.DB, null, null, null);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      const body = init?.body ? String(init.body) : "";
      if (init?.method === "POST") posts.push({ url: input, body });
      const q = init?.method === "POST" ? new URLSearchParams(body) : url.searchParams;
      if (url.pathname === `/v26.0/${APP}/subscriptions`) {
        if (q.get("access_token") !== `${APP}|${SECRET}`) return Response.json({ error: { message: "Invalid OAuth access token signature." } }, { status: 400 });
        if (init?.method !== "POST") return Response.json({ data: hook ? [{ object: "instagram", active: true, callback_url: hook.callback, fields: hook.fields.map((name) => ({ name })) }] : [] });
        if (refuse) return Response.json({ error: { message: refuse } }, { status: 400 });
        // Meta checks the address before it says yes, while our request is still open.
        const ping = await worker.fetch(new Request(`${q.get("callback_url")}?hub.mode=subscribe&hub.verify_token=${q.get("verify_token")}&hub.challenge=abc`), env, ctx);
        if ((await ping.text()) !== "abc") return Response.json({ error: { message: "callback failed" } }, { status: 400 });
        hook = { callback: q.get("callback_url")!, fields: q.get("fields")!.split(",") };
        return Response.json({ success: true });
      }
      if (url.pathname.endsWith("/oauth/access_token")) return Response.json(url.searchParams.get("client_secret") === SECRET && url.searchParams.get("client_id") === APP ? { access_token: "EAAtoken" } : { error: { message: "bad app" } });
      if (url.pathname.endsWith("/assigned_instagram_accounts")) return Response.json({ data: [{ id: "17841", username: account }] });
      if (url.pathname.endsWith("/assigned_pages")) return Response.json({ data: [{ id: "55", access_token: "EAApage", instagram_business_account: { id: "17841" } }] });
      if (url.searchParams.get("fields")?.includes("profile_picture_url")) return Response.json({ username: account, name: "My Shop" });
      return Response.json({ success: true });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const cookieOf = (res: Response, name = "dms_session") => (res.headers.get("Set-Cookie") ?? "").match(new RegExp(`${name}=[^;]+`))?.[0] ?? "";
async function signIn(): Promise<{ jar: string; to: string }> {
  const res = await worker.fetch(new Request(`${HOST}/login`, { method: "POST", body: new URLSearchParams({ link: signInLink(HOST, "pw").split("#k=")[1] }) }), env, ctx);
  return { jar: cookieOf(res), to: res.headers.get("Location") ?? "" };
}
// Like a browser: when an answer sets a new session cookie, what still says the old one sends the new one.
const newer = new Map<string, string>();
beforeEach(() => newer.clear());
const now = (jar: string) => newer.get(jar) ?? jar;
const get = (path: string, jar: string, headers: Record<string, string> = {}) => worker.fetch(new Request(`${HOST}${path}`, { headers: { Cookie: now(jar), ...headers } }), env, ctx);
const post = async (path: string, jar: string, body: Record<string, string>, headers: Record<string, string> = {}) => {
  const res = await worker.fetch(new Request(`${HOST}${path}`, { method: "POST", headers: { Cookie: now(jar), Origin: HOST, ...headers }, body: new URLSearchParams(body) }), env, ctx);
  if (cookieOf(res)) newer.set(jar, cookieOf(res));
  return res;
};
const PASS = " correct horse 9 ";
const details = { handle: "@My.Shop", business: "My Shop", email: "me@shop.in", site: "https://shop.in/", link: "", login_user: "Asha", login_pass: PASS, login_pass2: PASS };
const metaForm = { app_id: APP, config_id: CONFIG, app_secret: SECRET };

describe("setup in the console", () => {
  it("goes from a fresh install to connected without the terminal", async () => {
    const { jar, to } = await signIn();
    expect(to).toBe(`${HOST}/admin/setup`);
    expect(await (await get("/admin/setup", jar)).text()).toContain("0 of 4 steps done");

    expect((await post("/admin/setup/profile", jar, details)).headers.get("Location")).toBe(`${HOST}/admin/setup?ok=profile`);
    expect(JSON.parse((await db.getSetting(env.DB, "profile"))!)).toEqual({ handle: "my.shop", business: "My Shop", email: "me@shop.in", site: "shop.in" });
    expect(await db.getSetting(env.DB, "skool_link")).toBe("https://www.instagram.com/my.shop/");
    const profile = await (await get("/admin/profile", jar)).text();
    for (const t of ["@my.shop", "My Shop", "me@shop.in", "shop.in", "https://www.instagram.com/my.shop/"]) expect(profile).toContain(t);
    const privacy = await (await get("/privacy", "")).text();
    expect(privacy).toContain("operated by My Shop (shop.in)");
    expect(privacy).toContain("me@shop.in");

    expect((await post("/admin/setup/meta", jar, metaForm)).headers.get("Location")).toBe(`${HOST}/admin/setup?ok=meta`);
    expect(hook!.callback).toBe(`${HOST}/meta`);
    expect(hook!.fields).toHaveLength(9);
    const page = await get("/admin/setup", jar); // the same cookie still works now that there's an App secret
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("1 of 3 steps done"); // the Meta app is no longer a step

    const start = await get("/auth/start", jar);
    const go = new URL(start.headers.get("Location")!);
    expect(go.host).toBe("www.facebook.com");
    expect([go.searchParams.get("client_id"), go.searchParams.get("config_id"), go.searchParams.get("redirect_uri")]).toEqual([APP, CONFIG, `${HOST}/auth/callback`]);
    expect(go.searchParams.get("prompt")).toBe("login"); // Meta offers Instagram and Facebook
    const back = await get(`/auth/callback?code=c&state=${encodeURIComponent(go.searchParams.get("state")!)}`, `${now(jar)}; ${cookieOf(start, "dms_oauth")}`);
    expect(back.headers.get("Location")).toBe(`${HOST}/admin/setup?ok=connect`);
    expect(await db.getSetting(env.DB, "ig_token")).toBe("EAAtoken");
    expect(await db.getSetting(env.DB, "page_id")).toBe("55");
    expect(await (await get("/admin/setup", jar)).text()).toContain("2 of 3 steps done");

    // The test message: a webhook signed with the App secret that was typed in.
    const raw = JSON.stringify({ object: "instagram", entry: [] });
    const signed = (secret: string) => hmacHex(secret, raw).then((h) => worker.fetch(new Request(`${HOST}/meta`, { method: "POST", body: raw, headers: { "X-Hub-Signature-256": `sha256=${h}` } }), env, ctx));
    expect((await signed("wrong")).status).toBe(401);
    expect(await (await get("/admin/setup/status", jar)).json()).toEqual({ heard: false });
    expect((await signed(SECRET)).status).toBe(200);
    expect(await (await get("/admin/setup/status", jar)).json()).toEqual({ heard: true });
    const done = await (await get("/admin/setup", jar)).text();
    expect(done).toContain("Everything is set up.");
    expect(done).not.toContain('class="nv on" href="/admin/setup"'); // out of the menu once it's finished
    expect((await signIn()).to).toBe(`${HOST}/admin/dashboard`);
  });

  it("never stores or shows the App secret in the clear", async () => {
    const { jar } = await signIn();
    await post("/admin/setup/profile", jar, details);
    await post("/admin/setup/meta", jar, metaForm);
    expect(await db.getSetting(env.DB, "meta_app")).not.toContain(SECRET);
    expect(await (await get("/admin/setup", jar)).text()).not.toContain(SECRET);
    const bad = await post("/admin/setup/meta", jar, { ...metaForm, app_id: "abc" });
    expect(bad.status).toBe(400);
    expect(await bad.text()).not.toContain(SECRET);
    const sealed = await seal(env, SECRET);
    expect(await unseal(env, sealed)).toBe(SECRET);
    expect(await unseal({ INBOUND_SECRET: "another" }, sealed)).toBeNull();
  });

  it("step 3 says to allow message access in Instagram, before connecting and after", async () => {
    const { jar } = await signIn();
    const shown = async () => (await (await get("/admin/setup", jar)).text()).includes("Allow access to messages");
    await post("/admin/setup/profile", jar, details);
    expect(await shown()).toBe(false); // nothing to connect yet
    const guide = await (await get("/admin/setup", jar)).text();
    expect(guide.indexOf("Business portfolio selection is mandatory")).toBeGreaterThan(0); // before the configuration, which needs it
    expect(guide.indexOf("Business portfolio selection is mandatory")).toBeLessThan(guide.indexOf("Create new configuration"));
    await post("/admin/setup/meta", jar, metaForm);
    expect(await shown()).toBe(true);
    await db.setSetting(env.DB, "ig_token", "EAAtoken");
    expect(await shown()).toBe(true);
  });

  it("saves nothing when Meta refuses the App ID and secret", async () => {
    const { jar } = await signIn();
    await post("/admin/setup/profile", jar, details);
    const res = await post("/admin/setup/meta", jar, { ...metaForm, app_secret: "f".repeat(32) });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Invalid OAuth access token signature.");
    expect(await db.getSetting(env.DB, "meta_app")).toBeNull();
  });

  it("keeps the details when only the webhook fails, and Try again finishes it", async () => {
    const { jar } = await signIn();
    await post("/admin/setup/profile", jar, details);
    refuse = "The URL couldn't be validated.";
    const res = await (await post("/admin/setup/meta", jar, metaForm)).text();
    expect(res).toContain("The URL couldn&#39;t be validated.");
    expect(res).toContain("Try again");
    expect(res).toContain("1 of 3 steps done");
    refuse = null;
    expect((await post("/admin/setup/webhook", jar, {})).headers.get("Location")).toBe(`${HOST}/admin/setup?ok=meta`);
    const fixed = await (await get("/admin/setup", jar)).text();
    expect(fixed).toContain("1 of 3 steps done");
    expect(fixed).not.toContain("Try again");
  });

  it("an empty App secret keeps the saved one", async () => {
    const { jar } = await signIn();
    await post("/admin/setup/profile", jar, details);
    await post("/admin/setup/meta", jar, metaForm);
    expect((await post("/admin/setup/meta", jar, { app_id: APP, config_id: "111222333", app_secret: "" })).status).toBe(303);
    const e = await withOwner(env);
    expect([e.META_LOGIN_CONFIG_ID, e.META_APP_SECRET]).toEqual(["111222333", SECRET]);
    expect((await withOwner(e)).META_APP_SECRET).toBe(SECRET); // reading an Env that was already read changes nothing
  });

  it("says what's wrong with the details, keeps what was typed and escapes it", async () => {
    const { jar } = await signIn();
    const res = await post("/admin/setup/profile", jar, { handle: "no spaces allowed", business: "<script>x</script>", email: "nope", site: "", link: "javascript:alert(1)" });
    const html = await res.text();
    expect(res.status).toBe(400);
    for (const t of ["without spaces", "look like an email", "starting with https://"]) expect(html).toContain(t);
    expect(html).not.toContain("<script>x</script>");
    expect(await db.getSetting(env.DB, "profile")).toBeNull();
    await post("/admin/setup/profile", jar, { ...details, business: "<img src=x>" });
    expect(await (await get("/privacy", "")).text()).not.toContain("<img src=x>");
  });

  it("is for the owner only, and only from this console", async () => {
    expect((await get("/admin/setup", "")).headers.get("Location")).toBe(`${HOST}/login`);
    const review = { Authorization: `Basic ${btoa("r:rv")}` };
    expect((await get("/admin/setup", "", review)).status).toBe(403);
    expect((await post("/admin/setup/profile", "", details, review)).status).toBe(403);
    const { jar } = await signIn();
    expect((await post("/admin/setup/profile", jar, details, { Origin: "https://evil.example" })).status).toBe(403);
    expect(await db.getSetting(env.DB, "profile")).toBeNull();
  });

  it("another Instagram account can't claim it, and nobody can before a username is saved", async () => {
    const { jar } = await signIn();
    expect((await worker.fetch(new Request(`${HOST}/auth/login`), env, ctx)).headers.get("Location")).toBe(`${HOST}/admin/setup`);
    await post("/admin/setup/profile", jar, details);
    await post("/admin/setup/meta", jar, metaForm);
    account = "somebody.else";
    const start = await worker.fetch(new Request(`${HOST}/auth/login`), env, ctx);
    const state = new URL(start.headers.get("Location")!).searchParams.get("state")!;
    const back = await get(`/auth/callback?code=c&state=${encodeURIComponent(state)}`, cookieOf(start, "dms_oauth"));
    expect(back.status).toBe(403);
    expect(await back.text()).toContain("set up for @my.shop");
    expect(await db.getSetting(env.DB, "ig_token")).toBeNull();
  });

  it("an install set up from the terminal keeps its own Meta app", async () => {
    env = freshEnv({ META_IG_APP_ID: "555555555", META_LOGIN_CONFIG_ID: "777777", META_APP_SECRET: "fromfiles" });
    const e = await withOwner(env);
    expect([e.META_IG_APP_ID, e.META_LOGIN_CONFIG_ID, e.META_APP_SECRET, e.SESSION_KEY]).toEqual(["555555555", "777777", "fromfiles", undefined]);
    expect(owner().metaFrom).toBe("files");
    const { jar } = await signIn();
    expect(await (await get("/admin/setup", jar)).text()).toContain("Set up from your AutoReply folder");
    expect((await post("/admin/setup/meta", jar, metaForm)).status).toBe(409);
  });

  it("asks for the App secret again when the Worker's own key changed", async () => {
    const { jar } = await signIn();
    await post("/admin/setup/profile", jar, details);
    await post("/admin/setup/meta", jar, metaForm);
    env.INBOUND_SECRET = "a new key";
    const again = await signIn();
    expect(await (await get("/admin/setup", again.jar)).text()).toContain("Paste it again");
  });
});

describe("connecting is one button once the Meta app is saved", () => {
  async function saved() {
    const { jar } = await signIn();
    const p = await post("/admin/setup/profile", jar, details);
    await post("/admin/setup/meta", jar, metaForm);
    return cookieOf(p); // the session from after the password was chosen
  }
  async function connect(jar: string, over: { session?: string } = {}) {
    const start = await get("/auth/start", jar);
    const state = new URL(start.headers.get("Location")!).searchParams.get("state")!;
    return get(`/auth/callback?code=c&state=${encodeURIComponent(state)}`, `${over.session ?? jar}; ${cookieOf(start, "dms_oauth")}`);
  }

  it("shows the button first, and the IDs only in a closed box at the end", async () => {
    const jar = await saved();
    for (const connected of [false, true]) {
      if (connected) expect((await connect(jar)).status).toBe(303);
      const html = await (await get("/admin/setup", jar)).text();
      const at = (t: string) => html.indexOf(t);
      expect(at('href="/auth/start">' + (connected ? "Reconnect" : "Connect") + " Instagram")).toBeGreaterThan(0);
      expect(at('id="connect"')).toBeLessThan(at('id="profile"'));
      expect(html).toContain('<details class="card" id="meta">');
      for (const t of ['name="app_id"', 'name="config_id"', 'name="app_secret"', "Create new configuration"]) {
        expect(at(t)).toBeGreaterThan(at('<details class="card" id="meta">'));
      }
    }
  });

  it("takes the username from the account that was picked, without typing it", async () => {
    const jar = await saved();
    account = "The.New.Shop";
    expect((await connect(jar)).headers.get("Location")).toBe(`${HOST}/admin/setup?ok=connect`);
    expect(JSON.parse((await db.getSetting(env.DB, "profile"))!)).toEqual({ handle: "the.new.shop", business: "My Shop", email: "me@shop.in", site: "shop.in" });
    expect(await db.getSetting(env.DB, "skool_link")).toBe("https://www.instagram.com/the.new.shop/");
    const html = await (await get("/admin/setup?ok=connect", jar)).text();
    expect(html).toContain("Instagram is connected.");
    expect(html).toContain("@The.New.Shop");
  });

  it("turns message delivery on by itself when that didn't take before", async () => {
    const { jar } = await signIn();
    const session = cookieOf(await post("/admin/setup/profile", jar, details));
    refuse = "busy";
    await post("/admin/setup/meta", session, metaForm);
    expect(hook).toBeNull();
    refuse = null;
    await connect(session);
    expect(hook!.callback).toBe(`${HOST}/meta`);
    expect(await (await get("/admin/setup", session)).text()).not.toContain("Try again");
  });

  it("still connects when Instagram won't turn delivery on, and says so", async () => {
    const { jar } = await signIn();
    const session = cookieOf(await post("/admin/setup/profile", jar, details));
    refuse = "busy";
    await post("/admin/setup/meta", session, metaForm);
    expect((await connect(session)).status).toBe(303);
    expect(await db.getSetting(env.DB, "ig_token")).toBe("EAAtoken");
    expect(await (await get("/admin/setup", session)).text()).toContain("Try again");
  });

  it("nobody else can finish a connection, and a connected account can't be swapped for another", async () => {
    const jar = await saved();
    const stranger = await connect(jar, { session: "dms_session=1.x" });
    expect(stranger.status).toBe(403);
    expect(await db.getSetting(env.DB, "ig_token")).toBeNull();
    // Without any session, a state cookie made up by hand gets nowhere either.
    const forged = await worker.fetch(new Request(`${HOST}/auth/callback?code=c&state=u:x`, { headers: { Cookie: "dms_oauth=u:x" } }), env, ctx);
    expect(forged.status).toBe(403);
    expect(await db.getSetting(env.DB, "ig_token")).toBeNull();
    await connect(jar);
    await db.setSetting(env.DB, "ig_account_id", "999");
    expect(await (await connect(jar)).text()).toMatch(/isn('|&#39;)t the one this setter runs/);
  });
});

describe("the console's username and password", () => {
  const login = (username: string, password: string, headers: Record<string, string> = {}) =>
    worker.fetch(new Request(`${HOST}/login`, { method: "POST", headers: { Origin: HOST, "CF-Connecting-IP": "1.2.3.4", ...headers }, body: new URLSearchParams({ username, password }) }), env, ctx);
  const opens = async (jar: string) => (await worker.fetch(new Request(`${HOST}/admin/inbox`, { headers: { Cookie: jar } }), env, ctx)).status === 200; // this very cookie
  async function ready() {
    const { jar } = await signIn();
    const res = await post("/admin/setup/profile", jar, details);
    return { old: jar, jar: cookieOf(res) };
  }

  it("step 1 asks for them, and isn't saved without", async () => {
    const { jar } = await signIn();
    const page = await (await get("/admin/setup", jar)).text();
    for (const n of ["login_user", "login_pass", "login_pass2"]) expect(page).toContain(`name="${n}"`);
    expect(page).toContain("use your Instagram password");
    const bad: [Record<string, string>, string][] = [
      [{ login_user: "" }, "3 to 60"],
      [{ login_user: "two words" }, "3 to 60"],
      [{ login_pass: "", login_pass2: "" }, "at least 10"],
      [{ login_pass: "short", login_pass2: "short" }, "at least 10"],
      [{ login_pass2: "something else" }, "aren&#39;t the same"],
      [{ login_user: "asha.bakes.in", login_pass: "ASHA.bakes.in", login_pass2: "ASHA.bakes.in" }, "same as the username"],
    ];
    for (const [change, says] of bad) {
      const res = await post("/admin/setup/profile", jar, { ...details, ...change });
      const html = await res.text();
      expect(res.status).toBe(400);
      expect(html).toContain(says);
      expect(html).not.toContain("correct horse"); // never sent back
    }
    expect(await db.getSetting(env.DB, "profile")).toBeNull();
    expect(await db.getSetting(env.DB, "console_login")).toBeNull();
  });

  it("logs in with them on any device, and only with them", async () => {
    await ready();
    const page = await (await worker.fetch(new Request(`${HOST}/login`, { headers: { "User-Agent": "Mozilla/5.0 (iPhone)" } }), env, ctx)).text();
    expect(page).toContain('autocomplete="current-password"');
    expect(page).not.toContain("Log in with Instagram"); // on a phone it would open Instagram's app
    const ok = await login(" asha ", PASS); // the username in any case, the password exactly
    expect(ok.status).toBe(303);
    expect(await opens(cookieOf(ok))).toBe(true);
    for (const [u, p] of [["asha", PASS.trim()], ["asha", PASS.toUpperCase()], ["someone", PASS], ["asha", ""], ["", ""]]) {
      const no = await login(u, p);
      expect(no.status).toBe(403);
      expect(no.headers.get("Set-Cookie")).toBeNull();
      expect(await no.text()).toContain("Wrong username or password");
    }
    expect((await login("asha", PASS, { Origin: "https://evil.example" })).status).toBe(403);
  });

  it("before a password is chosen, no username and password work", async () => {
    for (const [u, p] of [["", ""], ["admin", "admin"], ["asha", "undefined"]]) expect((await login(u, p)).status).toBe(403);
  });

  it("stores no readable password, and the hash is no use without the Worker's key", async () => {
    await ready();
    const all = JSON.stringify((await env.DB.prepare(`SELECT * FROM settings`).all()).results);
    expect(all).not.toContain("correct horse");
    const key = env.CONSOLE_KEY;
    env.CONSOLE_KEY = "another";
    expect((await login("asha", PASS)).status).toBe(403);
    env.CONSOLE_KEY = key;
    expect((await login("asha", PASS)).status).toBe(303);
  });

  it("a new password logs other devices out and keeps this one in; an empty one changes nothing", async () => {
    const { old, jar } = await ready();
    expect(await opens(old)).toBe(false); // from before the password existed
    expect(await opens(jar)).toBe(true);
    const phone = cookieOf(await login("asha", PASS));
    const keep = await post("/admin/setup/profile", jar, { ...details, login_user: "asha2", login_pass: "", login_pass2: "" });
    expect(keep.status).toBe(303);
    expect(await opens(phone)).toBe(true);
    expect((await login("asha", PASS)).status).toBe(403);
    expect((await login("asha2", PASS)).status).toBe(303);
    const changed = await post("/admin/setup/profile", jar, { ...details, login_pass: "another password", login_pass2: "another password" });
    expect(await opens(cookieOf(changed))).toBe(true);
    expect(await opens(phone)).toBe(false);
    expect(await opens(jar)).toBe(false);
    expect((await login("asha", PASS)).status).toBe(403);
    expect((await login("asha", "another password")).status).toBe(303);
  });

  it("stops guessing after 8 tries from one place, even all at once, and not for anyone else", async () => {
    await ready();
    const all = await Promise.all(Array.from({ length: 12 }, () => login("asha", "wrong password")));
    expect(all.filter((r) => r.status === 403)).toHaveLength(8);
    expect(all.filter((r) => r.status === 429)).toHaveLength(4);
    expect((await login("asha", PASS)).status).toBe(429); // the right one waits too
    expect((await login("asha", PASS, { "CF-Connecting-IP": "5.6.7.8" })).status).toBe(303);
    expect(await tryLogin(env, "asha", PASS, "1.2.3.4", Date.now() + 16 * 60_000)).toBe("ok"); // 15 minutes later
  });

  it("counts one IPv6 connection as one place", () => {
    expect(network("2001:db8:1:2:aaaa::1")).toBe(network("2001:0db8:0001:0002:ffff:1:2:3"));
    expect(network("2001:db8:1:2::1")).not.toBe(network("2001:db8:1:3::1"));
    expect(network("::1")).toBe("0:0:0:0");
    expect(network("1.2.3.4")).toBe("1.2.3.4");
  });
});
