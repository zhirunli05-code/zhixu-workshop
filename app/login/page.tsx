import { ensureSchema } from '@/lib/db';
import { LoginExperience } from '@/components/login-experience';

export const dynamic = 'force-dynamic';

export default async function LoginPage() {
  let databaseConnected = false;
  try {
    await ensureSchema();
    databaseConnected = true;
  } catch {
    databaseConnected = false;
  }
  return <LoginExperience databaseConnected={databaseConnected} />;
}
