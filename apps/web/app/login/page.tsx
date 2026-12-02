import { SignInPanels } from '../_components/sign-in-panels.tsx';
import styles from '../_components/auth.module.css';

export const metadata = { title: 'Sign in', robots: { index: false, follow: true } };

export default async function Login({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; returnTo?: string }>;
}) {
  const { error, returnTo } = await searchParams;
  return (
    <div className="wrap">
      <div className={styles.page}>
        <SignInPanels mode="login" error={error} returnTo={returnTo} />
      </div>
    </div>
  );
}
