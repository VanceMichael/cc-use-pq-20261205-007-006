import assert from "node:assert/strict";
import { test } from "node:test";
import { DAY, MINUTE } from "../src/kernel/validation.js";
import { catalogue, day, end, nextDay, sale, show, showInput, station } from "./fixture.js";
import type { Office } from "./fixture.js";

/**
 * 联票（同一主题两场、一次购买）端到端行为：
 * 产品与双场位置/总价查询、原子留票、年龄分别校验、冻结分摊与固定退款、
 * 一场撤销后另一场照常入场、券补贴冲退、两馆分账、并发不重座、别名与重启回放。
 */
async function comboWorld(office: Office) {
  await catalogue(office);
  // 第二家放映点：与 south 凭据同属 south-site（三亚）的室内厅，便于用既有场馆身份核票与对账。
  await office.apply("/program/screens", "program", {
    id: "south-hall", city: "sanya", site: "south-site", title: "三亚室内厅", kind: "indoor",
    standing: 0, turnover: 15,
    seats: [
      { id: "D1", kind: "regular", row: "D", column: 1 },
      { id: "D2", kind: "regular", row: "D", column: 2 },
      { id: "D3", kind: "regular", row: "D", column: 3 },
      { id: "D4", kind: "regular", row: "D", column: 4 },
    ],
  });
  await office.apply("/program/draft", "program", showInput("dual-a", { start: show, price: 3500 }));
  await office.apply("/program/draft", "program", showInput("dual-b", {
    screen: "south-hall", start: show + 120 * MINUTE, price: 4000,
  }));
  await office.apply("/program/draft", "program", showInput("dual-free", {
    screen: "south-room", audience: "outdoor", price: 0, start: show + 90 * MINUTE,
  }));
  await office.apply("/program/publish", "program", { id: "dual-a" });
  await office.apply("/program/publish", "program", { id: "dual-b" });
  await office.apply("/program/publish", "program", { id: "dual-free" });
  await office.apply("/program/vouchers", "program", {
    id: "sanya-voucher", city: "sanya", amount: 900, start: day, end: day + 2 * DAY, maxClaims: 2,
  });
}

async function makeCombo(office: Office, id: string, sessions: string[], price: number) {
  return office.apply("/program/combos", "program", {
    id, title: "同主题双片联票", theme: "海岛与潮汐", sessions, price,
  });
}

const seatMap = (a: string, b: string) => ({ "dual-a": [a], "dual-b": [b] });

test("联票页面一次给出两场可用位置、总价与购票时锁定的分摊退款额", async t => {
  const office = await station();
  t.after(office.close);
  await comboWorld(office);
  const combo = await makeCombo(office, "combo-paid", ["dual-a", "dual-b"], 6000);
  assert.equal(combo.listTotal, 7500);
  assert.equal(combo.discount, 1500);
  assert.deepEqual(combo.legs.map((x: { share: number }) => x.share), [2800, 3200]);

  // 公开售票页查询无需登录；售票窗口开始后两场位置都应列出。
  office.advance(sale);
  const quote = await office.read("/combo?id=combo-paid");
  assert.equal(quote.price, 6000);
  assert.equal(quote.totalPrice, 6000);
  assert.deepEqual(quote.legs.map((x: { session: string }) => x.session), ["dual-a", "dual-b"]);
  const [legA, legB] = quote.legs;
  assert.equal(legA.site, "north-site");
  assert.equal(legA.allocation, 2800);
  assert.equal(legA.refundAmount, 2800);
  assert.equal(legA.listPrice, 3500);
  assert.deepEqual(legA.seats.map((x: { id: string }) => x.id), ["A1", "A2", "A3", "B1", "B2"]);
  assert.equal(legB.site, "south-site");
  assert.equal(legB.city, "sanya");
  assert.equal(legB.allocation, 3200);
  assert.equal(legB.refundAmount, 3200);
  assert.deepEqual(legB.seats.map((x: { id: string }) => x.id), ["D1", "D2", "D3", "D4"]);

  const listed = await office.read("/combos?city=sanya");
  assert.ok(listed.some((x: { id: string }) => x.id === "combo-paid"));

  // 权限与建品校验
  const noAuth = await office.request("/self/combo?id=combo-paid");
  assert.equal(noAuth.status, 401);
  const wrongRole = await office.post("/program/combos", "alice", {
    id: "x", sessions: ["dual-a", "dual-b"], price: 1,
  });
  assert.equal(wrongRole.status, 403);
  await office.reject("/program/combos", "program", { id: "bad-one", sessions: ["dual-a"], price: 100 }, "invalid", 422);
  await office.reject("/program/combos", "program", {
    id: "combo-paid", sessions: ["dual-a", "dual-b"], price: 1,
  }, "combo_exists", 409);
});

