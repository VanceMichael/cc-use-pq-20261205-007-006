import type { Combo, ComboHold, ComboSale, Order, State, Ticket } from "../kernel/state.js";
import { amount, blocked, forbidden, get, id, integer, invalid, object, text, timestamp, within } from "../kernel/validation.js";
import { screenById, screening } from "../program/calendar.js";
import { available, effectiveHold, propose } from "./inventory.js";
import { verifyAccess, voucherDiscount } from "./benefits.js";
import { confirm as confirmSingle, createHold, customerRefund, releaseHold, refundOrder } from "./orders.js";
import { ledger } from "../accounts/ledger.js";

const COMBO_MAX_QTY = 6;
/** 联票编号上限留足分场派生编号（-1/-2）仍满足全局编号格式的 63 字符上限。 */
const COMBO_ID_MAX = 61;

function asObject(input: unknown): Record<string, unknown> {
  return object(input);
}

/** 最大余数法把整包价按两场单票价比例分摊，保证分摊之和恰为包价且不超过各场原价。 */
export function allocateShares(listPrices: [number, number], total: number): [number, number] {
  const [a, b] = listPrices;
  const sum = a + b;
  if (sum === 0) {
    return [0, 0];
  }
  if (total >= sum) {
    return [a, b];
  }
  const rawA = (total * a) / sum;
  const rawB = (total * b) / sum;
  const out: [number, number] = [Math.floor(rawA), Math.floor(rawB)];
  let remainder = total - out[0] - out[1];
  const fractions: Array<[number, number]> = [[0, rawA - out[0]], [1, rawB - out[1]]];
  fractions.sort((x, y) => y[1] - x[1]);
  for (const [index] of fractions) {
    if (remainder <= 0) {
      break;
    }
    out[index] += 1;
    remainder -= 1;
  }
  return out;
}

interface ParsedComboInput {
  id: string;
  title: string;
  theme: string;
  sessions: string[];
  explicitShares: Array<number | null>;
  price: number | null;
  bundleDiscount: number | null;
  createdAt: number;
}

function parseComboInput(input: unknown, at: number): ParsedComboInput {
  const data = asObject(input);
  const key = id(data.id ?? data.comboId ?? data.product, "联票编号");
  if (key.length > 63) {
    invalid("联票编号最长 63 个字符");
  }
  const titleSource = data.title ?? data.name ?? data.subject ?? data.theme;
  const title = typeof titleSource === "string" && titleSource.trim()
    ? text(titleSource, "联票名称")
    : `同主题联票 ${key}`;
  const themeSource = data.theme ?? data.topic ?? title;
  const theme = typeof themeSource === "string" && themeSource.trim() ? text(themeSource, "主题", 120) : title;

  const sessions: string[] = [];
  const explicitShares: Array<number | null> = [];
  const rawLegs = data.legs ?? data.items ?? data.groups;
  if (Array.isArray(rawLegs)) {
    for (const item of rawLegs) {
      if (typeof item === "string") {
        sessions.push(id(item, "联票场次"));
        explicitShares.push(null);
      } else if (item && typeof item === "object") {
        const leg = item as Record<string, unknown>;
        const session = leg.session ?? leg.sessionId ?? leg.id ?? leg.show;
        sessions.push(id(session, "联票场次"));
        const share = leg.allocation ?? leg.share ?? leg.amount ?? leg.price ?? leg.attribution;
        explicitShares.push(share === null || share === undefined ? null : amount(share, "场次归属金额"));
      } else {
        invalid("联票场次须为场次编号或场次对象");
      }
    }
  }
  const rawSessions = data.sessions ?? data.sessionIds ?? data.sessionList ?? data.pair;
  if (Array.isArray(rawSessions)) {
    for (const item of rawSessions) {
      sessions.push(id(item, "联票场次"));
      explicitShares.push(null);
    }
  }
  if (sessions.length !== 2) {
    invalid("一张联票须恰好包含两场不同场次");
  }
  if (new Set(sessions).size !== 2) {
    invalid("联票的两场须为不同场次");
  }
  const priceRaw = data.price ?? data.total ?? data.totalPrice ?? data.packagePrice ?? data.comboPrice ?? data.amount;
  const price = priceRaw === null || priceRaw === undefined ? null : amount(priceRaw, "联票总价");
  const discountRaw = data.discount ?? data.bundleDiscount ?? data.discountAmount ?? data.saving;
  const bundleDiscount = discountRaw === null || discountRaw === undefined ? null : amount(discountRaw, "联票优惠额");
  return { id: key, title, theme, sessions, explicitShares, price, bundleDiscount, createdAt: at };
}

