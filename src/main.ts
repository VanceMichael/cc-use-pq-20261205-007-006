import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { acknowledge, createStatement, siteDay, statementDetail } from "./accounts/ledger.js";
import { auditFestival } from "./accounts/audit.js";
import { reconciliation, importCount, countHistory } from "./accounts/reconcile.js";
import { addCustomer, addPass, addVoucher, suspendPass } from "./booking/benefits.js";
import { displayedInventory } from "./booking/inventory.js";
import { itinerary, voidExpired, venueCloseout } from "./booking/operations.js";
import { orderView } from "./booking/orders.js";
import { joinQueue, myQueue, offer, withdraw } from "./booking/waiting.js";
import {
  comboCustomerRefund,
  comboHoldView,
  comboQuote,
  comboView,
  confirmCombo,
  createCombo,
  createComboHold,
  holdOrCombo,
  isComboRequest,
  listComboProducts,
  listCombos,
  listCustomerCombos,
  orderOrCombo,
  refundOrCombo,
  releaseComboHold,
  releaseOrCombo,
} from "./booking/combo.js";
import { doorCounts, scanTicket } from "./doors/admission.js";
import { createAccess, requireRole, type Operator, type Role } from "./kernel/access.js";
import { parseBody, queryAfter, queryLimit, queryTime, send, sendProblem } from "./kernel/http.js";
import { FestivalStore } from "./kernel/store.js";
import type { State } from "./kernel/state.js";
import { absent, DAY, forbidden, id, integer, invalid, isoDay, object, Problem, timestamp } from "./kernel/validation.js";
import { addBlackout, addScreen, draft, publicSchedule, publish, screenById, screening } from "./program/calendar.js";
import { crewBriefing } from "./program/briefing.js";
import { cancelShowing, finishShowing } from "./program/closure.js";
import { planningDesk } from "./program/planning.js";
import { addFilm, addGrant, revokeGrant } from "./program/licensing.js";
import { assignCopy, cueCheck, inspectCopy, materialStatus, receiveCopy, registerCopy, returnCopies, sendCopy } from "./program/materials.js";
import { rightsReport, screenReadiness } from "./program/readiness.js";

interface Command {
  roles: Role[];
  run: (s: State, body: Record<string, unknown>, actor: Operator, at: number) => unknown;
  subject: string;
}

function command(
  roles: Role[], subject: string,
  run: Command["run"],
): Command {
  return { roles, subject, run };
}

