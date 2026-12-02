import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { before, beforeEach, describe, it } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'bo-coinpay-'));
process.env.TURSO_DATABASE_URL = `file:${join(dir, 'test.db')}`;
process.env.TURSO_AUTH_TOKEN = 'not-used-for-a-file-url';
process.env.PUBLIC_BASE_URL = 'http://localhost:3000';
process.env.AUTH_SECRET = 'test-only-auth-secret';
process.env.COINPAY_CLIENT_ID = 'cp_test';
process.env.COINPAY_CLIENT_SECRET = 'secret';

const { migrate } = await import('@bufferoverride/db');
const { completeAuthorization, findOrCreateByEmail, actorById, CoinpaySignInError } = await import(
  '@bufferoverride/auth'
);
const { auth } = await import('../src/auth.ts');

const ISSUER = 'https://coinpayportal.com';
const REDIRECT = 'http://localhost:3000/api/v1/coinpay/callback';

function jwt(claims: Record<string, unknown>): string {
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  return `${part({ alg: 'HS256', typ: 'JWT' })}.${part(claims)}.not-checked-by-the-rp`;
}

type Fake = {
  sub: string;
  email: string;
  nonce: string;
  /** Override id_token claims (iss/aud/exp/nonce/sub) to simulate a bad token. */
  claims?: Record<string, unknown>;
  /** userinfo sub, when it should disagree with the id_token. */
  userinfoSub?: string;
};

/** Every request this test's fake CoinPay received, in order. */
let calls: string[] = [];

/** CoinPay answers as itself: whatever address the account typed, never verified. */
function coinpayAs(fake: Fake): void {
  globalThis.fetch = (async (url: string | URL | Request) => {
    const href = url instanceof Request ? url.url : String(url);
    calls.push(new URL(href).pathname);
    if (href.endsWith('/api/oauth/token')) {
      return Response.json({
        access_token: `at-${fake.sub}`,
        scope: 'openid profile email',
        expires_in: 3600,
        id_token: jwt({
          iss: ISSUER,
          aud: 'cp_test',
          sub: fake.sub,
          exp: Math.floor(Date.now() / 1000) + 600,
          iat: Math.floor(Date.now() / 1000),
          nonce: fake.nonce,
          email: fake.email,
          ...fake.claims,
        }),
      });
    }
    if (href.endsWith('/api/oauth/userinfo')) {
      return Response.json({ sub: fake.userinfoSub ?? fake.sub, email: fake.email, email_verified: false, name: 'Mallory' });
    }
    throw new Error(`unexpected fetch ${href}`);
  }) as typeof fetch;
}

function finish(fake: Fake, nonce = fake.nonce) {
  coinpayAs(fake);
  return completeAuthorization({ code: 'code', verifier: 'verifier', nonce, redirectUri: REDIRECT });
}

/** GET /auth/coinpay/start, returning the authorize URL and the state cookie pair. */
async function start() {
  const res = await auth.request('http://localhost:3000/auth/coinpay/start');
  assert.equal(res.status, 302);
  const location = new URL(res.headers.get('location') ?? '');
  const setCookie = res.headers.get('set-cookie') ?? '';
  const cookie = setCookie.split(';')[0] ?? '';
  return { location, setCookie, cookie };
}

describe('Sign in with CoinPay: authorization request', () => {
  before(async () => {
    await migrate();
  });

  it('carries state, nonce and an S256 PKCE challenge, and keeps the secrets in an HttpOnly cookie', async () => {
    const { location, setCookie } = await start();
    assert.equal(location.origin + location.pathname, `${ISSUER}/api/oauth/authorize`);
    assert.equal(location.searchParams.get('client_id'), 'cp_test');
    assert.equal(location.searchParams.get('redirect_uri'), REDIRECT);
    assert.equal(location.searchParams.get('scope'), 'openid profile email');
    assert.equal(location.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(location.searchParams.get('code_challenge'));
    assert.ok(location.searchParams.get('state'));
    assert.ok(location.searchParams.get('nonce'));
    assert.equal(location.searchParams.get('code_verifier'), null);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Max-Age=600/);
  });
});