test("一场没有合适座位或观众不达年龄时整体失败：不占另一场、不产生订单，成功留票后两场库存同时锁定", async t => {
  const office = await station();
  t.after(office.close);
  await comboWorld(office);
  await makeCombo(office, "combo-stock", ["dual-a", "dual-b"], 6000);
  office.advance(sale);

  // 鲍勃先占住 dual-b 的 D1（单场票照常发售）。
  await office.apply("/self/hold", "bob", {
    id: "bob-d1", customer: "bob", session: "dual-b", quantity: 1, seats: ["D1"],
  });

  // 联票要 D1 时该场无合适位置：整个联票失败，dual-a 的 A1 不得被占用。
  await office.reject("/self/combo-hold", "alice", {
    id: "ch-fail", combo: "combo-stock", customer: "alice", quantity: 1,
    seats: seatMap("A1", "D1"),
  }, "missing", 404);
  const inventoryA = await office.read("/inventory?session=dual-a");
  assert.deepEqual(inventoryA.free.map((x: { id: string }) => x.id), ["A1", "A2", "A3", "B1", "B2"]);
  const failedHold = await office.request("/self/combo-hold?id=ch-fail", { actor: "alice" });
  assert.equal(failedHold.status, 404);

  // 黛 15 岁，两场授权最低年龄均为 16：分别校验，联票拒绝且不留任何预留。
  await office.reject("/self/combo-hold", "dai", {
    id: "ch-age", combo: "combo-stock", customer: "dai", quantity: 1,
    seats: seatMap("A2", "D2"),
  }, "age_limit", 409);
  assert.equal((await office.read("/inventory?session=dual-a")).free.length, 5);

  // 合适座位齐备：联票留票成功，两场位置同时锁定。
  const held = await office.apply("/self/combo-hold", "alice", {
    id: "ch-ok", combo: "combo-stock", customer: "alice", quantity: 1,
    seats: seatMap("A1", "D2"),
  });
  assert.equal(held.status, "held");
  assert.equal(held.total, 6000);
  assert.equal(held.paid, 6000);
  assert.equal(held.legs[0].seats[0], "A1");
  assert.equal(held.legs[1].seats[0], "D2");
  assert.match(held.legs[0].hold, /^ch-ok-1$/);
  assert.match(held.legs[1].hold, /^ch-ok-2$/);
  assert.deepEqual((await office.read("/inventory?session=dual-a")).free.map((x: { id: string }) => x.id),
    ["A2", "A3", "B1", "B2"]);
  assert.deepEqual((await office.read("/inventory?session=dual-b")).free.map((x: { id: string }) => x.id),
    ["D3", "D4"]);

  // 付款金额必须与留票账单一致。
  await office.reject("/self/combo-order", "alice", {
    id: "co-bad", hold: "ch-ok", paid: 5999, paymentReference: "bank-bad",
  }, "price_changed", 409);

  const purchased = await office.apply("/self/combo-order", "alice", {
    id: "co-ok", hold: "ch-ok", paid: 6000, paymentReference: "bank-co-ok",
  });
  assert.equal(purchased.combo.id, "co-ok");
  assert.equal(purchased.orders.length, 2);
  assert.deepEqual(purchased.tickets.map((x: { id: string }) => x.id), ["co-ok-1~1", "co-ok-2~1"]);

  const view = await office.read("/self/combo?id=co-ok", "alice");
  assert.equal(view.status, "active");
  assert.deepEqual(view.summary.usableSessions, ["dual-a", "dual-b"]);
  assert.equal(view.legs[0].allocation.paid, 2800);
  assert.equal(view.legs[1].allocation.paid, 3200);
  assert.equal((await office.read("/finance/audit", "finance")).valid, true);
});