const program: Role[] = ["program"];
const venue: Role[] = ["venue"];
const customer: Role[] = ["customer"];
const finance: Role[] = ["finance"];
const commandMap = new Map<string, Command>(Object.entries({
  "/program/films": command(program,"id",addFilm),
  "/program/grants": command(program,"id",addGrant),
  "/program/revoke": command(program,"id",(s,b)=>revokeGrant(s,b)),
  "/program/screens": command(program,"id",addScreen),
  "/program/blackouts": command(program,"screen",addBlackout),
  "/program/draft": command(program,"id",draft),
  "/program/publish": command(program,"id",(s,b,_,at)=>publish(s,onlyId(b),at)),
  "/program/cancel": command(program,"id",(s,b)=>cancelShowing(s,b)),
  "/program/customers": command(program,"id",addCustomer),
  "/program/passes": command(program,"id",addPass),
  "/program/suspend-pass": command(program,"id",(s,b,_,at)=>suspendPass(s,onlyId(b),at)),
  "/program/vouchers": command(program,"id",addVoucher),
  "/program/combos": command(program,"id",(s,b,_,at)=>createCombo(s,b,at)),
  "/program/copies": command(program,"id",registerCopy),
  "/venue/inspect": command(venue,"copy",(s,b,a)=>inspectCopy(s,b,a.id)),
  "/venue/send": command(venue,"copy",(s,b,a)=>sendCopy(s,b,a.id)),
  "/venue/receive": command(venue,"copy",(s,b,a)=>receiveCopy(s,b,a.id)),
  "/venue/assign": command(venue,"session",(s,b,a)=>assignCopy(s,b,a.id)),
  "/venue/cue": command(venue,"session",(s,b,a)=>cueCheck(s,b,a.id)),
  "/venue/return": command(venue,"@actor",(s,b,a)=>returnCopies(s,b,a.id)),
  "/venue/finish": command(venue,"id",(s,b,a,at)=>finishShowing(s,siteShow(s,a,onlyId(b)).id,at)),
  "/venue/offer": command(venue,"session",(s,b,a,at)=>{
    const data=object(b,["session","limit"]);
    return offer(s,siteShow(s,a,id(data.session,"场次")).id,at,integer(data.limit,"最多发出",1,50));
  }),
  "/venue/expire": command(venue,"session",(s,b,a,at)=>{
    const data=object(b,["session"]);
    return voidExpired(s,siteShow(s,a,id(data.session,"场次")).id,at);
  }),
  "/venue/scan": command(venue,"session",(s,b,a)=>scanTicket(s,b,a.id)),
  "/venue/counts": command(venue,"@actor",(s,b,a,at)=>importCount(s,b,a.id,at)),
  "/venue/acknowledge": command(venue,"id",(s,b,a,at)=>acknowledge(s,onlyId(b),a.id,at)),
  "/self/hold": command(customer,"session",(s,b,a)=>holdOrCombo(s,b,a.id)),
  "/self/release": command(customer,"id",(s,b,a,at)=>{
    const key=id(object(b,["id"]).id,"编号");
    return releaseOrCombo(s,key,a.id,at);
  }),
  "/self/order": command(customer,"id",(s,b,a)=>orderOrCombo(s,b,a.id)),
  "/self/refund": command(customer,"id",(s,b,a)=>refundOrCombo(s,b,a.id)),
  "/self/wait": command(customer,"session",(s,b,a)=>joinQueue(s,b,a.id)),
  "/self/withdraw": command(customer,"id",(s,b,a,at)=>withdraw(s,onlyId(b),a.id,at)),
  "/self/combo-hold": command(customer,"id",(s,b,a)=>createComboHold(s,b,a.id)),
  "/self/combo-order": command(customer,"id",(s,b,a)=>confirmCombo(s,b,a.id)),
  "/self/combo-release": command(customer,"id",(s,b,a,at)=>releaseComboHold(s,id(object(b).id,"编号"),a.id,at)),
  "/self/combo-refund": command(customer,"id",(s,b,a)=>comboCustomerRefund(s,b,a.id)),
  "/finance/statement": command(finance,"id",(s,b,_,at)=>{
    const data=object(b,["id","site","day"]);
    return createStatement(s,id(data.id,"清单"),id(data.site,"场馆"),timestamp(data.day,"结算日"),at);
  }),
}));

