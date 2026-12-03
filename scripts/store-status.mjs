#!/usr/bin/env node
// Prints where a version stands in each store: is it still in review, or live?
//
//   node scripts/store-status.mjs            the manifest.json version
//   node scripts/store-status.mjs 2.5.1      a specific version
//
// Uses the same credentials as publish.sh: ~/secrets/_Code/browser-stores.env
// plus the project .env (ids). Load them first, e.g.
//   (set -a; . ~/secrets/_Code/browser-stores.env; . ./.env; set +a; node scripts/store-status.mjs)
// Never prints a secret. The last line is a summary: BOTH_LIVE, or WAITING.
import { createSign, createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const root = new URL('..', import.meta.url);
const want = process.argv[2] || JSON.parse(readFileSync(new URL('manifest.json', root))).version;
const env = process.env;
const b64u = (b) => Buffer.from(b).toString('base64url');

// --- Chrome Web Store (API v2, service account) ----------------------------
async function chromeStatus() {
  const key = JSON.parse(readFileSync(env.CHROME_SERVICE_ACCOUNT_JSON, 'utf8'));
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64u(JSON.stringify({
    iss: key.client_email,
    scope: 'https://www.googleapis.com/auth/chromewebstore',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 600,
  }));
  const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(key.private_key, 'base64url');
  const tok = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${head}.${body}.${sig}`,
    }),
  }).then((r) => r.json());
  if (!tok.access_token) throw new Error(`token: ${tok.error || 'refused'}`);
  const url = `https://chromewebstore.googleapis.com/v2/publishers/${env.CHROME_PUBLISHER_ID}/items/${env.CHROME_EXTENSION_ID}:fetchStatus`;
  const r = await fetch(url, { headers: { authorization: `Bearer ${tok.access_token}` } });
  const s = await r.json();
  if (!r.ok) throw new Error(`fetchStatus ${r.status}: ${s.error?.message || ''}`);
  const pub = s.publishedItemRevisionStatus;
  const sub = s.submittedItemRevisionStatus;
  const ver = (rev) => rev?.distributionChannels?.[0]?.crxVersion;
  const live = ver(pub) === want;
  return {
    live,
    text: `published ${ver(pub) ?? '—'} (${pub?.state ?? '—'}), submitted ${ver(sub) ?? '—'} (${sub?.state ?? '—'})`,
  };
}

// --- Firefox Add-ons (AMO API v5, JWT key pair) ------------------------------
async function firefoxStatus() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64u(JSON.stringify({ iss: env.FIREFOX_JWT_ISSUER, jti: randomUUID(), iat: now, exp: now + 60 }));
  const sig = createHmac('sha256', env.FIREFOX_JWT_SECRET).update(`${head}.${body}`).digest('base64url');
  const id = encodeURIComponent(env.FIREFOX_EXTENSION_ID);
  const r = await fetch(`https://addons.mozilla.org/api/v5/addons/addon/${id}/versions/${want}/`, {
    headers: { authorization: `JWT ${head}.${body}.${sig}` },
  });
  const v = await r.json();
  if (!r.ok) throw new Error(`version ${r.status}: ${v.detail || ''}`);
  const status = v.file?.status; // 'public' once approved, 'unreviewed' while waiting
  return { live: status === 'public', text: `${want}: file ${status ?? '—'}` };
}

const results = {};
for (const [name, fn] of [['chrome', chromeStatus], ['firefox', firefoxStatus]]) {
  try {
    results[name] = await fn();
  } catch (e) {
    results[name] = { live: false, text: `error — ${e.message}` };
  }
  console.log(`${name.padEnd(8)}${results[name].live ? 'LIVE   ' : 'waiting'}  ${results[name].text}`);
}
console.log(results.chrome.live && results.firefox.live ? 'BOTH_LIVE' : 'WAITING');