test("第二场撤销时：已看第一场照常入场，取消场按购票时冻结金额退现金并冲退券补贴，两馆分别对账", async t => {
  const office = await station();
  t.after(office.close);
  await comboWorld(office);
  await makeCombo(office, "combo-v", ["dual-a", "dual-b"], 6000);
  office.advance(sale);

  const held = await office.apply("/self/combo-hold", "alice", {
    id: "ch-v", combo: "combo-v", customer: "alice", quantity: 1, voucher: "sanya-voucher",
    seats: seatMap("A1", "D1"),
  });
  assert.equal(held.discount, 900);
  assert.equal(held.paid, 5100);
  assert.equal(held.legs[1].discount, 900);
  assert.equal(held.legs[0].discount, 0);

  await office.apply("/self/combo-order", "alice", {
    id: "co-v", hold: "ch-v", paid: 5100, paymentReference: "bank-cov",
  });

  // 第一部（海口 north-site）开放入场并已看完。
  office.advance(show - 30 * MINUTE);
  const scan = await office.apply("/venue/scan", "north", {
    id: "scan-a-1", session: "dual-a", ticket: "co-v-1~1", entrance: "north",
  });
  assert.equal(scan.scan.result, "accepted");
  // 同窗口内重复扫描只记重复，原入场仍然成立。
  const repeat = await office.apply("/venue/scan", "north", {
    id: "scan-a-repeat", session: "dual-a", ticket: "co-v-1~1", entrance: "north",
  });
  assert.equal(repeat.scan.result, "duplicate");
  office.advance(end + 20 * MINUTE); // 第一场已结束，第二场尚未开映

  // 节目组撤销第二场（三亚 south-site）。
  const cancelled = await office.apply("/program/cancel", "program", {
    id: "dual-b", reason: "三亚厅现场设备故障",
  });
  assert.equal(cancelled.refunds.length, 1);
  assert.equal(cancelled.refunds[0].id, "co-v-2");
  assert.equal(cancelled.refunds[0].status, "refunded");

  // 联票一次查询看清两场使用与退款。
  const view = await office.read("/self/combo?id=co-v", "alice");
  assert.equal(view.status, "partial_refunded");
  const legA = view.legs.find((x: { session: string }) => x.session === "dual-a");
  const legB = view.legs.find((x: { session: string }) => x.session === "dual-b");
  assert.equal(legA.sessionStatus, "published");
  assert.equal(legA.tickets[0].status, "scanned");
  assert.equal(legA.admitted, 1);
  assert.equal(legA.usable, true);
  assert.equal(legB.sessionStatus, "cancelled");
  assert.equal(legB.closedReason, "三亚厅现场设备故障");
  assert.equal(legB.tickets[0].status, "void");
  assert.equal(legB.usable, false);
  assert.equal(legB.refund.state, "refunded");
  assert.equal(legB.refund.promisedCash, 2300);   // 冻结归属 3200 - 券补贴 900
  assert.equal(legB.refund.cashRefunded, 2300);
  assert.equal(legB.refund.promisedSubsidy, 900);
  assert.equal(legB.refund.subsidyRefunded, 900);
  assert.equal(view.summary.cancelledSessions.join(","), "dual-b");
  assert.deepEqual(view.summary.usableSessions, ["dual-a"]);
  assert.equal(view.summary.totalRefundCash, 2300);
  assert.equal(view.summary.totalRefundSubsidy, 900);
  const credB = view.credentials.find((x: { session: string }) => x.session === "dual-b");
  assert.equal(credB.usable, false);
  assert.equal(credB.state, "cancelled");
  assert.equal(credB.refundCash, 2300);

  // 取消场凭据在其放映点被拒；已看场重复扫描只记重复，原入场仍然成立。
  const rejectedScan = await office.post("/venue/scan", "south", {
    id: "scan-cancel-b", session: "dual-b", ticket: "co-v-2~1", entrance: "south",
  });
  assert.equal(rejectedScan.status, 409);
  assert.equal(rejectedScan.body.error, "admission_closed");

  // 两家影院分别对上实际入场与归属金额。
  const doorsA = await office.read("/venue/doors?session=dual-a", "north");
  assert.equal(doorsA.sold, 1);
  assert.equal(doorsA.admitted, 1);
  const doorsB = await office.read("/venue/doors?session=dual-b", "south");
  assert.equal(doorsB.sold, 0);
  assert.equal(doorsB.admitted, 0);

  const northDay = await office.read("/finance/day?site=north-site&day=" + day, "finance");
  assert.equal(northDay.rows.length, 1);
  assert.deepEqual([northDay.rows[0].order, northDay.rows[0].kind, northDay.rows[0].amount, northDay.rows[0].sponsor],
    ["co-v-1", "payment", 2800, 0]);
  const southDay = await office.read("/finance/day?site=south-site&day=" + day, "finance");
  assert.deepEqual(southDay.rows.map((r: { order: string; kind: string; amount: number; sponsor: number }) =>
    [r.order, r.kind, r.amount, r.sponsor]), [
    ["co-v-2", "payment", 2300, 900],
    ["co-v-2", "refund", -2300, -900],
  ]);
  assert.equal(southDay.full.amount, 0);
  assert.equal(southDay.full.sponsor, 0);

  // 券补贴冲退后消费券额度恢复，可用于同城市后续场次（新场避开 dual-b 清场周转）。
  await office.apply("/program/draft", "program", showInput("dual-c", {
    screen: "south-hall", start: show + 200 * MINUTE, saleEnd: show + 140 * MINUTE, price: 4000,
  }));
  await office.apply("/program/publish", "program", { id: "dual-c" });
  const reuseVoucher = await office.apply("/self/hold", "bob", {
    id: "bob-v", customer: "bob", session: "dual-c", quantity: 1, seats: ["D2"], voucher: "sanya-voucher",
  });
  assert.equal(reuseVoucher.discount, 900);

  // 结算日后两家影院各自出清单并签收：联票分场分录按场馆归属，金额对平。
  office.advance(nextDay);
  const stmtNorth = await office.apply("/finance/statement", "finance", {
    id: "stmt-north", site: "north-site", day,
  });
  assert.equal(stmtNorth.amount, 2800);
  assert.equal(stmtNorth.sponsor, 0);
  assert.deepEqual(stmtNorth.entryNumbers, [1]);
  await office.apply("/venue/acknowledge", "north", { id: "stmt-north" });
  const stmtSouth = await office.apply("/finance/statement", "finance", {
    id: "stmt-south", site: "south-site", day,
  });
  assert.equal(stmtSouth.amount, 0);
  assert.equal(stmtSouth.sponsor, 0);
  assert.deepEqual(stmtSouth.entryNumbers, [2, 3]);
  await office.apply("/venue/acknowledge", "south", { id: "stmt-south" });
  const detailNorth = await office.read("/finance/statement?id=stmt-north", "finance");
  assert.equal(detailNorth.correct, true);
  assert.equal(detailNorth.entries[0].order, "co-v-1");
  assert.equal((await office.read("/finance/audit", "finance")).valid, true);
});