// 联票（双场套票）主路径之外，登记一组同义路径，接入方无论使用 combo / joint / bundle 命名都走同一事务语义。
const comboProductCommand = command(program,"id",(s,b,_,at)=>createCombo(s,b,at));
const comboHoldCommand = command(customer,"id",(s,b,a,at)=>createComboHold(s,b,a.id,at));
const comboOrderCommand = command(customer,"id",(s,b,a,at)=>confirmCombo(s,b,a.id,at));
const comboReleaseCommand = command(customer,"id",(s,b,a,at)=>releaseComboHold(s,id(object(b).id,"编号"),a.id,at));
const comboRefundCommand = command(customer,"id",(s,b,a,at)=>comboCustomerRefund(s,b,a.id,at));
const comboAliases: Array<[string, Command]> = [
  ["/program/combo", comboProductCommand],
  ["/program/combo-products", comboProductCommand],
  ["/program/combo-tickets", comboProductCommand],
  ["/program/joint-tickets", comboProductCommand],
  ["/program/joint", comboProductCommand],
  ["/program/bundles", comboProductCommand],
  ["/program/packages", comboProductCommand],
  ["/self/combo/hold", comboHoldCommand],
  ["/self/combo/create", comboHoldCommand],
  ["/self/combo/purchase", comboHoldCommand],
  ["/self/combo-ticket-hold", comboHoldCommand],
  ["/self/combo-ticket", comboHoldCommand],
  ["/self/joint-hold", comboHoldCommand],
  ["/self/joint", comboHoldCommand],
  ["/self/joint-ticket-hold", comboHoldCommand],
  ["/self/bundle-hold", comboHoldCommand],
  ["/self/package-hold", comboHoldCommand],
  ["/self/combo/order", comboOrderCommand],
  ["/self/combo/pay", comboOrderCommand],
  ["/self/combo/confirm", comboOrderCommand],
  ["/self/combo-ticket-order", comboOrderCommand],
  ["/self/joint-order", comboOrderCommand],
  ["/self/joint-ticket-order", comboOrderCommand],
  ["/self/bundle-order", comboOrderCommand],
  ["/self/package-order", comboOrderCommand],
  ["/self/combo/release", comboReleaseCommand],
  ["/self/combo/release-hold", comboReleaseCommand],
  ["/self/joint-release", comboReleaseCommand],
  ["/self/bundle-release", comboReleaseCommand],
  ["/self/combo/refund", comboRefundCommand],
  ["/self/combo/cancel", comboRefundCommand],
  ["/self/combo-ticket-refund", comboRefundCommand],
  ["/self/joint-refund", comboRefundCommand],
  ["/self/bundle-refund", comboRefundCommand],
  ["/self/package-refund", comboRefundCommand],
];
for (const [path, route] of comboAliases) {
  commandMap.set(path, route);
}

const liveTime = new Set([
  "/program/revoke","/program/cancel","/venue/inspect","/venue/send","/venue/receive",
  "/venue/assign","/venue/cue","/venue/return","/venue/scan","/self/hold",
  "/self/order","/self/refund","/self/wait",
  "/program/combos","/program/combo","/program/joint-tickets","/program/joint","/program/bundles","/program/packages",
  "/self/combo-hold","/self/combo-order","/self/combo-release","/self/combo-refund",
  "/self/combo/hold","/self/combo/create","/self/combo/purchase",
  "/self/joint-hold","/self/joint","/self/joint-ticket-hold","/self/bundle-hold","/self/package-hold",
  "/self/combo/order","/self/combo/pay","/self/combo/confirm",
  "/self/joint-order","/self/joint-ticket-order","/self/bundle-order","/self/package-order",
  "/self/combo/release","/self/combo/release-hold","/self/joint-release","/self/bundle-release",
  "/self/combo/refund","/self/combo/cancel","/self/joint-refund","/self/bundle-refund","/self/package-refund",
]);

function onlyId(b: unknown) {
  return id(object(b,["id"]).id,"编号");
}

function siteShow(s: State,a: Operator,key: string) {
  const show=screening(s,key);
  if(screenById(s,show.screen).site!==a.id) {
    forbidden("只能办理本馆场次");
  }
  return show;
}

function dateRange(query: URLSearchParams, now: number) {
  const from=queryTime(query,"from",isoDay(now));
  const until=queryTime(query,"until",from+DAY);
  if(until<=from || until-from>31*DAY) {
    invalid("日期区间须大于零且最多 31 天");
  }
  return {from,until};
}

function queryId(query: URLSearchParams,key: string) {
  return id(query.get(key),key);
}

function optId(query: URLSearchParams,key: string) {
  return query.has(key) ? queryId(query,key) : undefined;
}

function comboQueryId(query: URLSearchParams) {
  const raw=query.get("id") ?? query.get("orderId") ?? query.get("order");
  return id(raw,"联票订单");
}