export function createCombo(s: State, input: unknown, at: number): Combo {
  const parsed = parseComboInput(input, at);
  if (s.combos.some(x => x.id === parsed.id)) {
    blocked("combo_exists", "联票产品编号已使用");
  }
  const shows = parsed.sessions.map(key => screening(s, key));
  for (const show of shows) {
    if (show.status !== "published") {
      blocked("combo_session_not_published", "联票两场都须是已发布场次", { session: show.id, status: show.status });
    }
  }
  const listPrices: [number, number] = [shows[0].price, shows[1].price];
  const listTotal = listPrices[0] + listPrices[1];
  let shares: [number, number];
  const [explicitA, explicitB] = parsed.explicitShares;
  if (explicitA !== null || explicitB !== null) {
    if (explicitA === null || explicitB === null) {
      invalid("两场的归属金额须同时提供");
    }
    shares = [explicitA, explicitB];
    const explicitSum = shares[0] + shares[1];
    if (parsed.price !== null && parsed.price !== explicitSum) {
      blocked("combo_allocation_mismatch", "两场归属金额之和须等于联票总价", { expected: parsed.price, actual: explicitSum });
    }
  } else {
    const derivedFromDiscount = parsed.bundleDiscount === null
      ? listTotal
      : listTotal - parsed.bundleDiscount;
    if (derivedFromDiscount < 0) {
      blocked("combo_discount_too_high", "联票优惠不能超过两场单场票价之和");
    }
    const price = parsed.price ?? derivedFromDiscount;
    if (price > listTotal) {
      blocked("combo_price_too_high", "联票总价不能高于两场单场票价之和", { listTotal, price });
    }
    shares = allocateShares(listPrices, price);
  }
  const price = parsed.price ?? shares[0] + shares[1];
  const combo: Combo = {
    id: parsed.id,
    title: parsed.title,
    theme: parsed.theme,
    price,
    listTotal,
    discount: listTotal - price,
    legs: [
      { session: parsed.sessions[0], share: shares[0], listPrice: listPrices[0] },
      { session: parsed.sessions[1], share: shares[1], listPrice: listPrices[1] },
    ],
    createdAt: parsed.createdAt,
  };
  s.combos.push(combo);
  return combo;
}

interface QuoteLeg {
  session: string;
  filmId: string;
  film: string;
  start: number;
  end: number;
  site: string;
  city: string;
  venue: string;
  screen: string;
  kind: "indoor" | "outdoor";
  format: string;
  audience: string;
  minimumAge: number;
  status: string;
  open: boolean;
  listPrice: number;
  allocation: number;
  refundAmount: number;
  seats: unknown[];
  standing: number | null;
  available: number;
}

function quoteLeg(s: State, combo: Combo, index: 0 | 1, at: number, withSeats: boolean): QuoteLeg {
  const quote = combo.legs[index];
  const show = screening(s, quote.session);
  const venue = screenById(s, show.screen);
  const film = get(s.films, row => row.id === show.film, "影片");
  const stock = available(s, show, at);
  const open = show.status === "published" && within(show.saleStart, show.saleEnd, at);
  return {
    session: show.id,
    filmId: show.film,
    film: film.title,
    start: show.start,
    end: show.end,
    site: venue.site,
    city: venue.city,
    venue: venue.title,
    screen: venue.id,
    kind: venue.kind,
    format: show.format,
    audience: show.audience,
    minimumAge: show.minimumAge,
    status: show.status,
    open,
    listPrice: quote.listPrice,
    allocation: quote.share,
    refundAmount: quote.share,
    seats: open && withSeats ? stock.free : [],
    standing: venue.kind === "outdoor" ? (open ? stock.standing : null) : null,
    available: open ? (venue.kind === "outdoor" ? stock.standing : stock.free.length) : 0,
  };
}