test("免费场撤销只退该场零额，绝不冲退付费场款；付费场凭据继续可用", async t => {
  const office = await station();
  t.after(office.close);
  await comboWorld(office);
  // 付费场 3500 + 免费露天场 0，包价 3000：比例分摊后免费场归属 0。
  const combo = await makeCombo(office, "combo-free", ["dual-a", "dual-free"], 3000);
  assert.deepEqual(combo.legs.map((x: { share: number }) => x.share), [3000, 0]);
  office.advance(sale);

  await office.apply("/self/combo-hold", "alice", {
    id: "ch-free", combo: "combo-free", customer: "alice", quantity: 1,
    seats: { "dual-a": ["A2"], "dual-free": [] },
  });
  await office.apply("/self/combo-order", "alice", {
    id: "co-free", hold: "ch-free", paid: 3000, paymentReference: "bank-cof",
  });

  office.advance(show - 30 * MINUTE);
  await office.apply("/venue/scan", "north", {
    id: "scan-free-a", session: "dual-a", ticket: "co-free-1~1", entrance: "north",
  });
  office.advance(show + 70 * MINUTE); // 免费场 start=show+90，尚未开映

  const cancelled = await office.apply("/program/cancel", "program", {
    id: "dual-free", reason: "露天天气原因停映",
  });
  assert.equal(cancelled.refunds.length, 1);
  assert.equal(cancelled.refunds[0].id, "co-free-2");
  assert.equal(cancelled.refunds[0].paid, 0);

  const view = await office.read("/self/combo?id=co-free", "alice");
  const legPaid = view.legs.find((x: { session: string }) => x.session === "dual-a");
  const legFree = view.legs.find((x: { session: string }) => x.session === "dual-free");
  assert.equal(legPaid.usable, true);
  assert.equal(legPaid.tickets[0].status, "scanned");
  assert.equal(legFree.sessionStatus, "cancelled");
  assert.equal(legFree.refund.cashRefunded, 0);
  assert.equal(view.summary.totalRefundCash, 0);

  const badGate = await office.post("/venue/scan", "south", {
    id: "scan-free-x", session: "dual-free", ticket: "co-free-2~1", entrance: "field",
  });
  assert.equal(badGate.status, 409);
  assert.equal(badGate.body.error, "admission_closed");

  const northDay = await office.read("/finance/day?site=north-site&day=" + day, "finance");
  assert.deepEqual(northDay.rows.map((r: { order: string; kind: string; amount: number }) =>
    [r.order, r.kind, r.amount]), [["co-free-1", "payment", 3000]]);
  const southDay = await office.read("/finance/day?site=south-site&day=" + day, "finance");
  assert.deepEqual(southDay.rows.map((r: { order: string; kind: string; amount: number }) =>
    [r.order, r.kind, r.amount]), [
    ["co-free-2", "payment", 0],
    ["co-free-2", "refund", 0],
  ]);
  assert.equal((await office.read("/finance/audit", "finance")).valid, true);
});