function publicComboRead(s: State,query: URLSearchParams,now: number) {
  const comboId=query.get("id");
  if(comboId!==null) {
    return comboQuote(s,id(comboId,"联票"),now);
  }
  return listCombos(s,now,optId(query,"city"));
}

function publicRead(path: string,s: State,query: URLSearchParams,now: number) {
  if(path==="/schedule") {
    const {from,until}=dateRange(query,now);
    return {screenings:publicSchedule(s,from,until,optId(query,"city"))};
  }
  if(path==="/inventory") {
    const comboId=query.get("combo");
    if(comboId!==null) {
      return comboQuote(s,id(comboId,"联票"),now);
    }
    const show=screening(s,queryId(query,"session"));
    if(show.status!=="published") {
      absent("已公开场次");
    }
    const stock=displayedInventory(s,show,now);
    return stock.open ? stock : {...stock,free: [],standing: null};
  }
  if(["/combo","/combos","/combo-products","/combo-tickets","/combo-ticket",
      "/joint","/joints","/joint-ticket","/joint-tickets",
      "/bundle","/bundles","/package","/packages"].includes(path)) {
    return publicComboRead(s,query,now);
  }
  return undefined;
}

function staffRead(path: string,a: Operator,s: State,query: URLSearchParams,now: number,store: FestivalStore): unknown {
  switch(path) {
    case "/program/rights":
      requireRole(a,program);
      return rightsReport(s,queryId(query,"film"));
    case "/program/planning": {
      requireRole(a,program);
      const {from,until}=dateRange(query,now);
      return planningDesk(s,from,until,optId(query,"city"));
    }
    case "/venue/materials":
      requireRole(a,venue);
      return materialStatus(s,a.id);
    case "/venue/readiness": {
      requireRole(a,venue);
      const {from,until}=dateRange(query,now);
      return screenReadiness(s,a.id,now,from,until);
    }
    case "/venue/briefing": {
      requireRole(a,venue);
      const {from,until}=dateRange(query,now);
      return crewBriefing(s,a.id,from,until,now);
    }
    case "/venue/doors":
      requireRole(a,venue);
      return doorCounts(s,siteShow(s,a,queryId(query,"session")).id,a.id);
    case "/venue/closeout":
      requireRole(a,venue);
      return venueCloseout(s,a.id,queryTime(query,"day",isoDay(now)),now);
    case "/venue/counts":
      requireRole(a,venue);
      return countHistory(s,a.id,queryTime(query,"day",isoDay(now)));
    case "/self/order": {
      requireRole(a,customer);
      const orderId=queryId(query,"id");
      if(s.comboSales.some(x=>x.id===orderId)) {
        return comboView(s,orderId,a.id);
      }
      return orderView(s,orderId,a.id);
    }
    case "/self/combo":
    case "/self/combo-order":
    case "/self/combo-sale":
    case "/self/combo-ticket":
    case "/self/joint":
    case "/self/joint-order":
    case "/self/joint-ticket":
    case "/self/bundle":
    case "/self/bundle-order":
    case "/self/package":
    case "/self/package-order":
      requireRole(a,customer);
      return comboView(s,comboQueryId(query),a.id);
    case "/self/combo-hold":
    case "/self/joint-hold":
    case "/self/bundle-hold":
      requireRole(a,customer);
      return comboHoldView(s,queryId(query,"id"),a.id,now);
    case "/self/combos":
    case "/self/joints":
    case "/self/joint-tickets":
    case "/self/bundles":
    case "/self/packages":
      requireRole(a,customer);
      return listCustomerCombos(s,a.id);
    case "/program/combos":
    case "/program/combo":
    case "/program/combo-products":
    case "/program/combo-tickets":
    case "/program/joint-tickets":
    case "/program/bundles":
      requireRole(a,program);
      return listComboProducts(s,now);
    case "/self/queue":
      requireRole(a,customer);
      return myQueue(s,a.id,now);
    case "/self/itinerary": {
      requireRole(a,customer);
      const {from,until}=dateRange(query,now);
      return itinerary(s,a.id,from,until,now);
    }
    case "/finance/day":
      requireRole(a,finance);
      return siteDay(s,queryId(query,"site"),queryTime(query,"day",isoDay(now)));
    case "/finance/reconciliation":
      requireRole(a,finance);
      return reconciliation(s,queryTime(query,"day",isoDay(now)),optId(query,"site"));
    case "/finance/audit":
      requireRole(a,finance);
      return auditFestival(s,now);
    case "/finance/statement": {
      requireRole(a,["venue","finance"]);
      const detail=statementDetail(s,queryId(query,"id"));
      if(a.role==="venue" && detail.statement.site!==a.id) {
        forbidden("清单属于另一场馆");
      }
      return detail;
    }
    case "/program/history":
      requireRole(a,["program","finance"]);
      return store.activity(queryId(query,"subject"),queryAfter(query),queryLimit(query));
    default:
      absent("接口");
  }
}

