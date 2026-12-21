import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { getUserBySessionToken } from '@/lib/db';
import { SESSION_COOKIE } from '@/lib/http';
import { CourseApp } from '@/components/course-app';

export const dynamic = 'force-dynamic';

export default async function HomePage() {
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? '';
  const viewer = await getUserBySessionToken(token);
  if (!viewer) {
    redirect('/login');
  }
  return <CourseApp viewer={viewer} demo={token.startsWith('demo.')} />;
}