test("联票与单场票并发抢同一座位：只有一方成功，联票失败时另一场也不被占", async t => {
  const office = await station();
  t.after(office.close);
  await comboWorld(office);
  await makeCombo(office, "combo-race", ["dual-a", "dual-b"], 6000);
  office.advance(sale);

  const [comboAttempt, singleAttempt] = await Promise.all([
    office.post("/self/combo-hold", "alice", {
      id: "race-combo", combo: "combo-race", customer: "alice", quantity: 1,
      seats: { "dual-a": ["A1"], "dual-b": ["D2"] },
    }, "race-key-combo"),
    office.post("/self/hold", "bob", {
      id: "race-single", customer: "bob", session: "dual-a", quantity: 1, seats: ["A1"],
    }, "race-key-single"),
  ]);
  assert.deepEqual([comboAttempt.status, singleAttempt.status].sort(), [201, 404]);

  const comboWon = comboAttempt.status === 201;
  if (comboWon) {
    assert.equal(singleAttempt.body.error, "missing");
    const invA = await office.read("/inventory?session=dual-a");
    assert.ok(!invA.free.some((x: { id: string }) => x.id === "A1"));
    const invB = await office.read("/inventory?session=dual-b");
    assert.ok(!invB.free.some((x: { id: string }) => x.id === "D2"));
    await office.apply("/self/combo-order", "alice", {
      id: "race-co", hold: "race-combo", paid: 6000, paymentReference: "bank-race",
    });
  } else {
    assert.equal(comboAttempt.body.error, "missing");
    // 联票整体回滚：第二场 D2 必须仍可售。
    const invB = await office.read("/inventory?session=dual-b");
    assert.ok(invB.free.some((x: { id: string }) => x.id === "D2"));
    const comboHold = await office.request("/self/combo-hold?id=race-combo", { actor: "alice" });
    assert.equal(comboHold.status, 404);
    await office.apply("/self/order", "bob", {
      id: "race-order", hold: "race-single", paid: 3500, paymentReference: "bank-race-single",
    });
  }
  assert.equal((await office.read("/finance/audit", "finance")).valid, true);
});