export function application(options: {store: FestivalStore; credentials: unknown; clock?: () => number}) {
  const authenticate=createAccess(options.credentials);
  const now=options.clock??Date.now;
  const {store}=options;
  return createServer({requestTimeout:15000,headersTimeout:10000},async(req,res)=>{
    try {
      const url=new URL(req.url??"/","http://localhost");
      const path=url.pathname.length>1 ? url.pathname.replace(/\/$/,"") : url.pathname;
      const at=timestamp(now(),"服务器时钟");
      if(req.method==="GET") {
        if(path==="/health") {
          send(res,200,{ok:true,revision:store.read().revision});
          return;
        }
        const state=store.read();
        const value=publicRead(path,state,url.searchParams,at);
        send(res,200,value??staffRead(path,authenticate(req.headers.authorization),state,url.searchParams,at,store));
        return;
      }
      if(req.method!=="POST") {
        res.setHeader("Allow","GET, POST");
        throw new Problem(405,"method","此服务仅使用 GET 或 POST");
      }
      const route=commandMap.get(path);
      if(!route) {
        absent("接口");
      }
      const actor=authenticate(req.headers.authorization);
      requireRole(actor,route.roles);
      const key=id(req.headers["idempotency-key"],"Idempotency-Key");
      const body=object(await parseBody(req));
      if(Object.hasOwn(body,"at")) {
        invalid("在线办理时间由服务端记录");
      }
      const value=store.write({actor:actor.role+":"+actor.id,operation:path,key,body,at},state=>{
        const subject=route.subject==="@actor" ? actor.id
          : path==="/self/hold" && isComboRequest(body) ? id(body.id,"id")
          : id(body[route.subject],route.subject);
        const fields=liveTime.has(path) ? {...body,at} : body;
        return {subject,value:route.run(state,fields,actor,at)};
      });
      send(res,value.replay ? 200 : 201,value);
    } catch(err) {
      sendProblem(res,err);
    }
  });
}

function main() {
  const file=process.env.FESTIVAL_CREDENTIALS;
  const address=process.env.HOST??"127.0.0.1";
  if(!file && !["127.0.0.1","::1","localhost"].includes(address)) {
    throw new Error("对外提供服务前须配置凭据文件");
  }
  const credentials=file ? JSON.parse(readFileSync(file,"utf8")) : [];
  const port=integer(Number(process.env.PORT??4173),"PORT",0,65535);
  const store=new FestivalStore(process.env.FESTIVAL_DB??"festival.sqlite");
  try {
    const server=application({store,credentials});
    server.on("error",error=>{
      console.error(error.message);
      store.close();
      process.exitCode=1;
    });
    server.listen(port,address,()=>console.log("Festival program office is listening"));
    for(const signal of ["SIGINT","SIGTERM"] as const) {
      process.once(signal,()=>server.close(()=>store.close()));
    }
  } catch(error) {
    store.close();
    throw error;
  }
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  main();
}
