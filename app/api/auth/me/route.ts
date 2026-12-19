import { handleError, ok, requireAuth } from '@/lib/http';

export const runtime = 'nodejs';

export async function GET() {
  try {
    const user = await requireAuth();
    return ok({ user });
  } catch (err) {
    return handleError(err);
  }
}