test("既有 /self/hold 与 /self/order 入口可办联票；整包退款、幂等回放与重启后一次查询仍完整", async t => {
  const office = await station();
  t.after(office.close);
  await comboWorld(office);
  await makeCombo(office, "combo-legacy", ["dual-a", "dual-b"], 6000);
  office.advance(sale);

  // 通过老入口携带 combo 字段留票、通过老 /self/order 付款（按 hold 自动识别联票）。
  const hold = await office.apply("/self/hold", "alice", {
    id: "leg-ch", combo: "combo-legacy", customer: "alice", quantity: 1,
    seats: seatMap("A3", "D3"),
  });
  assert.equal(hold.id, "leg-ch");
  const paid = await office.apply("/self/order", "alice", {
    id: "leg-co", hold: "leg-ch", paid: 6000, paymentReference: "bank-leg",
  });
  assert.equal(paid.combo.id, "leg-co");

  // 老的订单查询入口遇到联票订单号时返回联票一次查询视图。
  const viaOrder = await office.read("/self/order?id=leg-co", "alice");
  assert.equal(viaOrder.status, "active");
  assert.equal(viaOrder.legs.length, 2);

  const firstRefund = await office.apply("/self/combo-refund", "alice", {
    id: "leg-co", reason: "行程变更",
  }, "refund-leg-key");
  assert.equal(firstRefund.combo.status, "refunded");

  // 相同幂等键与请求体回放原回执。
  const replay = await office.post("/self/combo-refund", "alice", {
    id: "leg-co", reason: "行程变更",
  }, "refund-leg-key");
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replay, true);
  assert.deepEqual(replay.body.data, firstRefund);

  // 重启服务（同一临时库）后联票购票、两场使用与退款情况仍可一次查清。
  await office.reopen();
  const afterRestart = await office.read("/self/combo?id=leg-co", "alice");
  assert.equal(afterRestart.status, "refunded");
  assert.ok(afterRestart.legs.every((x: any) =>
    x.tickets.every((ticket: { status: string }) => ticket.status === "void")));
  assert.equal((await office.read("/finance/audit", "finance")).valid, true);

  // 别人不能查我的联票。
  const forbidden = await office.request("/self/combo?id=leg-co", { actor: "bob" });
  assert.equal(forbidden.status, 403);
});

test("combo/joint/bundle 同义路径提供同一套联票能力", async t => {
  const office = await station();
  t.after(office.close);
  await comboWorld(office);
  office.advance(sale);

  const product = await office.apply("/program/joint-tickets", "program", {
    id: "combo-alias", title: "别名联票", sessions: ["dual-a", "dual-b"], price: 6000,
  });
  assert.equal(product.id, "combo-alias");
  const quote = await office.read("/joint?id=combo-alias");
  assert.equal(quote.price, 6000);

  await office.apply("/self/joint-hold", "alice", {
    id: "ja-ch", combo: "combo-alias", customer: "alice", quantity: 1,
    seats: seatMap("A2", "D4"),
  });
  await office.apply("/self/joint-order", "alice", {
    id: "ja-co", hold: "ja-ch", paid: 6000, paymentReference: "bank-ja",
  });
  const view = await office.read("/self/joint?id=ja-co", "alice");
  assert.equal(view.status, "active");
  const mine = await office.read("/self/joints", "alice");
  assert.equal(mine.length, 1);

  const refunded = await office.apply("/self/joint-refund", "alice", {
    id: "ja-co", reason: "别名路径退款",
  });
  assert.equal(refunded.combo.status, "refunded");
  assert.equal((await office.read("/finance/audit", "finance")).valid, true);
});

test("联票预留可整包撤回并同时释放两场座位；显式归属金额与老 /self/release 入口同样生效", async t => {
  const office = await station();
  t.after(office.close);
  await comboWorld(office);
  // 显式指定每场归属，包价为两场归属之和（含一场零归属的免费场组合也可这样表达）。
  const combo = await office.apply("/program/combos", "program", {
    id: "combo-explicit", title: "显式分摊联票",
    legs: [
      { session: "dual-a", allocation: 3000 },
      { session: "dual-b", allocation: 3000 },
    ],
    price: 6000,
  });
  assert.deepEqual(combo.legs.map((x: { share: number }) => x.share), [3000, 3000]);
  office.advance(sale);

  await office.apply("/self/combo-hold", "alice", {
    id: "ch-rel", combo: "combo-explicit", customer: "alice", quantity: 1,
    seats: seatMap("A3", "D3"),
  });
  assert.equal((await office.read("/inventory?session=dual-a")).free.some((x: { id: string }) => x.id === "A3"), false);
  assert.equal((await office.read("/inventory?session=dual-b")).free.some((x: { id: string }) => x.id === "D3"), false);

  // 老的 /self/release 入口识别联票预留号，一次性释放两场内部预留。
  const released = await office.apply("/self/release", "alice", { id: "ch-rel" });
  assert.equal(released.status, "released");
  assert.ok((await office.read("/inventory?session=dual-a")).free.some((x: { id: string }) => x.id === "A3"));
  assert.ok((await office.read("/inventory?session=dual-b")).free.some((x: { id: string }) => x.id === "D3"));

  // 撤回后同一编号不能再付款；用新预留重新留票并完成购买。
  await office.reject("/self/combo-order", "alice", {
    id: "co-after-rel", hold: "ch-rel", paid: 6000, paymentReference: "bank-rel",
  }, "combo_hold_expired", 409);
  await office.apply("/self/combo-hold", "alice", {
    id: "ch-rel-2", combo: "combo-explicit", customer: "alice", quantity: 1,
    seats: seatMap("A3", "D3"),
  });
  const paid = await office.apply("/self/combo-order", "alice", {
    id: "co-rel-2", hold: "ch-rel-2", paid: 6000, paymentReference: "bank-rel-2",
  });
  assert.deepEqual(paid.orders.map((x: { paid: number }) => x.paid), [3000, 3000]);

  // 别人不能撤回我的联票预留。
  await office.reject("/self/combo-release", "bob", { id: "ch-rel-2" }, "forbidden", 403);
  assert.equal((await office.read("/finance/audit", "finance")).valid, true);
});

