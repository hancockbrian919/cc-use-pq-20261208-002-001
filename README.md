# 遥测外发台

车间安全值守人员在发送趋势预测样本前，可以用外发台核验数据字段、目的线路及连线证明。系统将获准的最小载荷占用、正式授权凭证和后续交付结果分别记录。程序在单机以两个 SQLite 数据库演练中心与搬运方的业务交接。示例只接受 `.example.invalid`，TLS 见证来自可信的本地合成观察。程序不连接外部端点，也不启动分析模型。

## 运行方式

使用 Node.js 22.23.4，测试和运行仅使用内置模块。 `npm test` 运行测试，`npm run build` 检查语法，`npm run acceptance` 运行完整 CLI 演练，`npm run acceptance:reroute` 运行线路改派专项演练。执行 `node bin/egress.js --help` 查看命令参数。命令读取 UTF-8 JSON 并输出 JSON，业务拒绝以非零退出码和结构化错误返回。文件时间使用 UTC Unix 毫秒。测试可通过 `--now` 注入时间。

## 办理一次外发

1. 用 `keygen` 分别为值守台和搬运方生成密钥目录。公钥可交接，私钥只供相应本地进程使用。用 `init` 安装值守台的 `issuerKey`，用 `relay-init` 在另一个数据库安装 `issuerKey` 及 `witnessKey`。两个身份必须不同。
2. 用 `activate` 安装策略。策略由连续的整数 `version` 和 `routes` 构成。线路设置标识 `id`、现场分区 `zone`、用途 `purpose`、合成端点 `endpoint`、端口 `port`、该对端 SPKI 的 SHA-256 指纹 `pin` 及搬运见证公钥 `witness`。线路的 `fields` 描述每个可用字段的 `name`、处理方式 `use`（`copy` 或 `rounded`）和小数位数 `places`。还需提供 UTC 当日的 `startMinute`、`endMinute`、每日字节额度 `dailyBytes`、最长许可时间 `permitMinutes` 和样本可用年龄 `maxSampleAgeMinutes`。时段左闭右开，不能跨日。同一线路标识跨策略版本累计当日用量。改前可运行 `preview` 比较目标、字段、旧预留和剩余容量。
3. 外发请求包含 `id`、`route`、`zone`、`purpose`、预测必需指标 `required` 和 `measurements`，样例位于 `examples/sample.json`。每份样本携带 `sensor`、`at` 和 `metrics`。 `estimate` 不写入数据库，可查看用于结算的实际字节数和剔除的指标。 `reserve` 预留额度并固定净化后载荷的摘要。重试同一请求得到现有状态。已用编号无法更换原始内容。并发请求不能把同一可用额度占用两次。
4. 将本地可信握手观察交给 `relay-attest`，签出与此预留关联的见证。观察包含 `id`、`route`、`version`、`payloadHash`、`endpoint`、`port`、`pin`、`tls`、`verified`、`observedAt` 和连接摘要 `channel`。`depart` 验证见证者、对端、连接、载荷和窗口后返回 `permit` 及最小化的 `payload`。将这两个字段交给 `relay-claim`。搬运端在首次申请时持久占用此许可，重复申请只返回此前占用信息，以免再次释放载荷。
5. 搬运方明确知道已完整交付或完全未交付后，可用 `relay-record` 对 `result`（`delivered` 或 `absent`）及实际 `observedAt` 签名，用 `settle` 或 `collect` 回收。 `collect` 接受 `observations` 数组，分别处理成功和业务拒绝。未能查实结果时，值守员可在许可截止后登记 `uncertain`，额度继续保留。后来拿到原见证的可信结果仍可归账。改变字段、线路或见证公钥的策略更新会撤回尚未发出的旧预留，已经发出的记录及其后续证据仍按原策略核验。
6. `cancel` 可撤销尚未发出的预留。过期预留不参与实时额度查询，`sweep` 将其归档为过期。 `worklist` 区分待发、应回收、逾期未明和可清理事项。 `status`、`quota`、`day-report`、`events` 和 `as-of` 分别供状态、当前额度、分日汇总、事件和历史查询。
7. **线路改派**：常用线路需要让位给获准的备用线路时，用 `reroute`（别名 `reassign`）一次办理整批迁移，不必先手工取消再重排。改派计划为 UTF-8 JSON：`{"from":"analysis","to":"backup","requests":[<与 reserve 相同契约的原始请求文档>, ...]}`；也可用 `ids` 只给编号（此时从台账已净化载荷向备线再投影），或只给 `from`/`to` 表示迁移原线上全部未过期预留。计划中的原始文档指纹必须与原预留一致，防止借改派替换批次内容。`reroute-preview` 使用同一计划只做逐项预检、不写库。
   - 候选按**原预留的承诺排队顺位**（预留时刻与预留事件序号）排序，在单个立即写事务内按序向备线投影并分配额度：已承接的改派批次立即以新字节数占用备线额度，之后到达的普通新申请只能使用剩余额度，不能抢走已承接部分。重试同一计划返回 `replayed:true` 与原结论。
   - 返回 `accepted`（含 `id`、`queuePosition`、`priorityAt`、新 `route`/`version`/`payloadHash`/`bytes`/`expiresAt`、按备线字段处理后的 `removed`）与 `declined`（含 `id`、`code`、`message`，额度不足时还有 `neededBytes`/`availableBytes`/`queuePosition`）。必需指标在备线未获准为 `required_forbidden`，样本或窗口不符为 `required_missing`/`stale_sample`/`closed_window`/`wrong_scope`，额度不足为 `quota_exceeded`；未承接的行保留在原线路且仍占原线额度，值守员可据输出逐笔定位。
   - 改派只更新同一请求的线路投影并追加 `rerouted` 台账事件；请求编号不变，随后用备线的 `endpoint`/`port`/`pin`/`witness` 和新 `payloadHash`/`version` 重新交给 `relay-attest`、`depart`、`relay-claim`、`relay-record`、`collect`。旧线路见证签出的观察或旧载荷摘要在新线路上会以 `bad_signature` 或 `wrong_binding` 被拒；旧许可与旧证据不能领取改派后的新资料。
   - 改派时已经 `departed`/`uncertain` 的批次不动：其行仍绑定原策略版本与原线路，晚到的结果照常由 `settle`/`collect` 按原线路核验归账。
   - `route-compare`（别名 `route-occupancy`、`route-report`，可用 `--input '{"from":"...","to":"..."}'` 或 `--from/--to/--routes`）对照各线路当日实际占用，并把事项分为 `buckets.continued`（已改派到备线，含待发、在途、已归账各阶段）、`buckets.notAccepted`（未承接及原因）、`buckets.sourcePending`（原线已签出、结果尚待查证）、`buckets.sourceSettled`（原线已归账）和 `buckets.ordinary`（备线上的普通新申请）。`status` 对改派过的请求额外给出 `reroutedFrom`/`reroutedTo`/`queuePosition`。