describe('Sign in with CoinPay: callback', () => {
  beforeEach(() => {
    calls = [];
  });

  it('a state mismatch never reaches the token exchange', async () => {
    const { cookie, location } = await start();
    coinpayAs({ sub: 'cp-x', email: 'x@example.com', nonce: location.searchParams.get('nonce') ?? '' });
    const res = await auth.request('http://localhost:3000/v1/coinpay/callback?code=abc&state=forged', {
      headers: { cookie },
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/login?error=bad_state');
    assert.deepEqual(calls, []);
  });

  it('a callback without the state cookie never reaches the token exchange', async () => {
    const { location } = await start();
    coinpayAs({ sub: 'cp-x', email: 'x@example.com', nonce: location.searchParams.get('nonce') ?? '' });
    const state = location.searchParams.get('state') ?? '';
    const res = await auth.request(`http://localhost:3000/v1/coinpay/callback?code=abc&state=${state}`);
    assert.equal(res.headers.get('location'), '/login?error=bad_state');
    assert.deepEqual(calls, []);
  });

  it('a wrong id_token nonce is a sign-in error (redirect), not a 500, and creates no session', async () => {
    const { cookie, location } = await start();
    coinpayAs({ sub: 'cp-nonce', email: 'n@example.com', nonce: 'not-the-one-we-sent' });
    const state = location.searchParams.get('state') ?? '';
    const res = await auth.request(`http://localhost:3000/v1/coinpay/callback?code=abc&state=${state}`, {
      headers: { cookie },
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/login?error=coinpay_failed');
    assert.doesNotMatch(res.headers.get('set-cookie') ?? '', /bo_session=[^;]/);
    assert.ok(calls.includes('/api/oauth/token'));
  });

  it('the full flow succeeds and lands a session when CoinPay echoes our nonce', async () => {
    const { cookie, location } = await start();
    coinpayAs({ sub: 'cp-happy', email: 'h@example.com', nonce: location.searchParams.get('nonce') ?? '' });
    const state = location.searchParams.get('state') ?? '';
    const res = await auth.request(`http://localhost:3000/v1/coinpay/callback?code=abc&state=${state}`, {
      headers: { cookie },
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/account?welcome=1');
    assert.match(res.headers.get('set-cookie') ?? '', /bo_session=[^;]/);
    assert.deepEqual(calls, ['/api/oauth/token', '/api/oauth/userinfo']);
  });
});

describe('Sign in with CoinPay: id_token checks', () => {
  const bad: [string, Partial<Fake>][] = [
    ['nonce', { claims: { nonce: 'replayed' } }],
    ['issuer', { claims: { iss: 'https://evil.example' } }],
    ['audience', { claims: { aud: 'cp_someone_else' } }],
    ['expiry', { claims: { exp: Math.floor(Date.now() / 1000) - 3600 } }],
    ['userinfo sub', { userinfoSub: 'cp-other' }],
  ];
  for (const [what, override] of bad) {
    it(`a bad ${what} throws CoinpaySignInError and binds nothing`, async () => {
      const sub = `cp-bad-${what.replace(/\W/g, '')}`;
      await assert.rejects(finish({ sub, email: 'b@example.com', nonce: 'n1', ...override }, 'n1'), CoinpaySignInError);
      // Nothing was linked: a later good sign-in with that sub creates a fresh account.
      const ok = await finish({ sub, email: 'b@example.com', nonce: 'n2' });
      assert.equal(ok.created, true);
    });
  }
});

describe('Sign in with CoinPay never trusts the CoinPay email', () => {
  it("a CoinPay login with an existing account's email does not get that account", async () => {
    const victim = await findOrCreateByEmail('victim@example.com');
    const { actor, created } = await finish({ sub: 'cp-attacker-1', email: 'victim@example.com', nonce: 'n' });
    assert.equal(created, true);
    assert.notEqual(actor.id, victim.actor.id);
    assert.equal(actor.email, null);
  });

  it("a CoinPay account cannot pre-claim an address: the owner's magic link makes their own account", async () => {
    const { actor: squatter } = await finish({ sub: 'cp-attacker-2', email: 'later@example.com', nonce: 'n' });
    assert.equal((await actorById(squatter.id))?.email, null);
    const owner = await findOrCreateByEmail('later@example.com');
    assert.equal(owner.created, true);
    assert.notEqual(owner.actor.id, squatter.id);
  });

  it('the same CoinPay subject comes back to the same actor, whatever email it reports', async () => {
    const first = await finish({ sub: 'cp-returning', email: 'x@example.com', nonce: 'n' });
    const again = await finish({ sub: 'cp-returning', email: 'changed@example.com', nonce: 'n' });
    assert.equal(again.actor.id, first.actor.id);
    assert.equal(again.created, false);
  });

  it('a different subject reporting the same email gets a different account', async () => {
    const a = await finish({ sub: 'cp-same-email-a', email: 'shared@example.com', nonce: 'n' });
    const b = await finish({ sub: 'cp-same-email-b', email: 'shared@example.com', nonce: 'n' });
    assert.notEqual(a.actor.id, b.actor.id);
  });
});
