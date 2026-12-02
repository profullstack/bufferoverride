'use client';

import { useState } from 'react';
import { Badge } from '@bufferoverride/ui';
import styles from '../../_components/auth.module.css';

type DeviceRequest = {
  userCode: string;
  label: string | null;
  createdAt: string;
  expiresAt: string;
  approved: boolean;
  denied: boolean;
};

type Key = {
  id: string;
  name: string;
  prefix: string;
  scopes: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
};

const row: React.CSSProperties = { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' };
const button: React.CSSProperties = { width: 'auto', padding: '0 18px' };

export function CliApproval({
  initialCode,
  request,
  username,
  scopes,
}: {
  initialCode: string;
  request: DeviceRequest | null;
  username: string;
  scopes: string[];
}) {
  const [code, setCode] = useState(initialCode);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<'approved' | 'denied' | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!initialCode) {
    return (
      <form
        style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
        onSubmit={(e) => {
          e.preventDefault();
          if (code.trim()) window.location.href = `/account/cli?code=${encodeURIComponent(code.trim())}`;
        }}
      >
        <label className={styles.label} htmlFor="code">
          Enter the code your terminal printed after <code>bo login</code>.
        </label>
        <div style={row}>
          <input
            id="code"
            className={styles.input}
            placeholder="ABCD-2345"
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            autoComplete="off"
            style={{ maxWidth: 200, letterSpacing: 2 }}
          />
          <button type="submit" className={styles.submit} style={button}>
            Continue
          </button>
        </div>
      </form>
    );
  }

  if (!request) {
    return (
      <div className={styles.err}>
        Code <strong>{initialCode}</strong> is unknown or has expired. Run <code>bo login</code> again
        for a fresh one.
      </div>
    );
  }

  if (done === 'approved' || (request.approved && !done)) {
    return (
      <div className={styles.ok}>
        Terminal signed in as <strong>@{username}</strong>. You can close this tab; <code>bo</code>{' '}
        picks up its key within a few seconds.
      </div>
    );
  }

  if (done === 'denied' || request.denied) {
    return <div className={styles.err}>Code {request.userCode} was denied. Nothing was granted.</div>;
  }

  const userCode = request.userCode;

  async function decide(action: 'approve' | 'deny') {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/v1/cli/device/${encodeURIComponent(userCode)}/${action}`, {
        method: 'POST',
      });
      const json = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
      if (!res.ok) {
        setError(json.message ?? json.error ?? 'Something went wrong.');
        setBusy(false);
        return;
      }
      setDone(action === 'approve' ? 'approved' : 'denied');
    } catch {
      setError('Could not reach the server.');
    }
    setBusy(false);
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {error ? <div className={styles.err}>{error}</div> : null}
      <div style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: 28, fontWeight: 700, letterSpacing: 4 }}>
        {userCode}
      </div>
      <div className={styles.note}>
        {request.label ? <>Terminal: {request.label}. </> : null}
        Signing in as <strong>@{username}</strong>. Expires {new Date(request.expiresAt).toLocaleTimeString()}.
      </div>
      <div style={row}>
        {scopes.map((s) => (
          <Badge key={s}>{s}</Badge>
        ))}
      </div>
      <div style={row}>
        <button type="button" className={styles.submit} style={button} disabled={busy} onClick={() => decide('approve')}>
          Approve
        </button>
        <button type="button" className={styles.alt} style={button} disabled={busy} onClick={() => decide('deny')}>
          Deny
        </button>
      </div>
    </div>
  );
}

export function TerminalKeys({ keys }: { keys: Key[] }) {
  const live = keys.filter((k) => !k.revoked_at);
  if (!live.length) return <p className={styles.note}>No terminals are signed in.</p>;

  async function revoke(id: string) {
    await fetch(`/v1/keys/${id}/revoke-own`, { method: 'POST' });
    window.location.reload();
  }

  return (
    <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
      {live.map((k) => (
        <li key={k.id} style={{ ...row, justifyContent: 'space-between' }}>
          <span>
            <strong>{k.name}</strong> <code>{k.prefix}…</code>{' '}
            <span className={styles.note}>
              created {new Date(k.created_at).toLocaleDateString()}
              {k.last_used_at ? `, last used ${new Date(k.last_used_at).toLocaleDateString()}` : ''}
            </span>
          </span>
          <button type="button" className={styles.alt} style={button} onClick={() => revoke(k.id)}>
            Revoke
          </button>
        </li>
      ))}
    </ul>
  );
}