test("优惠额字段建品、/inventory?combo 双场看板与 orderId 查询别名兼容", async t => {
  const office = await station();
  t.after(office.close);
  await comboWorld(office);
  // 只给整包优惠额（单场合计 7500 - 1500 = 6000）。
  const combo = await office.apply("/program/combos", "program", {
    id: "combo-disc", title: "优惠字段联票", sessions: ["dual-a", "dual-b"], discount: 1500,
  });
  assert.equal(combo.price, 6000);
  assert.deepEqual(combo.legs.map((x: { share: number }) => x.share), [2800, 3200]);
  office.advance(sale);

  // 既有库存入口带 combo 参数时返回联票双场看板。
  const board = await office.read("/inventory?combo=combo-disc");
  assert.equal(board.price, 6000);
  assert.equal(board.legs.length, 2);
  assert.equal(board.legs[0].refundAmount, 2800);

  await office.apply("/self/combo-hold", "alice", {
    id: "ch-d", combo: "combo-disc", customer: "alice", quantity: 1, seats: seatMap("A1", "D1"),
  });
  // 票券风格别名路径付款。
  await office.apply("/self/combo-ticket-order", "alice", {
    id: "co-d", hold: "ch-d", paid: 6000, paymentReference: "bank-d",
  });
  // 查询参数兼容 orderId。
  const view = await office.read("/self/combo?orderId=co-d", "alice");
  assert.equal(view.status, "active");
  assert.equal(view.credentials.length, 2);
  assert.equal((await office.read("/finance/audit", "finance")).valid, true);
});

test("未指定座位时按偏好自动配座；一场满座则联票整体失败且不占另一场", async t => {
  const office = await station();
  t.after(office.close);
  await comboWorld(office);
  await makeCombo(office, "combo-auto", ["dual-a", "dual-b"], 6000);
  office.advance(sale);

  // 鲍勃的单场票占满 dual-b 的四个座位。
  await office.apply("/self/hold", "bob", {
    id: "bob-d-all", customer: "bob", session: "dual-b", quantity: 4,
    seats: ["D1", "D2", "D3", "D4"],
  });

  // 爱丽丝不选座：第一场可自动配座，第二场配不出 → 整笔失败。
  await office.reject("/self/combo-hold", "alice", {
    id: "ch-auto-fail", combo: "combo-auto", customer: "alice", quantity: 1,
  }, "no_suitable_seat", 409);
  const invA = await office.read("/inventory?session=dual-a");
  assert.ok(invA.free.some((x: { id: string }) => x.id === "A1"));
  assert.equal(invA.free.length, 5);

  // 释放后两场都能自动配出相邻双座。
  await office.apply("/self/release", "bob", { id: "bob-d-all" });
  const held = await office.apply("/self/combo-hold", "alice", {
    id: "ch-auto-2", combo: "combo-auto", customer: "alice", quantity: 2,
  });
  assert.deepEqual(held.legs[0].seats, ["A1", "A2"]);
  assert.deepEqual(held.legs[1].seats, ["D1", "D2"]);
  assert.equal((await office.read("/finance/audit", "finance")).valid, true);
});
