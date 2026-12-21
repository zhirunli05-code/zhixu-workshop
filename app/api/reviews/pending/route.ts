import { withWorkspace } from '@/lib/workspace';
import { ensureSchema } from '@/lib/db';
import { handleError, ok, parsePagination, requireAuth } from '@/lib/http';

export const runtime = 'nodejs';

export async function GET(req: Request) {
  try {
    await requireAuth(['admin', 'production_manager']);
    await ensureSchema();
    const { page, pageSize, offset } = parsePagination(req.url);
    const sp = new URL(req.url).searchParams;
    const nameFilter = (sp.get('name') ?? '').trim().toLowerCase();
    const submittedFrom = (sp.get('submittedFrom') ?? '').trim();
    const submittedTo = (sp.get('submittedTo') ?? '').trim();

    const conditions: string[] = [`d.status = 'PENDING'`];
    const params: unknown[] = [];

    if (nameFilter) {
      params.push(`%${nameFilter}%`);
      const idx = params.length;
      conditions.push(`(lower(d.draft_name) LIKE $${idx} OR lower(u.name) LIKE $${idx})`);
    }
    if (submittedFrom && Number.isFinite(Date.parse(submittedFrom))) {
      params.push(new Date(submittedFrom).toISOString());
      conditions.push(`d.submitted_at >= $${params.length}`);
    }
    if (submittedTo && Number.isFinite(Date.parse(submittedTo))) {
      params.push(new Date(submittedTo).toISOString());
      conditions.push(`d.submitted_at <= $${params.length}`);
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;
    return await withWorkspace(async pool => {

      const [countRes, listRes] = await Promise.all([
        pool.query(
          `SELECT count(*)::int AS total
           FROM course_drafts d
           JOIN course_users u ON u.id = d.author_id
           ${whereClause}`,
          params
        ),
        pool.query(
          `SELECT d.draft_id, d.group_id, d.version_no, d.draft_name, d.author_id, u.name AS author_name,
                  d.status, d.start_at, d.created_at, d.submitted_at,
                  (SELECT count(*)::int FROM course_tasks t WHERE t.draft_id = d.draft_id) AS task_count
           FROM course_drafts d
           JOIN course_users u ON u.id = d.author_id
           ${whereClause}
           ORDER BY d.submitted_at ASC, d.created_at ASC, d.draft_id ASC
           LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, pageSize, offset]
        ),
      ]);

      const items = listRes.rows.map((r) => ({
        id: r.draft_id,
        groupId: r.group_id,
        version: Number(r.version_no),
        name: r.draft_name,
        authorId: r.author_id,
        authorName: r.author_name,
        status: r.status,
        startAt: new Date(r.start_at).toISOString(),
        createdAt: new Date(r.created_at).toISOString(),
        submittedAt: r.submitted_at ? new Date(r.submitted_at).toISOString() : null,
        taskCount: Number(r.task_count),
        reviewSummary: null,
      }));

      return ok({
        items,
        page,
        pageSize,
        total: Number(countRes.rows[0].total),
      });
    });
  } catch (err) {
    return handleError(err);
  }
}