export function comboQuote(s: State, comboId: string, at: number, withSeats = true) {
  const combo = get(s.combos, row => row.id === comboId, "联票");
  const legs = [quoteLeg(s, combo, 0, at, withSeats), quoteLeg(s, combo, 1, at, withSeats)];
  return {
    id: combo.id,
    title: combo.title,
    theme: combo.theme,
    price: combo.price,
    totalPrice: combo.price,
    listTotal: combo.listTotal,
    discount: combo.discount,
    bundleDiscount: combo.discount,
    currency: "CNY",
    legs,
    refundTerms: "联票优惠在购票时按两场冻结归属金额；任一场被撤销时仅退还该场归属现金及对应券补贴，另一场凭据继续有效；两家影院事后调整单场票价不影响已购联票退款。",
  };
}

export function listCombos(s: State, at: number, city?: string) {
  return s.combos
    .map(combo => comboQuote(s, combo.id, at, false))
    .filter(quote => city === undefined || quote.legs.some(leg => leg.city === city))
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function listComboProducts(s: State, at: number) {
  return s.combos.map(combo => ({
    ...comboQuote(s, combo.id, at, true),
    sales: s.comboSales.filter(x => x.combo === combo.id).length,
    holds: s.comboHolds.filter(x => x.combo === combo.id && x.status === "held").length,
  }));
}

/** 把多种座位表达归一化为 场次编号 -> 座位号列表。 */
function parseSeatMap(data: Record<string, unknown>, combo: Combo): Map<string, string[]> {
  const result = new Map<string, string[]>();
  const put = (session: unknown, seats: unknown) => {
    const key = id(session, "联票场次");
    const list = Array.isArray(seats)
      ? seats.map(seat => id(seat, "座号"))
      : [];
    if (result.has(key)) {
      invalid("联票同一场次的座位重复提交");
    }
    result.set(key, list);
  };
  const seatObject = data.seats ?? data.seatMap ?? data.seatGroups;
  if (seatObject && typeof seatObject === "object" && !Array.isArray(seatObject)) {
    for (const [key, value] of Object.entries(seatObject as Record<string, unknown>)) {
      const resolved = combo.legs.some(leg => leg.session === key)
        ? key
        : key === "0" || key === "1" ? combo.legs[Number(key)].session : key;
      put(resolved, value);
    }
  } else if (Array.isArray(seatObject)) {
    if (seatObject.length === 2 && seatObject.every(group => Array.isArray(group))) {
      combo.legs.forEach((leg, i) => put(leg.session, seatObject[i]));
    } else {
      invalid("联票座位须按两场分别给出");
    }
  }
  const legInput = data.legs ?? data.items;
  if (Array.isArray(legInput)) {
    for (const item of legInput) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const leg = item as Record<string, unknown>;
        const session = leg.session ?? leg.sessionId ?? leg.id;
        const seats = leg.seats ?? leg.seatIds ?? leg.seatList ?? [];
        put(session, seats);
      }
    }
  }
  return result;
}

export function isComboRequest(input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return false;
  }
  const data = input as Record<string, unknown>;
  return data.combo !== undefined || data.comboId !== undefined || data.product !== undefined
    || (Array.isArray(data.legs) && data.legs.length === 2);
}

