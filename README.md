# 海岛电影展放映事务台

使用 Node.js 22.16+（22.x）、TypeScript 和 SQLite 的本地 HTTP 服务。片目、场馆、售票、核验及对账数据均为业务样例。本服务登记票款凭据、文件摘要和现场操作结果，支付机构、媒体文件传输和播放设备由实际合作方提供。

## 运行

新机器准备依赖时执行 `npm ci`。已经预装依赖的运行环境直接执行 `npm run build`，再用 `npm start` 启动。默认地址为 `127.0.0.1:4173`，默认使用当前目录的 `festival.sqlite`。可设置 `HOST`、`PORT` 和 `FESTIVAL_DB`。`GET /health` 返回当前数据库版本计数，`npm test` 用独立临时目录验证 HTTP 行为，`npm run acceptance` 走完整流程。

私有接口使用 `FESTIVAL_CREDENTIALS` 指向仓库外的 JSON 文件。文件是由 `id`、`role`、`token` 对象构成的数组。角色为 `program`、`venue`、`customer` 或 `finance`，场馆人员和观众的 ID 要分别对应场馆 ID 和观众 ID，token 由运维生成，长度至少 24。测试使用独立的测试凭据。未指定凭据文件时可以从本机浏览公开日程和健康状态，所有私人操作仍须认证。

请求体采用 JSON。私有接口通过 `Authorization: Bearer <token>` 认证；每个 POST 还需要 `Idempotency-Key`。同一人员在同一接口使用相同幂等键和请求体时返回原回执及 `replay: true`；改动请求体会返回冲突。办业务的时点由服务端写入，未来的排期、授权与销售区间用 Unix 毫秒，售票和核票窗口含起点、不含终点。结算日按北京时间，金额用人民币分。

## 入口

| 协作方 | GET | POST |
| --- | --- | --- |
| 公开 | `/health`、`/schedule?from&until&city`、`/inventory?session`、`/combo?id`、`/combos?city` | |
| 排片 | `/program/planning?from&until&city`、`/program/rights?film`、`/program/history?subject&after&limit`、`/program/combos` | `/program/films`、`/program/grants`、`/program/revoke`、`/program/screens`、`/program/blackouts`、`/program/draft`、`/program/publish`、`/program/cancel`、`/program/combos` |
| 观众登记 | | `/program/customers`、`/program/passes`、`/program/suspend-pass`、`/program/vouchers` |
| 拷贝和值班场馆 | `/venue/materials`、`/venue/readiness?from&until`、`/venue/briefing?from&until` | `/program/copies`（排片）、`/venue/inspect`、`/venue/send`、`/venue/receive`、`/venue/assign`、`/venue/cue`、`/venue/return` |
| 观众 | `/self/order?id`、`/self/queue`、`/self/itinerary?from&until`、`/self/combo?id`、`/self/combos`、`/self/combo-hold?id` | `/self/hold`、`/self/release`、`/self/order`、`/self/refund`、`/self/wait`、`/self/withdraw`、`/self/combo-hold`、`/self/combo-order`、`/self/combo-release`、`/self/combo-refund` |
| 现场 | `/venue/doors?session`、`/venue/closeout?day` | `/venue/scan`、`/venue/offer`、`/venue/expire`、`/venue/finish` |
| 财务 | `/finance/day?site&day`、`/finance/statement?id`、`/finance/reconciliation?site&day`、`/finance/audit` | `/finance/statement`、`/venue/acknowledge`（清单场馆）、`/venue/counts`（现场回执） |

`src/program` 处理放映权、排期、交接和准备情况，`src/booking` 处理座位、通证、购票和候补，`src/booking/combo.ts` 处理同一主题两场的联票产品、双场留票/付款/退款与联票查询，`src/doors` 独立记录入场，`src/accounts` 写入收退款和对账明细。办理写入会在一个 SQLite 事务内同时登记状态、幂等回执和活动记录。无障碍位可以单独使用，陪同位需要与配对无障碍位一同预留。露天场按站席处理并且免费。账目保留现金和消费券补贴两项，已出清单的明细不随现场对账版本改变。

## 联票（同一主题两场一次购买）

