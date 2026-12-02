import { createHmac } from 'node:crypto';
import {
  SIGN_IN_SCOPES,
  authorizeUrl,
  finishSignIn,
  pkce,
  randomToken,
  sameState,
} from '@profullstack/coinpay-onboard/oauth';
import { db, env } from '@bufferoverride/db';
import { canonicalOrigin } from './origin.ts';
import { actorById, createActorForIdentity, type Actor } from './actors.ts';
import { profileStore } from './profile.ts';
import { safeEqual } from './tokens.ts';
import { saveOpenProfileContact } from '@profullstack/profile';

/** CoinPay is both the authorization server and the id_token issuer. */
const ISSUER = 'https://coinpayportal.com';
export const COINPAY_STATE_COOKIE = 'bo_cp_state';

/**
 * The redirect URI registered on the CoinPay client, exactly.
 *
 * CoinPay compares this string, so it is not ours to choose freely — it is
 * whatever the client registration says. The API serves the handler at this
 * path and at the older /auth/coinpay/callback, because a redirect URI that
 * has already been handed to an authorization server cannot be renamed
 * unilaterally without breaking every sign-in mid-flight.
 */
export const COINPAY_REDIRECT_PATH = '/api/v1/coinpay/callback';

/** A sign-in that failed for a reason the user can retry, never a 500. */
export class CoinpaySignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CoinpaySignInError';
  }
}

function secret(): string {
  const s = env('AUTH_SECRET');
  if (!s) throw new Error('AUTH_SECRET is not configured');
  return s;
}

function sign(payload: string): string {
  return createHmac('sha256', secret()).update(payload).digest('base64url');
}

/**
 * state, nonce and the PKCE verifier ride in one HMAC-signed, HttpOnly,
 * SameSite=Lax cookie that lives ten minutes. Only the challenge and the nonce
 * ever leave the server in the authorization URL.
 */
export function beginAuthorization(
  returnTo: string,
  origin = canonicalOrigin(),
): { url: string; cookie: string } {
  const clientId = env('COINPAY_CLIENT_ID');
  // Built from the host actually being served, and carried in the state cookie
  // so the token exchange presents the identical value. Every host the app
  // answers on must therefore be a registered redirect URI on the CoinPay side.
  const redirectUri = `${origin}${COINPAY_REDIRECT_PATH}`;
  if (!clientId) throw new Error('COINPAY_CLIENT_ID is not configured');

  const state = randomToken();
  const nonce = randomToken();
  const { verifier, challenge } = pkce();

  const payload = Buffer.from(
    JSON.stringify({ state, nonce, verifier, returnTo, redirectUri, ts: Date.now() }),
  ).toString('base64url');
  const cookieValue = `${payload}.${sign(payload)}`;

  const url = authorizeUrl({
    clientId,
    redirectUri,
    state,
    nonce,
    challenge,
    scopes: SIGN_IN_SCOPES,
    base: ISSUER,
  });

  const secure = redirectUri.startsWith('https://') ? '; Secure' : '';
  return {
    url,
    cookie: `${COINPAY_STATE_COOKIE}=${cookieValue}; Path=/; HttpOnly; SameSite=Lax${secure}; Max-Age=600`,
  };
}