export function createComboHold(s: State, input: unknown, requestedBy?: string, atOverride?: number): ComboHold {
  const data = asObject(input);
  const key = id(data.id, "联票预留");
  if (key.length > COMBO_ID_MAX) {
    invalid("联票预留编号过长");
  }
  if (s.comboHolds.some(x => x.id === key)) {
    blocked("combo_hold_exists", "联票预留编号已使用");
  }
  const comboId = id(data.combo ?? data.comboId ?? data.product, "联票产品");
  const combo = get(s.combos, row => row.id === comboId, "联票");
  const at = atOverride ?? timestamp(data.at, "预留时间");
  const customer = id(data.customer ?? requestedBy, "观众");
  if (requestedBy !== undefined && requestedBy !== customer) {
    forbidden("联票预留与当前观众不一致");
  }
  const quantity = integer(data.quantity ?? 1, "票数", 1, COMBO_MAX_QTY);
  const voucherId = data.voucher === null || data.voucher === undefined ? null : id(data.voucher, "消费券");
  const seatMap = parseSeatMap(data, combo);
  const preference: "regular" | "accessible" =
    data.preference === "accessible" || data.seatPreference === "accessible" || data.prefer === "accessible"
      ? "accessible" : "regular";

  const shows = combo.legs.map(leg => screening(s, leg.session));
  for (const show of shows) {
    if (show.status !== "published" || !within(show.saleStart, show.saleEnd, at)) {
      blocked("sales_closed", `场次 ${show.id} 不在开放办理窗口`);
    }
    verifyAccess(s, show, customer, null, at);
  }

  // 消费券只能落在与券同城市且有归属金额的那一场；先算补贴，再随该场预留登记。
  let voucherLegIndex = -1;
  let voucherDiscountTotal = 0;
  if (voucherId !== null) {
    const offer = s.vouchers.find(row => row.id === voucherId);
    for (let i = 0; i < 2; i++) {
      const subtotal = quantity * combo.legs[i].share;
      const city = screenById(s, shows[i].screen).city;
      if (offer && offer.city === city && subtotal > 0) {
        voucherLegIndex = i;
        break;
      }
    }
    if (voucherLegIndex === -1) {
      // 复用统一校验，给出 voucher_inapplicable 及同样的错误口径。
      voucherDiscount(s, shows[0], voucherId, at, quantity * combo.legs[0].share);
    } else {
      const subtotal = quantity * combo.legs[voucherLegIndex].share;
      voucherDiscountTotal = voucherDiscount(s, shows[voucherLegIndex], voucherId, at, subtotal);
    }
  }

  // 两场预留同在一个 SQLite 事务内创建；任一场座位/资格失败都会整体回滚，不会只占一场或收款。
  const legHoldEntities = combo.legs.map((leg, i) => {
    let seats: string[];
    if (seatMap.has(leg.session)) {
      seats = seatMap.get(leg.session)!;
    } else {
      // 未逐场指定座位时按偏好自动配座；任一场配不出合适位置即整体失败。
      const proposed = propose(s, shows[i], at, quantity, preference);
      if (proposed === null) {
        blocked("no_suitable_seat", `场次 ${leg.session} 没有满足要求的合适位置，联票未预留任何场次`);
      }
      seats = proposed;
    }
    return createHold(s, {
      id: `${key}-${i + 1}`,
      session: leg.session,
      customer,
      at,
      quantity,
      seats,
      pass: null,
      voucher: null,
    }, customer);
  });

  const expires = Math.min(at + 8 * 60_000, ...shows.map(show => show.saleEnd));
  const legs: ComboHold["legs"] = combo.legs.map((leg, i) => {
    const hold = legHoldEntities[i];
    hold.expires = expires;
    hold.unitPrice = leg.share;
    if (i === voucherLegIndex && voucherId !== null) {
      hold.voucher = voucherId;
      hold.discount = voucherDiscountTotal;
    }
    return {
      session: leg.session,
      hold: hold.id,
      seats: [...hold.seats],
      share: leg.share,
      subtotal: quantity * leg.share,
      discount: i === voucherLegIndex ? voucherDiscountTotal : 0,
    };
  });

  const total = quantity * combo.price;
  const hold: ComboHold = {
    id: key,
    combo: combo.id,
    customer,
    at,
    expires,
    quantity,
    voucher: voucherId,
    total,
    discount: voucherDiscountTotal,
    paid: total - voucherDiscountTotal,
    status: "held",
    legs,
  };
  s.comboHolds.push(hold);
  return hold;
}

export function releaseComboHold(s: State, key: string, customer: string, at: number): ComboHold {
  const hold = get(s.comboHolds, row => row.id === key, "联票预留");
  if (hold.customer !== customer) {
    forbidden("联票预留不属于当前观众");
  }
  if (at < hold.at || hold.status !== "held") {
    blocked("combo_hold_not_releasable", "联票预留不能撤回");
  }
  hold.status = at >= hold.expires ? "expired" : "released";
  for (const leg of hold.legs) {
    const inner = get(s.holds, row => row.id === leg.hold, "预留");
    if (inner.status === "held") {
      inner.status = at >= inner.expires ? "expired" : "released";
    }
  }
  return hold;
}