## 独立复核

`policy-identity` 给出原策略摘要与签发公钥，可在受信通道独立留存。 `evidence` 导出某一请求的清单、原策略、签名许可及结果证明，供 `verify` 离线复查。可信配置从独立来源取得。单份证据包不携带原始测量。签名用途各异，连接、策略版本和载荷摘要均纳入相应的签名材料。见证者必须如实报告观察；密码签名只能证明哪一身份作出了声明。

`audit` 查业务状态投影、原许可、台账事件链接和载荷完整性。 `seal` 产生外部可保存的签名检查点，`compare-seal` 可检查本地前缀与检查点是否相符、是否缺尾。检查点比较和本地完整性审计相互补充，应同时核查。文件与数据库访问由运行环境限制。单个搬运数据库负责一个持久领取域，多个互不共享状态的搬运副本不提供全局一次性领取承诺。

## 实现位置

- `lib/policy` 负责线路规则、版本接替及变更影响。
- `lib/intake` 负责验证请求、按政策投影样本、预检字节及许可上限。
- `lib/dispatch` 负责额度、预留、可信外发授权、线路改派（`reroute.js`，含顺位承接、逐项结论与线路占用对照）、结果归账和待办。
- `lib/relay` 独立保存已领取的签发许可，并依据本方观察产生见证。
- `lib/journal` 负责时间线、审计、检查点和独立证据核验。
