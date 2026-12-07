/* BDI proxy: keeps the Gemini / Claude keys on the server. Only approved residents (Firebase sign-in + approved/{email}) get through. */
const PROJECT = "bdi-trainer-b0d89", ADMIN = "bristolmortho@gmail.com";
const ORIGINS = ["https://bristol-ortho.github.io", "capacitor://localhost", "http://localhost", "https://localhost", "http://localhost:8765"];
const LIMIT_PER_HOUR = 900; // shortcut: counted per server instance (not global), upgrade to a Durable Object if abuse shows up
const JWK_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
let jwks = null, jwksAt = 0; const okCache = new Map(), hits = new Map();

const b64 = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
const json = o => JSON.parse(new TextDecoder().decode(b64(o)));

export async function verify(token, now = Date.now() / 1000){
  const [h, p, s] = String(token || "").split("."); if (!s) throw new Error("bad token");
  const head = json(h), pay = json(p);
  if (head.alg !== "RS256") throw new Error("alg");
  if (!jwks || Date.now() - jwksAt > 3600e3){ jwks = (await (await fetch(JWK_URL)).json()).keys; jwksAt = Date.now(); }
  const jwk = jwks.find(k => k.kid === head.kid); if (!jwk) throw new Error("kid");
  const key = await crypto.subtle.importKey("jwk", jwk, {name: "RSASSA-PKCS1-v1_5", hash: "SHA-256"}, false, ["verify"]);
  const good = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64(s), new TextEncoder().encode(h + "." + p));
  if (!good || pay.aud !== PROJECT || pay.iss !== "https://securetoken.google.com/" + PROJECT || pay.exp < now || !pay.sub) throw new Error("rejected");
  if (!pay.email || pay.email_verified !== true) throw new Error("email not verified");
  return pay;
}

async function approved(pay, token){
  const em = pay.email.toLowerCase();
  if (em === ADMIN.toLowerCase()) return true;
  const c = okCache.get(em); if (c && c > Date.now()) return true;
  // the resident reads their own approved/ doc with their own token: the Firestore rules decide
  const r = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/approved/${encodeURIComponent(em)}`, {headers: {authorization: "Bearer " + token}});
  if (r.ok) okCache.set(em, Date.now() + 300e3); return r.ok;
}

export default {
  async fetch(req, env){
    const origin = req.headers.get("origin") || "";
    const cors = {"access-control-allow-origin": ORIGINS.includes(origin) ? origin : ORIGINS[0], "access-control-allow-headers": "authorization,content-type,anthropic-beta,anthropic-version,anthropic-dangerous-direct-browser-access", "access-control-allow-methods": "GET,POST,OPTIONS", "vary": "origin"};
    const out = (body, status = 200, extra = {}) => new Response(body, {status, headers: {...cors, ...extra}});
    if (req.method === "OPTIONS") return out(null, 204);
    if (origin && !ORIGINS.includes(origin)) return out("forbidden", 403);
    const url = new URL(req.url), tok = (req.headers.get("authorization") || "").replace(/^Bearer /i, "");
    let pay; try { pay = await verify(tok); } catch { return out("sign in", 401); }
    if (!(await approved(pay, tok))) return out("not approved", 403);
    const hr = Math.floor(Date.now() / 3600e3) + ":" + pay.sub, n = (hits.get(hr) || 0) + 1; hits.set(hr, n); if (hits.size > 5000) hits.clear();
    if (n > LIMIT_PER_HOUR) return out("too many requests", 429);

    if (url.pathname === "/status") return out(JSON.stringify({gemini: !!env.GEMINI_KEY, claude: !!env.ANTHROPIC_KEY}), 200, {"content-type": "application/json"});
    if (req.method !== "POST") return out("not found", 404);
    const body = await req.arrayBuffer(); if (body.byteLength > 24e6) return out("too large", 413);

    const g = url.pathname.match(/^\/gl\/v1beta\/(models\/[A-Za-z0-9._-]+:(?:generateContent|streamGenerateContent))$/);
    if (g && env.GEMINI_KEY){
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/${g[1]}?${url.searchParams.get("alt") === "sse" ? "alt=sse&" : ""}key=${env.GEMINI_KEY}`, {method: "POST", headers: {"content-type": "application/json"}, body});
      return out(r.body, r.status, {"content-type": r.headers.get("content-type") || "application/json"});
    }
    if (url.pathname === "/an/v1/messages" && env.ANTHROPIC_KEY){
      const r = await fetch("https://api.anthropic.com/v1/messages", {method: "POST", headers: {"content-type": "application/json", "x-api-key": env.ANTHROPIC_KEY, "anthropic-version": "2023-06-01", ...(req.headers.get("anthropic-beta") ? {"anthropic-beta": req.headers.get("anthropic-beta")} : {})}, body});
      return out(r.body, r.status, {"content-type": r.headers.get("content-type") || "application/json"});
    }
    return out("not found", 404);
  }
};