export function comboHoldView(s: State, key: string, customer?: string, at?: number) {
  const hold = get(s.comboHolds, row => row.id === key, "联票预留");
  if (customer !== undefined && hold.customer !== customer) {
    forbidden("联票预留不属于当前观众");
  }
  const now = at ?? Date.now();
  return {
    ...hold,
    legs: hold.legs.map(leg => {
      const show = screening(s, leg.session);
      return {
        ...leg,
        holdDetail: s.holds.find(row => row.id === leg.hold) ?? null,
        sessionStatus: show.status,
        sessionOpen: show.status === "published" && within(show.saleStart, show.saleEnd, now),
      };
    }),
  };
}

function paymentReferenceOf(data: Record<string, unknown>): string | null {
  const raw = data.paymentReference ?? data.paymentRef ?? data.reference ?? data.receipt;
  return raw === null || raw === undefined ? null : id(raw, "收款凭据");
}

export function confirmCombo(s: State, input: unknown, customer: string, atOverride?: number) {
  const data = asObject(input);
  const orderKey = id(data.id ?? data.orderId ?? data.order ?? data.comboOrder, "联票订单");
  if (orderKey.length > COMBO_ID_MAX) {
    invalid("联票订单编号过长");
  }
  if (s.comboSales.some(x => x.id === orderKey) || s.orders.some(x => x.id === orderKey)) {
    blocked("combo_order_exists", "联票订单编号已使用");
  }
  const holdKey = id(data.hold ?? data.comboHold ?? data.holdId, "联票预留");
  const hold = get(s.comboHolds, row => row.id === holdKey, "联票预留");
  if (hold.customer !== customer) {
    forbidden("联票预留不属于当前观众");
  }
  const at = atOverride ?? timestamp(data.at, "支付时间");
  if (at < hold.at || hold.status !== "held" || at >= hold.expires) {
    blocked("combo_hold_expired", "联票预留已失效");
  }
  const combo = get(s.combos, row => row.id === hold.combo, "联票");

  for (const leg of hold.legs) {
    const inner = get(s.holds, row => row.id === leg.hold, "预留");
    const show = screening(s, leg.session);
    if (show.status !== "published" || !within(show.saleStart, show.saleEnd, at)) {
      blocked("sales_closed", "该场已不在售票窗口或已撤销");
    }
    if (!effectiveHold(inner, at) || inner.showingRevision !== show.version) {
      blocked("hold_expired", "联票中的场次预留已失效");
    }
    verifyAccess(s, show, customer, null, at, inner.id);
  }

  const paid = amount(data.paid ?? data.amount ?? data.totalPaid, "实收");
  if (paid !== hold.paid) {
    blocked("price_changed", "实收须与联票账单相符", { expected: hold.paid });
  }
  const reference = paymentReferenceOf(data);
  if ((paid > 0) !== (reference !== null)) {
    blocked("payment_reference", "实收须有唯一凭据，免费联票不登记付款");
  }
  if (reference && (s.comboSales.some(x => x.paymentReference === reference)
      || s.orders.some(x => x.paymentReference === reference))) {
    blocked("payment_reference", "收款凭据已使用");
  }

  const saleLegs: ComboSale["legs"] = [];
  const orders: Order[] = [];
  const tickets: Ticket[] = [];
  hold.legs.forEach((leg, i) => {
    const inner = get(s.holds, row => row.id === leg.hold, "预留");
    const show = screening(s, leg.session);
    const legOrderId = `${orderKey}-${i + 1}`;
    if (s.orders.some(x => x.id === legOrderId)) {
      blocked("order_exists", "联票分场订单编号已使用");
    }
    const legPaid = leg.subtotal - leg.discount;
    const legTickets: Ticket[] = Array.from({ length: hold.quantity }, (_, j) => ({
      id: `${legOrderId}~${j + 1}`,
      session: show.id,
      order: legOrderId,
      seat: inner.seats[j] ?? null,
      status: "valid",
      admittedAt: null,
      entrance: null,
    }));
    const order: Order = {
      id: legOrderId,
      hold: inner.id,
      session: show.id,
      customer,
      at,
      subtotal: leg.subtotal,
      discount: leg.discount,
      paid: legPaid,
      paymentReference: legPaid > 0 ? reference : null,
      pass: null,
      voucher: inner.voucher,
      ticketIds: legTickets.map(ticket => ticket.id),
      status: "active",
      refundedAt: null,
      refundReason: null,
    };
    inner.status = "consumed";
    s.orders.push(order);
    s.tickets.push(...legTickets);
    ledger(s, order, at, "payment");
    orders.push(order);
    tickets.push(...legTickets);
    saleLegs.push({
      session: show.id,
      hold: inner.id,
      order: legOrderId,
      seats: [...inner.seats],
      share: leg.share,
      subtotal: leg.subtotal,
      discount: leg.discount,
      paid: legPaid,
      refund: legPaid,
    });
  });

  const sale: ComboSale = {
    id: orderKey,
    hold: hold.id,
    combo: combo.id,
    customer,
    at,
    quantity: hold.quantity,
    total: hold.total,
    discount: hold.discount,
    paid: hold.paid,
    paymentReference: reference,
    voucher: hold.voucher,
    status: "active",
    refundedAt: null,
    refundReason: null,
    legs: saleLegs,
  };
  hold.status = "consumed";
  s.comboSales.push(sale);
  // 同时给出聚合本身与既有 {order,tickets} 风格的分组，便于接入方按任一约定读取。
  return { ...sale, combo: sale, sale, orders, tickets };
}

