import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import {
  CLI_SCOPES,
  SESSION_COOKIE,
  actorFromSessionToken,
  findDeviceRequest,
  listApiKeys,
} from '@bufferoverride/auth';
import { CliApproval, TerminalKeys } from './cli-approval.tsx';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Sign in the bo CLI', robots: { index: false, follow: false } };

/**
 * The browser half of `bo login`.
 *
 * The API has always pointed terminals here (verification_uri), but the page
 * itself was never shipped, so every device login dead-ended on a 404.
 */
export default async function AccountCli({
  searchParams,
}: {
  searchParams: Promise<{ code?: string }>;
}) {
  const { code } = await searchParams;
  const here = code ? `/account/cli?code=${encodeURIComponent(code)}` : '/account/cli';

  const jar = await cookies();
  const actor = await actorFromSessionToken(jar.get(SESSION_COOKIE)?.value);
  if (!actor) redirect(`/login?returnTo=${encodeURIComponent(here)}`);

  const request = code ? await findDeviceRequest(code) : null;
  const keys = await listApiKeys(actor.id);

  return (
    <div className="wrap">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16, padding: '28px 0 56px', maxWidth: 720 }}>
        <h1 style={{ fontSize: 26, fontWeight: 700 }}>Sign in the bo CLI</h1>
        <p style={{ fontSize: 14, lineHeight: 1.6, color: 'var(--text-secondary)' }}>
          Approving a code mints a key for your account and hands it, sealed, to the terminal that
          showed you the code. Only approve a code you just saw in your own terminal.
        </p>
        <CliApproval
          initialCode={code ?? ''}
          request={request}
          username={actor.username}
          scopes={[...CLI_SCOPES]}
        />
        <h2 style={{ fontSize: 18, fontWeight: 600, marginTop: 16 }}>Signed-in terminals</h2>
        <TerminalKeys keys={keys} />
      </div>
    </div>
  );
}