节目组用 `POST /program/combos` 登记联票产品，请求体为 `{id,title,theme,sessions:[第一场,第二场],price}`：`sessions` 必须是两个不同且已发布的场次（可分属两个放映点，其中一场可以是零元限额免费展映），`price` 是每人联票总价（人民币分），不高于两场建品时单票价之和。服务端按两场单票价比例（最大余数法）把包价冻结为每场的 `allocation` 归属额，两场之和恰为 `price`；也可用 `legs:[{session,allocation}]` 显式指定。建品响应和 `GET /combo?id` 会同时给出两场的开映信息、年龄限制、实时可用座位（露天为站席余量）、单场原价、冻结归属额以及**该场撤销时每人应退的现金额 `refundAmount`**；`GET /combos?city=` 列出产品摘要。这些归属额在购票时随联票订单再次锁定，之后两家影院调整单场票价都不影响退款。

观众流程与单场一致，且两场原子办理：

1. `POST /self/combo-hold`（观众凭据，幂等键） body `{id,combo,customer,quantity,seats:{"<场次A>":[座号...],"<场次B>[...]},voucher?}`；室内场每场座位数须等于 `quantity` 并满足陪同位配对，露天场 `seats` 传 `[]`。服务端在同一事务内分别完成两场的售票窗口、观众年龄等入场限制和座位校验，再创建两条普通预留；任一场没有合适位置或资格不符，整笔失败并回滚，不会只占另一场，也不会产生收款。可选 `voucher` 只落在与券同城市且有归属金额的一场，补贴按该场归属小计封顶。
2. `POST /self/combo-order` body `{id,hold:<联票预留号>,paid,paymentReference?}`；`paid` 必须等于留票账单的应付现金（包价减券补贴），免费联票不登记付款凭据。确认后生成两条普通分场订单（编号 `<联票订单号>-1`、`-2`）、各自的票号（`<分场订单>~<序号>`）和按场次归属场馆记账的收付款分录；一次付款凭据可同时关联两条分场订单。联票票与单场票共用同一套座位占用与核票流程，因此联票与单独购买其中一场并发时，SQLite 写事务串行化加上统一的可用位置核算保证不会重复卖出同一座位。
3. `POST /self/combo-release` 释放尚未付款的联票预留及其两场预留；`POST /self/combo-refund` 由订单人整包退款，逐场调用既有退款规则（有票已入场或超过退款窗口的场次会使整笔事务回滚）。

使用当天一场被 `/program/cancel` 撤销时，既有撤场流程会释放该场全部未付预留，并对该场所有有效订单（含联票的分场订单）按购票时锁定的金额退款：作废该场票、写入现金与券补贴的反向分录、释放消费券额度；另一场的订单与票不受影响，仍可按原承诺在其放映点核票入场。免费场归属额为 0，撤销它只产生零额退款，不会冲退付费场的款项。`GET /self/combo?id=<联票订单号>`（或 `GET /self/order?id=<联票订单号>`）用一次查询返回购票金额、两场各自的票与入场状态、每场面额/补贴/实收、撤销场的 `refund`（`promisedCash/promisedSubsidy` 与实际 `cashRefunded/subsidyRefunded`、时间、原因）以及 `credentials` 和 `summary`（`usableSessions`、`cancelledSessions`、退款合计）；`GET /self/combos` 列出本人全部联票。两家影院仍通过 `/venue/doors?session=` 核对实际入场，通过 `/finance/day?site=&day=`、`/finance/statement` 和 `/finance/reconciliation` 核对归属本馆的现金与券补贴；联票分场分录的 `site` 即各场放映点，清单与现场回执对账无需识别联票聚合号。

为便于接入，联票接口还登记了 `joint`/`bundle`/`package` 等同义路径（如 `/self/joint-hold`、`/self/joint-order`、`/self/joint-refund`、`/joint?id=`、`/program/joint-tickets`），并允许在既有 `/self/hold`、`/self/order`、`/self/refund`、`/self/release` 上携带 `combo` 字段或联票编号自动走联票流程；字段命名兼容 `sessionIds`、`totalPrice`、`amount`、`legs:[{session,seats}]` 等常见写法。

用于接入和测试的实际请求字段见 `tests/fixture.ts` 和各业务测试（联票完整场景见 `tests/combo-feature.test.ts`）。对账登记保留每次现场导出物的编号、版本和回执行，票务账目仍来自服务首次确认的收退款。