export function clearedStateCookie(): string {
  return `${COINPAY_STATE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

type StatePayload = {
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
  redirectUri: string;
  ts: number;
};

export function readState(cookieValue: string | undefined): StatePayload | null {
  if (!cookieValue) return null;
  const dot = cookieValue.lastIndexOf('.');
  if (dot < 1) return null;
  const payload = cookieValue.slice(0, dot);
  const mac = cookieValue.slice(dot + 1);
  if (!safeEqual(mac, sign(payload))) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString()) as StatePayload;
    if (Date.now() - parsed.ts > 600_000) return null;
    // A cookie minted before nonces existed cannot finish an OIDC sign-in.
    if (!parsed.state || !parsed.nonce || !parsed.verifier) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Constant-time: the state CoinPay echoed back is the one this browser was given. */
export function stateMatches(stored: StatePayload | null, received: string | undefined): stored is StatePayload {
  return Boolean(stored) && sameState(stored?.state, received);
}

async function importOpenProfile(actorId: string, url?: string): Promise<void> {
  if (!url) return;
  try {
    await saveOpenProfileContact(profileStore(), actorId, url);
  } catch (error) {
    console.warn('[auth] CoinPay OpenProfile import failed:', error instanceof Error ? error.message : error);
  }
}

/**
 * Complete the callback and resolve an actor.
 *
 * A CoinPay subject links to exactly one actor. When a signed-in actor is
 * present the identity is attached to them; otherwise an existing link is
 * followed, and only failing that is a new account created. Two accounts are
 * never merged because their email addresses happen to match.
 */
export async function completeAuthorization(input: {
  code: string;
  verifier: string;
  nonce: string;
  redirectUri: string;
  currentActorId?: string;
}): Promise<{ actor: Actor; created: boolean }> {
  const clientId = env('COINPAY_CLIENT_ID');
  const clientSecret = env('COINPAY_CLIENT_SECRET');
  if (!clientId || !clientSecret) throw new Error('COINPAY_CLIENT_ID/SECRET is not configured');
  const { currentActorId } = input;

  // Code exchange, id_token iss/aud/exp/nonce, and userinfo.sub === id_token.sub.
  // Any failure there is a failed sign-in, not a server error.
  let result: Awaited<ReturnType<typeof finishSignIn>>;
  try {
    result = await finishSignIn({
      code: input.code,
      verifier: input.verifier,
      nonce: input.nonce,
      clientId,
      clientSecret,
      redirectUri: input.redirectUri,
      base: ISSUER,
    });
  } catch (error) {
    throw new CoinpaySignInError(error instanceof Error ? error.message : 'coinpay sign-in failed');
  }
  const sub = result.sub;
  const scope = result.tokens.scope || null;
  const openprofileUrl =
    typeof result.userinfo.openprofile_url === 'string' ? result.userinfo.openprofile_url : undefined;
  const preferredUsername =
    typeof result.userinfo.preferred_username === 'string' ? result.userinfo.preferred_username : undefined;
  const info = { sub, email: result.email, name: result.name, preferred_username: preferredUsername };

  // Bound by CoinPay subject ONLY. The email CoinPay reports is unverified and
  // is never used to find, link, create or grant an account.
  const existing = await db().execute({
    sql: 'select actor_id from oauth_identities where provider = ? and subject = ?',
    args: ['coinpay', sub],
  });
  const linkedActorId = (existing.rows[0] as unknown as { actor_id: string } | undefined)?.actor_id;

  if (linkedActorId) {
    if (currentActorId && currentActorId !== linkedActorId) {
      throw new Error('coinpay_already_linked');
    }
    await db().execute({
      sql: `update oauth_identities
            set last_login_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), scopes = ?
            where provider = 'coinpay' and subject = ?`,
      args: [scope, sub],
    });
    const actor = await actorById(linkedActorId);
    if (!actor) throw new Error('linked actor missing');
    await importOpenProfile(actor.id, openprofileUrl);
    return { actor, created: false };
  }

  // The new actor gets NO email. CoinPay never verifies the address it
  // reports (email_verified is always false), so putting it on the actor would
  // let anyone pre-claim somebody's address: their later magic-link sign-in
  // would land in the account the CoinPay user made, and notifications would
  // mail a stranger. The CoinPay-reported address stays on the identity row
  // only, for display.
  const actor = currentActorId
    ? await actorById(currentActorId)
    : await createActorForIdentity(
        info.preferred_username ?? '',
        info.name ?? info.preferred_username ?? 'Contributor',
        null,
      );
  if (!actor) throw new Error('actor missing');

  await db().batch(
    [
      {
        sql: `insert into oauth_identities
                (provider, subject, actor_id, email, display_name, scopes, last_login_at)
              values ('coinpay', ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
        args: [
          sub,
          actor.id,
          info.email ?? null,
          info.name ?? null,
          scope,
        ],
      },
      {
        sql: `insert into audit_events (actor_id, action, target_type, target_id)
              values (?, 'identity.link', 'oauth_identity', ?)`,
        args: [actor.id, sub],
      },
    ],
    'write',
  );

  await importOpenProfile(actor.id, openprofileUrl);

  return { actor, created: !currentActorId };
}

export async function linkedIdentities(actorId: string) {
  const r = await db().execute({
    sql: `select provider, display_name, email, linked_at, last_login_at
          from oauth_identities where actor_id = ? order by linked_at`,
    args: [actorId],
  });
  return r.rows as unknown as {
    provider: string;
    display_name: string | null;
    email: string | null;
    linked_at: string;
    last_login_at: string | null;
  }[];
}

export async function unlinkCoinpay(actorId: string): Promise<void> {
  // Historical bounty and tip records must survive an unlink, so only the
  // identity row goes; nothing that references it is cascaded away here.
  await db().execute({
    sql: `delete from oauth_identities where actor_id = ? and provider = 'coinpay'`,
    args: [actorId],
  });
}