export function comboLiveStatus(s: State, sale: ComboSale): ComboSale["status"] {
  const statuses = sale.legs.map(leg => get(s.orders, row => row.id === leg.order, "订单").status);
  if (statuses.every(status => status === "refunded")) {
    return "refunded";
  }
  if (statuses.some(status => status === "refunded")) {
    return "partial_refunded";
  }
  return "active";
}

export function comboView(s: State, saleId: string, customer?: string) {
  const sale = get(s.comboSales, row => row.id === saleId, "联票订单");
  if (customer !== undefined && sale.customer !== customer) {
    forbidden("联票订单不属于当前观众");
  }
  const product = get(s.combos, row => row.id === sale.combo, "联票产品");
  const legs = sale.legs.map(leg => {
    const order = get(s.orders, row => row.id === leg.order, "订单");
    const show = screening(s, leg.session);
    const venue = screenById(s, show.screen);
    const film = get(s.films, row => row.id === show.film, "影片");
    const legTickets = s.tickets.filter(ticket => ticket.order === order.id);
    const entries = s.entries.filter(entry => entry.order === order.id);
    const refunded = order.status === "refunded";
    return {
      session: show.id,
      filmId: film.id,
      film: film.title,
      start: show.start,
      end: show.end,
      site: venue.site,
      city: venue.city,
      venue: venue.title,
      screen: venue.id,
      format: show.format,
      audience: show.audience,
      minimumAge: show.minimumAge,
      sessionStatus: show.status,
      closedReason: show.closedReason,
      order: order.id,
      hold: leg.hold,
      seats: [...leg.seats],
      allocation: {
        perTicket: leg.share,
        subtotal: leg.subtotal,
        discount: leg.discount,
        paid: leg.paid,
      },
      tickets: legTickets.map(ticket => ({
        id: ticket.id,
        seat: ticket.seat,
        status: ticket.status,
        admittedAt: ticket.admittedAt,
        entrance: ticket.entrance,
      })),
      admitted: legTickets.filter(ticket => ticket.status === "scanned").length,
      entries: entries.map(({ kind, amount, sponsor, at: entryAt, site, statement }) =>
        ({ kind, amount, sponsor, at: entryAt, site, statement })),
      refund: {
        state: refunded ? "refunded" : "none",
        promisedCash: leg.refund,
        promisedSubsidy: leg.discount,
        cashRefunded: refunded ? order.paid : 0,
        subsidyRefunded: refunded ? order.discount : 0,
        at: order.refundedAt,
        reason: order.refundReason,
      },
      usable: show.status === "published" && order.status === "active",
    };
  });
  const status = comboLiveStatus(s, sale);
  const credentials = legs.map(leg => ({
    session: leg.session,
    ticketIds: leg.tickets.map(ticket => ticket.id),
    usable: leg.usable,
    state: leg.sessionStatus === "cancelled"
      ? "cancelled"
      : leg.admitted > 0 ? "used" : leg.usable ? "valid" : "inactive",
    refundCash: leg.refund.state === "refunded" ? leg.refund.cashRefunded : leg.refund.promisedCash,
    refundSubsidy: leg.refund.state === "refunded" ? leg.refund.subsidyRefunded : leg.refund.promisedSubsidy,
  }));
  const refundedLegs = legs.filter(leg => leg.refund.state === "refunded");
  return {
    id: sale.id,
    combo: { id: product.id, title: product.title, theme: product.theme, price: product.price },
    customer: sale.customer,
    at: sale.at,
    quantity: sale.quantity,
    total: sale.total,
    discount: sale.discount,
    paid: sale.paid,
    paymentReference: sale.paymentReference,
    voucher: sale.voucher,
    status,
    refundedAt: sale.refundedAt,
    refundReason: sale.refundReason,
    legs,
    credentials,
    summary: {
      usableSessions: legs.filter(leg => leg.usable).map(leg => leg.session),
      cancelledSessions: legs.filter(leg => leg.sessionStatus === "cancelled").map(leg => leg.session),
      totalRefundCash: refundedLegs.reduce((sum, leg) => sum + leg.refund.cashRefunded, 0),
      totalRefundSubsidy: refundedLegs.reduce((sum, leg) => sum + leg.refund.subsidyRefunded, 0),
      promisedRefundCash: legs.reduce((sum, leg) => sum + leg.refund.promisedCash, 0),
      promisedRefundSubsidy: legs.reduce((sum, leg) => sum + leg.refund.promisedSubsidy, 0),
    },
  };
}

