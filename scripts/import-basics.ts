import { ensureSchema, getPool, withPlanningLock } from '../lib/db';
import { normalizeDurationHours } from '../lib/scheduling';

async function main() {
  await ensureSchema();
  const pool = getPool();
  const [oCnt, eCnt] = await Promise.all([
    pool.query(`SELECT count(*)::int AS cnt FROM course_orders`),
    pool.query(`SELECT count(*)::int AS cnt FROM course_equipment`),
  ]);
  if (oCnt.rows[0].cnt > 0 || eCnt.rows[0].cnt > 0) {
    console.log(
      `Existing records retained (${oCnt.rows[0].cnt} orders, ${eCnt.rows[0].cnt} equipment); seed skipped.`
    );
    return;
  }

  const demoEquipment = [
    { code: 'M01', name: '数控车床 1 号', type: 'LATHE' },
    { code: 'M02', name: '数控车床 2 号', type: 'LATHE' },
    { code: 'M03', name: '精密装配台 1 号', type: 'ASSEMBLY' },
  ];

  await withPlanningLock(async (client) => {
    for (const eq of demoEquipment) {
      await client.query(
        `INSERT INTO course_equipment(equipment_id, equipment_code, equipment_name, equipment_type, enabled)
         VALUES($1, $2, $3, $4, true) ON CONFLICT DO NOTHING`,
        [crypto.randomUUID(), eq.code, eq.name, eq.type]
      );
    }
    const orderId = crypto.randomUUID();
    await client.query(
      `INSERT INTO course_orders(order_id, order_code, order_name, due_at, updated_at)
       VALUES($1, 'A001', '示例传动轴组件', now() + interval '3 days', now())`,
      [orderId]
    );
    await client.query(
      `INSERT INTO course_operations(operation_id, order_id, operation_name, sequence_no, equipment_type, duration_hours, is_active)
       VALUES($1, $2, '切削加工', 1, 'LATHE', $3, true),
             ($4, $2, '总成装配', 2, 'ASSEMBLY', $5, true)`,
      [
        crypto.randomUUID(),
        orderId,
        normalizeDurationHours('2'),
        crypto.randomUUID(),
        normalizeDurationHours('1'),
      ]
    );
  });
  console.log('Seeded initial workshop equipment and sample order.');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
