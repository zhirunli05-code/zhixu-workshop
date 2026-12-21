# 智序工坊｜面向离散制造企业的订单协同与生产排程信息系统

严格依据最新《系统设计说明书》实现单企业单车间订单协同、EDD 最早完工确定性排程、固定版本快照与单级人工审核系统。

## 核心架构与约束

- **视觉与交互体系**：黑白极简纸感工业风格（全屏互动光圈着陆页 + 右侧抽屉登录 + 86px 白底图标窄侧栏 + 76px 粘性顶栏 + KPI 摘要卡 + 设备横条甘特图）。
- **三类固定角色**：管理员（全部业务权限，可代提交、同组修订和审核，包括本人提交的草案）、计划员（订单工序、设备只读查询、排程工作台与草案管理）、生产负责人（待审草案与历史审核只读详情）。
- **规范关系数据库**：7 张业务表 + 3 张技术表（均采用 `course_` 表前缀），配合条件唯一索引（有效工序序号）、`course_guard` 单行事务保护锁、`DEFERRABLE INITIALLY DEFERRED` 延迟约束触发器及历史只读保护触发器。
- **确定性排程算法（`EDD_EFT_V1`）**：十进制字符串转整数毫秒（`0.0001 h = 360 ms`），彻底消除二进制浮点误差；支持关键字段变化拦截（`409 STALE_INPUT`）与仅名称变化提示。
- **标准 REST 接口**：完整实现 21 个标准 REST API（`/api/auth/*`、`/api/users/*`、`/api/orders/*`、`/api/equipment/*`、`/api/scheduling/run`、`/api/drafts/*`、`/api/reviews/pending`），统一 `{ data, warnings }` 与 `{ code, message, fieldErrors, requestId }` 响应约定。
- **安全机制**：bcrypt 带盐哈希、连续 5 次密码错误锁定 15 分钟、停用/改密递增 `auth_version` 立即撤销既有会话、`HttpOnly; SameSite=Lax` Cookie 与 Origin 同源校验。

## 本地验证

使用 Node.js 22，依次运行 npm ci、npm test、npm run typecheck、npm run lint、npm run build。测试用例见《逻辑测试用例.md》。npm test 在内存 PostgreSQL 中调用路由，测试数据随进程退出释放，无需真实连接串。单独执行 verify-course.ts 或 verify-login-lock.ts 会访问配置的数据库，仅用于独立测试库。

## 数据库升级

网站请求只检查规划保护行。旧 JSONB 结构或新建库需先初始化，已采用规范表并具有 PLANNING_DATA 保护行的库可沿用。在已备份、已暂停业务写入、确认目标数据库及账号权限后，通过环境变量 DATABASE_URL 指定目标，运行 npm run migrate。该命令不会自动读取 .env.local。迁移账户需具备建 schema 和表的权限。迁移失败时检查原表及事务结果，先在副本上核对历史草案、任务、候选、审核及版本数量，再切换服务。

旧业务表保留在 course_legacy_v1 中。迁移将草案中的输入与任务还原为新结构，已移除工序作为停用工序保留，旧候选创建时间按原有 30 分钟有效期推算。旧记录无法校验时升级中止。归档仅覆盖升级当时的旧数据，回退前需另行备份升级后新增数据。全新空库需另行准备首个管理员，已有原系统用户表时沿用原有账号初始化规则。

## 接口变更

更新订单时回传最近一次查询所获的 updatedAt，并提供完整 operations 数组。收到 409 ORDER_CHANGED 后重新打开最新订单再合并修改。审核历史查询使用 GET /api/drafts?status=HISTORY，按终态过滤后分页。日期时间使用带时区的 ISO 8601 格式。