export function listCustomerCombos(s: State, customer: string) {
  return s.comboSales
    .filter(sale => sale.customer === customer)
    .map(sale => comboView(s, sale.id, customer))
    .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
}

export function comboCustomerRefund(s: State, input: unknown, customer: string, atOverride?: number) {
  const data = asObject(input);
  const saleId = id(data.id ?? data.orderId ?? data.comboOrderId ?? data.comboOrder, "联票订单");
  const sale = get(s.comboSales, row => row.id === saleId, "联票订单");
  if (sale.customer !== customer) {
    forbidden("联票订单不属于当前观众");
  }
  const at = atOverride ?? timestamp(data.at, "退款时间");
  const reason = text(data.reason ?? data.reasonText ?? data.note, "退款原因");
  const activeOrders = sale.legs
    .map(leg => get(s.orders, row => row.id === leg.order, "订单"))
    .filter(order => order.status === "active");
  if (activeOrders.length === 0) {
    blocked("combo_refund_closed", "联票两场均已退款");
  }
  const refunds = activeOrders.map(order => refundOrder(s, order, at, reason, false));
  sale.status = comboLiveStatus(s, sale);
  sale.refundedAt = at;
  sale.refundReason = reason;
  const view = comboView(s, sale.id, customer);
  return { ...view, combo: view, refunds };
}

/** 复用既有 /self/hold 入口：携带联票字段或联票预留号时走联票原子流程。 */
export function holdOrCombo(s: State, input: unknown, customer: string) {
  if (isComboRequest(input)) {
    return createComboHold(s, input, customer);
  }
  return createHold(s, input, customer);
}

/** 复用既有 /self/order 入口：hold 指向联票预留或请求体带联票字段时确认联票。 */
export function orderOrCombo(s: State, input: unknown, customer: string) {
  const data = asObject(input);
  const holdId = typeof data.hold === "string" ? data.hold
    : typeof data.comboHold === "string" ? data.comboHold
    : typeof data.holdId === "string" ? data.holdId : "";
  if (isComboRequest(input) || s.comboHolds.some(row => row.id === holdId)) {
    return confirmCombo(s, input, customer);
  }
  return confirmSingle(s, input, customer);
}

/** 复用既有 /self/refund 入口：订单号是联票订单时整包办理。 */
export function refundOrCombo(s: State, input: unknown, customer: string) {
  const data = asObject(input);
  const saleId = typeof data.id === "string" ? data.id
    : typeof data.orderId === "string" ? data.orderId
    : typeof data.comboOrderId === "string" ? data.comboOrderId : "";
  if (s.comboSales.some(row => row.id === saleId)) {
    return comboCustomerRefund(s, input, customer);
  }
  return customerRefund(s, input, customer);
}

/** 复用既有 /self/release 入口：预留号是联票预留时同时释放两场预留。 */
export function releaseOrCombo(s: State, key: string, customer: string, at: number) {
  if (s.comboHolds.some(row => row.id === key)) {
    return releaseComboHold(s, key, customer, at);
  }
  return releaseHold(s, key, customer, at);
}
