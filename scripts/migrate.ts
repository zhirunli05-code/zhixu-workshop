import { getPool, runSchemaMigration } from '../lib/db';

if (!process.env.DATABASE_URL) throw new Error('请先指定待升级的 DATABASE_URL');
runSchemaMigration()
  .then(() => console.log('数据库结构及历史数据已在同一事务中提交'))
  .catch((err) => {
    console.error('迁移未确认成功，请核查数据库状态', err.code ?? err.name);
    process.exitCode = 1;
  }).finally(()=>getPool().end());
