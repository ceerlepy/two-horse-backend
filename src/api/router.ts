import type { Env } from "../env";
import { json, errorMessage, turkeyDate } from "../shared";
import { getToday } from "../storage/program-repository";
import { toPublicMeetings, toPublicHistory } from "./public-projection";
import { markAgfPending } from "./agf-pending";
import { toCompactMeetings } from "./compact-projection";
import { refreshProgramIfDue } from "../tjk/program-service";
import { isTodayOver, nextDayForToday, refreshNextDayProgramIfDue, stripNextDayLinks } from "../tjk/next-day-service";
import { attachNextDayExperts, stripNextDayExperts } from "../experts/next-day-service";
import {
  refreshExpertsIfDue,
  refreshExpertSource
} from "../experts/service";

import {
  previewExpertSource
} from "../experts/preview";
import {
  summarizeExpertSourceHealth
} from "../experts/source-repository";
import { getHistory } from "../history/service";
import { refreshHorseForms, getRaceForm } from "../form/service";
import { refreshFieldSignalsIfDue } from "../field/service";
import { generateSixFoldCoupons, generateFiveFoldCoupons } from "../coupons/service";
import { withCouponWindows } from "../coupons/capture";
import { adminAuthFailure } from "./auth";
import { logger } from "../observability/logger";
import { systemDiagnosticResponse } from "./system-diagnostics";
import {
  ingestOfficialResultsDue,
  backfillLearningLabels
} from "../results/runtime";
import { ingestOfficialResults } from "../results/service";
import { buildOfficialResultsUrl } from "../results/url";
import { repairHistoricalDates } from "../results/historical-date-repair";
import { getHorseVideos } from "../horses/service";
import { getRaceTraining } from "../training/service";
import { loadFreshTrainingRaces, markTrainingAvailable } from "../training/availability";
import { getForeignMeetings, refreshForeignMeetingsIfDue } from "../foreign/service";
import { foreignCardStillRunning, previousDate } from "../foreign/results";
import { generateForeignSixFoldCoupons } from "../foreign/coupon-service";
import {
  resolveSession,
  loginWithGoogle,
  loginWithPassword,
  toPublicUser,
  verifyPurchaseAndUpgrade,
  registerWithPassword,
  deleteAccount
} from "../membership/service";
import { TIER_LIMITS } from "../membership/tier";
import { requestPasswordReset, confirmPasswordReset } from "../membership/password-reset";
import { legalPage } from "./legal-pages";
import { checkCouponAllowance, recordCouponRequest } from "../membership/coupon-allowance";
import { getCouponHistory } from "../coupons/history";
import { askAi } from "../ask/service";
import { deleteMyCoupon, listMyCoupons, parseMyCouponInput, saveMyCoupon } from "../coupons/my-coupons";
import { attachValues, refreshValueModel, valueModelStatus } from "../value-model/service";
import { isWinModelId, loadActiveWinModel, loadValuesWithFallback, setActiveWinModel, winModelState } from "../win-model/registry";

export async function route(request:Request,env:Env,ctx:ExecutionContext):Promise<Response>{
 const url=new URL(request.url);
 if(request.method==="OPTIONS") return new Response(null,{status:204,headers:{"access-control-allow-origin":"*","access-control-allow-methods":"GET,POST,DELETE,OPTIONS","access-control-allow-headers":"authorization,x-admin-token,content-type"}});

 const authFailure=adminAuthFailure(request,env);
 if(authFailure) return authFailure;

 logger.debug(
  env,
  "http.request",
  {
   method:request.method,
   route:url.pathname,
   cfRay:request.headers.get("cf-ray")
  }
 );

 if(request.method==="GET") {
  const legal=legalPage(url.pathname);
  if(legal) return legal;
 }

 if(url.pathname==="/api/health") return json({ok:true,app:env.APP_NAME,version:env.APP_VERSION,timestamp:new Date().toISOString()});

 if(url.pathname==="/api/auth/google" && request.method==="POST") {
  try {
   const body=await request.json<any>();
   const idToken=String(body?.idToken ?? "");
   if(!idToken.trim()) return json({ok:false,error:"ID_TOKEN_REQUIRED"},400);
   const {token,user}=await loginWithGoogle(env,idToken);
   return json({ok:true,token,user});
  } catch(e) {
   return json({ok:false,error:errorMessage(e)},401);
  }
 }

 if(url.pathname==="/api/auth/login" && request.method==="POST") {
  try {
   const body=await request.json<any>();
   const email=String(body?.email ?? "");
   const password=String(body?.password ?? "");
   if(!email.trim() || !password) return json({ok:false,error:"EMAIL_AND_PASSWORD_REQUIRED"},400);
   const {token,user}=await loginWithPassword(env,email,password);
   return json({ok:true,token,user});
  } catch(e) {
   return json({ok:false,error:errorMessage(e)},401);
  }
 }

 if(url.pathname==="/api/auth/register" && request.method==="POST") {
  try {
   const body=await request.json<any>();
   const email=String(body?.email ?? "");
   const password=String(body?.password ?? "");
   const displayName=typeof body?.displayName==="string" ? body.displayName : null;
   if(!email.trim() || !password) return json({ok:false,error:"EMAIL_AND_PASSWORD_REQUIRED"},400);
   const {token,user}=await registerWithPassword(env,{email,password,displayName});
   return json({ok:true,token,user});
  } catch(e) {
   const error=errorMessage(e);
   const status=error==="EMAIL_ALREADY_REGISTERED"?409:(error==="INVALID_EMAIL"||error==="WEAK_PASSWORD")?400:500;
   return json({ok:false,error},status);
  }
 }

 if(url.pathname==="/api/auth/password-reset/request" && request.method==="POST") {
  try {
   const body=await request.json<any>();
   const email=String(body?.email ?? "");
   if(!email.trim()) return json({ok:false,error:"EMAIL_REQUIRED"},400);
   await requestPasswordReset(env,email,body?.lang==="en"?"en":"tr");
   return json({ok:true});
  } catch(e) {
   logger.error(env,"auth.password-reset.send-failed",{error:errorMessage(e)});
   return json({ok:false,error:"EMAIL_SEND_FAILED"},502);
  }
 }

 if(url.pathname==="/api/auth/password-reset/confirm" && request.method==="POST") {
  try {
   const body=await request.json<any>();
   const {token,user}=await confirmPasswordReset(env,{
    email:String(body?.email ?? ""),
    code:String(body?.code ?? ""),
    newPassword:String(body?.newPassword ?? "")
   });
   return json({ok:true,token,user});
  } catch(e) {
   const error=errorMessage(e);
   return json({ok:false,error},error==="WEAK_PASSWORD"||error==="INVALID_RESET_CODE"?400:500);
  }
 }

 if(url.pathname==="/api/auth/account" && request.method==="DELETE") {
  const session=await resolveSession(request,env);
  if(!session) return json({ok:false,error:"AUTH_REQUIRED"},401);
  try {
   await deleteAccount(env,session.user);
   return json({ok:true});
  } catch(e) {
   return json({ok:false,error:errorMessage(e)},400);
  }
 }

 if(url.pathname==="/api/auth/me" && request.method==="GET") {
  const session=await resolveSession(request,env,{refreshSubscription:url.searchParams.get("refresh")==="1"});
  if(!session) return json({ok:false,error:"AUTH_REQUIRED"},401);
  return json({ok:true,user:toPublicUser(session.user)});
 }

 if(url.pathname==="/api/billing/verify-purchase" && request.method==="POST") {
  const session=await resolveSession(request,env);
  if(!session) return json({ok:false,error:"AUTH_REQUIRED"},401);
  try {
   const body=await request.json<any>();
   const productId=String(body?.productId ?? "");
   const purchaseToken=String(body?.purchaseToken ?? "");
   if(!productId.trim() || !purchaseToken.trim()) return json({ok:false,error:"PRODUCT_ID_AND_PURCHASE_TOKEN_REQUIRED"},400);
   const user=await verifyPurchaseAndUpgrade(env,session.user.id,productId,purchaseToken);
   return json({ok:true,user});
  } catch(e) {
   return json({ok:false,error:errorMessage(e)},400);
  }
 }

 if(url.pathname==="/api/today") {
  const session=await resolveSession(request,env);
  if(!session) return json({ok:false,error:"AUTH_REQUIRED"},401);
  const winModel=await loadActiveWinModel(env);
  const scored=await getToday(env,winModel);
  const meetings=attachValues(scored,await loadValuesWithFallback(env,winModel,turkeyDate(),scored).catch(()=>({status:"unavailable",byRunner:new Map()})));
  if(meetings.length===0) ctx.waitUntil(refreshProgramIfDue(env).catch(console.error));
  else { ctx.waitUntil(refreshProgramIfDue(env).catch(console.error)); ctx.waitUntil(refreshExpertsIfDue(env).catch(console.error)); }
  const freshTraining=await loadFreshTrainingRaces(env,turkeyDate()).catch(()=>new Set<string>());
  const publicMeetings=markTrainingAvailable(markAgfPending(toPublicMeetings(withCouponWindows(meetings),session.tier)),freshTraining);
  // Tomorrow's card (display only, no scores) once today's last race has started.
  // Early expert pick counts ride along (tier-gated like expertConsensus).
  const storedNextDay=await nextDayForToday(env,meetings).catch(()=>null);
  const nextDay=storedNextDay?await attachNextDayExperts(env,storedNextDay,session.tier).catch(()=>stripNextDayLinks(stripNextDayExperts(storedNextDay))):null;
  if(isTodayOver(meetings)) ctx.waitUntil(refreshNextDayProgramIfDue(env).then(()=>undefined).catch(console.error));
  return json({date:turkeyDate(),meetings:url.searchParams.get("view")==="full"?publicMeetings:toCompactMeetings(publicMeetings),...(nextDay?{nextDay}:{}),servedFrom:"d1",refreshingInBackground:true});
 }
 if(url.pathname==="/api/horses/videos") {
  const session=await resolveSession(request,env);
  if(!session) return json({ok:false,error:"AUTH_REQUIRED"},401);
  if(!TIER_LIMITS[session.tier].canViewHorseVideos) return json({ok:false,error:"TIER_UPGRADE_REQUIRED"},403);
  const raceDate=url.searchParams.get("raceDate") ?? turkeyDate();
  const city=url.searchParams.get("city");
  const raceNumber=Number(url.searchParams.get("raceNumber"));
  const horseNumber=Number(url.searchParams.get("horseNumber"));
  if(!city || !Number.isInteger(raceNumber) || raceNumber<=0 || !Number.isInteger(horseNumber) || horseNumber<=0) {
   return json({error:"INVALID_PARAMS"},400);
  }
  const result=await getHorseVideos(env,raceDate,city,raceNumber,horseNumber);
  if("error" in result) return json(result,404);
  return json(result);
 }
 if(url.pathname==="/api/foreign") {
  const session=await resolveSession(request,env);
  if(!session) return json({ok:false,error:"AUTH_REQUIRED"},401);
  const explicitDate=url.searchParams.get("raceDate");
  const date=explicitDate ?? turkeyDate();
  // AI picks and calibrated winProb follow the model-signal tier rule
  // (canViewFullSignals: Gold and up), like domestic modelScore.
  const fullSignals=TIER_LIMITS[session.tier].canViewFullSignals;
  const todays=(await getForeignMeetings(env,date,fullSignals)).map(m=>({...m,raceDate:date}));
  // American cards run past midnight Turkey time under yesterday's date;
  // keep yesterday's cards on screen while their races are still to come.
  const yesterday=previousDate(date);
  const late=explicitDate?[]:(await getForeignMeetings(env,yesterday,fullSignals))
   .filter(m=>foreignCardStillRunning(yesterday,m.races))
   .map(m=>({...m,raceDate:yesterday}));
  // Same track on both days (e.g. Santa Anita): the running card first.
  const meetings=[...late,...todays.filter(m=>!late.some(l=>l.city===m.city))];
  if(date===turkeyDate()) ctx.waitUntil(refreshForeignMeetingsIfDue(env).then(()=>undefined).catch(console.error));
  return json({date,meetings,servedFrom:"d1"});
 }
 if(url.pathname==="/api/races/training") {
  const session=await resolveSession(request,env);
  if(!session) return json({ok:false,error:"AUTH_REQUIRED"},401);
  const raceDate=url.searchParams.get("raceDate") ?? turkeyDate();
  const city=url.searchParams.get("city");
  const raceNumber=Number(url.searchParams.get("raceNumber"));
  if(!city || !Number.isInteger(raceNumber) || raceNumber<=0) return json({error:"INVALID_PARAMS"},400);
  const result=await getRaceTraining(env,raceDate,city,raceNumber);
  // Training videos follow the same tier rule as race videos.
  const canViewVideos=TIER_LIMITS[session.tier].canViewHorseVideos;
  return json({...result,horses:result.horses.map(h=>({...h,videoUrl:canViewVideos?h.videoUrl:null}))});
 }
 if(url.pathname==="/api/races/form") {
  const session=await resolveSession(request,env);
  if(!session) return json({ok:false,error:"AUTH_REQUIRED"},401);
  const raceDate=url.searchParams.get("raceDate") ?? turkeyDate();
  const city=url.searchParams.get("city");
  const raceNumber=Number(url.searchParams.get("raceNumber"));
  if(!city || !Number.isInteger(raceNumber) || raceNumber<=0) return json({error:"INVALID_PARAMS"},400);
  return json(await getRaceForm(env,raceDate,city,raceNumber));
 }
 if(url.pathname==="/api/coupons/generate") {
  const couponSession=
   request.method==="POST"
    ? null
    : await resolveSession(request,env);

  if(request.method!=="POST" && !couponSession) {
   return json({ok:false,error:"AUTH_REQUIRED"},401);
  }

  if(couponSession && !TIER_LIMITS[couponSession.tier].canGenerateCoupons) {
   return json({ok:false,error:"TIER_UPGRADE_REQUIRED"},403);
  }

  try {
   let city=
    url.searchParams.get(
     "city"
    ) ?? "";

   let budgetTl=
    Number(
     url.searchParams.get(
      "budgetTl"
     )
    );

   let sixfold=
    Number(
     url.searchParams.get(
      "sixfold"
     ) ?? "1"
    );

   let multiplier=
    Number(
     url.searchParams.get(
      "multiplier"
     ) ?? "1"
    );

   let pool=
    url.searchParams.get(
     "pool"
    ) ?? "sixfold";

   /* A foreign meeting's altılı, built the same way (foreign/coupon-service.ts). */
   let foreign=
    url.searchParams.get(
     "foreign"
    )==="1";

   /* Card date for a foreign meeting: today, or yesterday's late card. */
   const foreignDateParam=
    url.searchParams.get(
     "raceDate"
    );

   if(
    request.method==="POST"
   ) {
    const body=
     await request
      .json<any>();

    city=
     String(
      body?.city ??
      city
     );

    budgetTl=
     Number(
      body?.budgetTl ??
      budgetTl
     );

    sixfold=
     Number(
      body?.sixfold ??
      sixfold
     );

    multiplier=
     Number(
      body?.multiplier ??
      multiplier
     );

    pool=
     String(
      body?.pool ??
      pool
     );

    if(body?.foreign!=null) {
     foreign=
      body.foreign===true ||
      body.foreign==="1";
    }
   }

   if(
    !city.trim()
   ) {
    return json({
     ok:false,
     error:"CITY_REQUIRED"
    },400);
   }

   if(
    !Number.isFinite(
     budgetTl
    ) ||
    budgetTl<=0
   ) {
    return json({
     ok:false,
     error:"VALID_BUDGET_REQUIRED"
    },400);
   }

   if(
    pool!=="sixfold" &&
    pool!=="fivefold"
   ) {
    return json({
     ok:false,
     error:"INVALID_POOL"
    },400);
   }

   if(couponSession) {
    const maxBudgetTl=
     TIER_LIMITS[couponSession.tier].maxCouponBudgetTl;

    if(budgetTl>maxBudgetTl) {
     return json({
      ok:false,
      error:"TIER_BUDGET_CAP_EXCEEDED",
      maxBudgetTl
     },403);
    }
   }

   const couponRequest={city,pool,windowNumber:sixfold,budgetTl};

   const allowance=
    couponSession
     ? await checkCouponAllowance(env,couponSession.user.id,couponSession.tier,couponRequest)
     : null;

   if(allowance && !allowance.allowed) {
    return json({
     ok:false,
     error:"COUPON_DAILY_LIMIT_REACHED",
     limit:allowance.limit,
     used:allowance.used
    },429);
   }

   const result=
    foreign
     ? await generateForeignSixFoldCoupons(
        env,
        {
         city,
         budgetTl,
         sixfold,
         pool:pool as "sixfold" | "fivefold",
         multiplier,
         raceDate:
          foreignDateParam===previousDate(turkeyDate())
           ? foreignDateParam
           : undefined
        }
       )
     : pool==="fivefold"
     ? await generateFiveFoldCoupons(
        env,
        {
         city,
         budgetTl,
         fivefold:sixfold,
         multiplier,
         persistSnapshot:
          request.method==="POST"
        }
       )
     : await generateSixFoldCoupons(
        env,
        {
         city,
         budgetTl,
         sixfold,
         multiplier,
         persistSnapshot:
          request.method==="POST"
        }
       );

   if(couponSession) {
    await recordCouponRequest(env,couponSession.user.id,couponSession.tier,couponRequest);
   }

   return json({
    ok:true,
    pool,
    foreign,
    windowNumber:
     pool==="fivefold"
      ?(result as any).fivefold
      :(result as any).sixfold,
    ...result
   });

  } catch(e) {
   return json({
    ok:false,
    error:errorMessage(e)
   },400);
  }
 }

 if(url.pathname==="/api/ask" && request.method==="POST") {
  const session=await resolveSession(request,env);
  if(!session) return json({ok:false,error:"AUTH_REQUIRED"},401);
  if(TIER_LIMITS[session.tier].askAiPerDay<=0) return json({ok:false,error:"TIER_UPGRADE_REQUIRED"},403);
  const body=await request.json<any>().catch(()=>null);
  const result=await askAi(env,session.user.id,session.tier,{
   city:String(body?.city ?? ""),
   raceNumber:Number(body?.raceNumber),
   question:String(body?.question ?? ""),
   language:body?.language==="en"?"en":"tr",
   foreign:body?.foreign===true || body?.foreign==="1",
   raceDate:typeof body?.raceDate==="string"?body.raceDate:undefined
  });
  if(result.ok) return json(result);
  const status=
   result.error==="TIER_UPGRADE_REQUIRED"?403:
   result.error==="INVALID_QUESTION"?400:
   result.error==="RACE_NOT_FOUND"?404:
   result.error==="DAILY_LIMIT_REACHED"?429:
   503;
  return json(result,status);
 }

 if(url.pathname==="/api/my-coupons") {
  const session=await resolveSession(request,env);
  if(!session) return json({ok:false,error:"AUTH_REQUIRED"},401);
  if(!TIER_LIMITS[session.tier].canGenerateCoupons) return json({ok:false,error:"TIER_UPGRADE_REQUIRED"},403);
  if(request.method==="GET") {
   return json({ok:true,coupons:await listMyCoupons(env,session.user.id)});
  }
  if(request.method==="POST") {
   const input=parseMyCouponInput(await request.json<any>().catch(()=>null));
   if(!input) return json({ok:false,error:"INVALID_COUPON"},400);
   const saved=await saveMyCoupon(env,session.user.id,input);
   return saved.ok?json(saved):json(saved,429);
  }
  if(request.method==="DELETE") {
   const id=Math.floor(Number(url.searchParams.get("id")));
   if(!Number.isFinite(id) || id<=0) return json({ok:false,error:"INVALID_COUPON"},400);
   return json({ok:await deleteMyCoupon(env,session.user.id,id)});
  }
  return json({ok:false,error:"METHOD_NOT_ALLOWED"},405);
 }

 if(url.pathname==="/api/coupons/history") {
  const session=await resolveSession(request,env);
  if(!session) return json({ok:false,error:"AUTH_REQUIRED"},401);
  if(!TIER_LIMITS[session.tier].canViewCouponHistory) return json({ok:false,error:"TIER_UPGRADE_REQUIRED"},403);
  const days=Math.max(1,Math.min(60,Math.floor(Number(url.searchParams.get("days"))||30)));
  return json({ok:true,days,coupons:await getCouponHistory(env,{days})});
 }
 if(url.pathname==="/api/history") {
  const historySession=await resolveSession(request,env);
  if(!historySession) return json({ok:false,error:"AUTH_REQUIRED"},401);
  const limit=Math.max(1,Math.min(50,Math.floor(Number(url.searchParams.get("limit"))||20)));
  const offset=Math.max(0,Math.floor(Number(url.searchParams.get("offset"))||0));
  const {entries,total}=await getHistory(env,{limit,offset});
  return json({history:toPublicHistory(entries,historySession.tier),total,limit,offset});
 }
 if(url.pathname==="/api/admin/repair-historical-dates" && request.method==="POST") {
  try {
   const body = await request.json<any>();
   const repair = await repairHistoricalDates(env,{
    mappings:Array.isArray(body?.mappings) ? body.mappings : [],
    apply:body?.apply === true
   });
   return json(repair,repair.ok ? 200 : 409);
  } catch(e) {
   return json({ok:false,error:errorMessage(e)},400);
  }
 }

 if(url.pathname==="/api/admin/backfill-learning-labels" && request.method==="POST") {
  try {
   const requestedLimit =
    Number(
     url.searchParams.get(
      "limit"
     ) ?? "5"
    );

   const backfill =
    await backfillLearningLabels(
     env,
     {
      limit:
       requestedLimit
     }
    );

   return json({
    ok:
     backfill.failedMeetings === 0,

    backfill
   });
  } catch(e) {
   return json({
    ok:false,
    error:
     errorMessage(e)
   },500);
  }
 }

 if(url.pathname==="/api/admin/refresh-results" && request.method==="POST") {
  try {
   const date =
    url.searchParams.get("date");

   const city =
    url.searchParams.get("city");

   if(date || city) {
    if(!date || !city) {
     return json({
      ok:false,
      error:"DATE_AND_CITY_REQUIRED"
     },400);
    }

    const result =
     await ingestOfficialResults(
      env,
      {
       raceDate:date,
       city,
       url:
        buildOfficialResultsUrl(
         date,
         city
        )
      }
     );

    return json({
     ok:true,
     forced:true,
     date,
     city,
     result
    });
   }

   const results =
    await ingestOfficialResultsDue(
     env
    );

   return json({
    ok:true,
    forced:false,
    results
   });
  } catch(e) {
   return json({
    ok:false,
    error:errorMessage(e)
   },502);
  }
 }

 if(url.pathname==="/api/admin/refresh-tjk" && request.method==="POST") {
        try {
            const program = await refreshProgramIfDue(env, true);
            return json({ ok:true, program });
        } catch (error) {
            return json({
                ok:false,
                error:error instanceof Error ? error.message : String(error)
            }, 500);
        }
    }

    if(url.pathname==="/api/admin/refresh-experts" && request.method==="POST") {
  try {
    const experts =
      await refreshExpertsIfDue(
        env,
        true
      );

    return json({
      ok:true,
      experts
    });
  } catch(e) {
    return json({
      ok:false,
      error:errorMessage(e)
    },502);
  }
 }

 if(
  url.pathname==="/api/admin/refresh-expert-source" &&
  request.method==="POST"
 ) {
  try {
   const source =
    (
     url.searchParams.get("source") ??
     ""
    ).trim();

   if(!source) {
    return json({
     ok:false,
     error:"EXPERT_SOURCE_REQUIRED"
    },400);
   }

   /*
    * Do NOT keep the HTTP connection open while
    * Browser Run discovery/extraction executes.
    *
    * The source job continues under waitUntil and
    * this endpoint returns immediately.
    */
   ctx.waitUntil(
    refreshExpertSource(
     env,
     source
    ).catch(error => {
     console.error(
      "expert-source-refresh",
      source,
      error
     );
    })
   );

   return json({
    ok:true,
    accepted:true,
    source
   },202);

  } catch(e) {
   return json({
    ok:false,
    error:
     errorMessage(e)
   },400);
  }
 }


 /*
  * ADMIN READ-ONLY EXPERT PREVIEW
  *
  * Source-specific discovery is performed inside
  * previewExpertSource().
  *
  * No prediction persistence.
  * No source-health mutation.
  * No refresh-trace mutation.
  * No normal no-upcoming-race policy change.
  */
 if(
  url.pathname==="/api/admin/preview-expert-source" &&
  request.method==="POST"
 ) {
  try {
   const sourceKey =
    (
     url.searchParams.get("source") ??
     ""
    ).trim();


   if(!sourceKey) {
    return json({
     ok:false,
     preview:true,
     persisted:false,
     error:"EXPERT_SOURCE_REQUIRED"
    },400);
   }


   const previewDate =
    (
     url.searchParams.get("date") ??
     ""
    ).trim() || undefined;


   const preview =
    await previewExpertSource(
     env,
     sourceKey,
     previewDate
    );


   return json(
    preview,
    preview.ok
     ? 200
     : 422
   );

  } catch(e) {
   return json({
    ok:false,
    preview:true,
    persisted:false,
    error:
     errorMessage(e)
   },422);
  }
 }


    if(url.pathname==="/api/admin/refresh-field" && request.method==="POST") {
  try {
    await refreshFieldSignalsIfDue(
      env
    );

    return json({
      ok:true,
      field:{
        triggered:true
      }
    });
  } catch(e) {
    return json({
      ok:false,
      error:errorMessage(e)
    },502);
  }
 }

    if(url.pathname==="/api/admin/refresh-form" && request.method==="POST") {
  try {
    const forms =
      await refreshHorseForms(
        env,
        true
      );

    return json({
      ok:true,
      forms
    });
  } catch(e) {
    return json({
      ok:false,
      error:errorMessage(e)
    },502);
  }
 }
 if(url.pathname==="/api/admin/refresh" && request.method==="POST") {
  try {
   const program=
    await refreshProgramIfDue(
     env,
     true
    );

   const experts=
    await refreshExpertsIfDue(
     env,
     true
    );

   /*
    * Field has its own candidate/retry policy.
    * Admin force refresh must exercise it too.
    */
   await refreshFieldSignalsIfDue(
    env
   );

   return json({
    ok:true,
    program,
    experts,
    field:{
     triggered:true
    }
   });
  }
  catch(e){
   return json({
    ok:false,
    error:errorMessage(e)
   },502);
  }
 }
 const systemDiagnostic=
  await systemDiagnosticResponse(
   request,
   env
  );

 if(systemDiagnostic) {
  return systemDiagnostic;
 }

 if(url.pathname==="/api/debug/sixfold") {
  try {
   const windows=
    await env.DB.prepare(`
     SELECT *
     FROM sixfold_windows
     ORDER BY
      race_date DESC,
      city,
      sixfold_number
     LIMIT 50
    `).all();

   const coupons=
    await env.DB.prepare(`
     SELECT
      race_date,
      city,
      sixfold_number,
      profile,
      budget_tl,
      total_tl,
      combinations,
      generated_at,
      evaluated_at,
      hit_legs,
      six_of_six,
      five_of_six

     FROM sixfold_coupon_snapshots

     ORDER BY
      generated_at DESC

     LIMIT 100
    `).all();

   return json({
    ok:true,
    windows:
     windows.results,
    coupons:
     coupons.results
   });

  } catch(e) {
   return json({
    ok:false,
    error:errorMessage(e)
   },500);
  }
 }

 if(url.pathname==="/api/debug/expert-source") {
  try {
   const source =
    (
     url.searchParams.get("source") ??
     ""
    ).trim();

   if(!source) {
    return json({
     ok:false,
     error:"EXPERT_SOURCE_REQUIRED"
    },400);
   }

   const state =
    await env.DB.prepare(`
     SELECT
      source_key,
      source_name,
      homepage_url,
      last_working_url,
      last_discovered_article_url,
      last_discovered_article_at,
      last_discovered_from_url,
      last_discovery_method,
      last_extraction_method,
      health_status,
      last_checked_at,
      last_success_at,
      last_failure_at,
      consecutive_failures,
      content_hash
     FROM source_registry
     WHERE source_key = ?
     LIMIT 1
    `)
     .bind(source)
     .first<any>();

   if(!state) {
    return json({
     ok:false,
     error:"EXPERT_SOURCE_NOT_FOUND"
    },404);
   }

   const trace =
    await env.DB.prepare(`
     SELECT
      source_key,
      phase,
      current_url,
      details_json,
      started_at,
      updated_at
     FROM expert_source_refresh_trace
     WHERE source_key = ?
     LIMIT 1
    `)
     .bind(source)
     .first<any>();

   const today =
    turkeyDate();

   const totals =
    await env.DB.prepare(`
     SELECT
      COUNT(*) AS predictions,
      COUNT(DISTINCT city) AS cities,
      COUNT(
       DISTINCT city || '|' || race_number
      ) AS races
     FROM expert_predictions
     WHERE race_date = ?
       AND source_key = ?
    `)
     .bind(
      today,
      source
     )
     .first<any>();

   const coverage =
    await env.DB.prepare(`
     SELECT
      city,
      COUNT(DISTINCT race_number) AS races,
      COUNT(*) AS predictions
     FROM expert_predictions
     WHERE race_date = ?
       AND source_key = ?
     GROUP BY city
     ORDER BY city
    `)
     .bind(
      today,
      source
     )
     .all<any>();

   const samples =
    await env.DB.prepare(`
     SELECT
      city,
      race_number,
      horse_number,
      horse_name,
      comment,
      is_favorite,
      is_banko,
      is_strong,
      is_star,
      is_rival,
      is_surprise,
      is_avoid,
      confidence,
      updated_at
     FROM expert_predictions
     WHERE race_date = ?
       AND source_key = ?
     ORDER BY
      city,
      race_number,
      horse_number
     LIMIT 30
    `)
     .bind(
      today,
      source
     )
     .all<any>();

   return json({
    ok:true,
    date:today,
    source:state,
    refreshTrace:
     trace
      ? {
         source_key:
          trace.source_key,
         phase:
          trace.phase,
         current_url:
          trace.current_url,
         details:
          trace.details_json
           ? (() => {
              try {
               return JSON.parse(
                trace.details_json
               );
              } catch {
               return {
                raw:
                 trace.details_json
               };
              }
             })()
           : null,
         started_at:
          trace.started_at,
         updated_at:
          trace.updated_at
        }
      : null,
    totals:{
     predictions:
      Number(
       totals?.predictions ?? 0
      ),
     cities:
      Number(
       totals?.cities ?? 0
      ),
     races:
      Number(
       totals?.races ?? 0
      )
    },
    coverage:
     coverage.results ?? [],
    samples:
     samples.results ?? []
   });

  } catch(e) {
   return json({
    ok:false,
    error:errorMessage(e)
   },500);
  }
 }

 if(url.pathname==="/api/debug/sources") {
  const sources=await env.DB.prepare(`
 SELECT
   source_key,
   source_name,
   domain,
   source_type,
   base_weight,
   enabled,
   health_status,
   last_checked_at,
   last_success_at,
   last_failure_at,
   consecutive_failures,
   content_hash
 FROM source_registry
 ORDER BY enabled DESC, source_name
`).all();

  const health=await summarizeExpertSourceHealth(env);
  const healthBySource=new Map(health.sources.map(row=>[row.sourceKey,row]));

  const enriched=(sources.results as any[]).map(row=>{
   const derived=healthBySource.get(String(row.source_key));
   return {
    ...row,
    effectiveStatus:derived?.effectiveStatus ?? row.health_status,
    contributingToday:derived?.contributingToday ?? false
   };
  });

  return json({
   ok:true,
   count:enriched.length,
   summary:{
    availableSources:health.availableSources,
    contributingSources:health.contributingSources,
    staleSources:health.staleSources,
    failedSources:health.failedSources
   },
   sources:enriched
  });
 }
 if(url.pathname==="/api/debug/learning-labels") {
  try {
   const races =
    await env.DB.prepare(`
     SELECT
      COUNT(*) AS total,

      SUM(
       CASE
        WHEN labelled_at IS NOT NULL
        THEN 1 ELSE 0
       END
      ) AS labelled,

      SUM(
       CASE
        WHEN labelled_at IS NULL
        THEN 1 ELSE 0
       END
      ) AS pending

     FROM learning_races
    `).first<any>();

   const runners =
    await env.DB.prepare(`
     SELECT
      COUNT(*) AS total,

      SUM(
       CASE
        WHEN finish_position IS NOT NULL
        THEN 1 ELSE 0
       END
      ) AS labelled,

      SUM(
       CASE
        WHEN finish_position IS NULL
        THEN 1 ELSE 0
       END
      ) AS pending

     FROM learning_runner_features
    `).first<any>();

   const audits =
    await env.DB.prepare(`
     SELECT
      reason,
      COUNT(*) AS count,
      MAX(attempted_at) AS latest_attempt

     FROM learning_label_audit

     GROUP BY reason

     ORDER BY count DESC
    `).all<any>();

   const pendingMeetings =
    await env.DB.prepare(`
     SELECT
      race_date,
      city,
      COUNT(*) AS pending_races,
      MIN(starts_at) AS first_start,
      MAX(starts_at) AS last_start

     FROM learning_races

     WHERE labelled_at IS NULL

     GROUP BY
      race_date,
      city

     ORDER BY
      race_date ASC,
      city ASC

     LIMIT 50
    `).all<any>();

   return json({
    ok:true,

    races:{
     total:
      Number(
       races?.total ?? 0
      ),

     labelled:
      Number(
       races?.labelled ?? 0
      ),

     pending:
      Number(
       races?.pending ?? 0
      )
    },

    runners:{
     total:
      Number(
       runners?.total ?? 0
      ),

     labelled:
      Number(
       runners?.labelled ?? 0
      ),

     pending:
      Number(
       runners?.pending ?? 0
      )
    },

    skipReasons:
     audits.results ?? [],

    pendingMeetings:
     pendingMeetings.results ?? []
   });
  } catch(e) {
   return json({
    ok:false,
    error:
     errorMessage(e)
   },500);
  }
 }

 if(url.pathname==="/api/debug/learning") {
  try {
   const state=await env.DB.prepare(`
    SELECT
      evaluated_races,
      base_top1_rate,
      learned_top1_rate,
      base_top3_rate,
      learned_top3_rate,
      base_mean_winner_rank,
      learned_mean_winner_rank,
      learning_scale,
      status,
      updated_at
    FROM learning_model_state
    WHERE id=1
   `).first<any>();

   const samples=await env.DB.prepare(`
    SELECT
      COUNT(
        DISTINCT race_date || '|' ||
        city || '|' || race_number
      ) AS labelled_races,
      COUNT(*) AS labelled_runners,
      MAX(race_date) AS latest_label_date
    FROM learning_runner_features
    WHERE finish_position IS NOT NULL
   `).first<any>();

   const numberOrNull=(value:any)=>
     value == null ? null : Number(value);

   const baseTop1=
     numberOrNull(state?.base_top1_rate);
   const learnedTop1=
     numberOrNull(state?.learned_top1_rate);

   const baseTop3=
     numberOrNull(state?.base_top3_rate);
   const learnedTop3=
     numberOrNull(state?.learned_top3_rate);

   const baseRank=
     numberOrNull(state?.base_mean_winner_rank);
   const learnedRank=
     numberOrNull(state?.learned_mean_winner_rank);

   return json({
    ok:true,

    gate:{
     status:
      state?.status ??
      "insufficient-data",

     evaluatedRaces:
      Number(
       state?.evaluated_races ??
       0
      ),

     minimumEvaluationRaces:100,

     learningScale:
      Math.max(
       0,
       Math.min(
        1,
        Number(
         state?.learning_scale ??
         1
        )
       )
      ),

     updatedAt:
      state?.updated_at ??
      null
    },

    performance:{
     base:{
      top1Rate:baseTop1,
      top3Rate:baseTop3,
      meanWinnerRank:baseRank
     },

     learned:{
      top1Rate:learnedTop1,
      top3Rate:learnedTop3,
      meanWinnerRank:learnedRank
     },

     delta:{
      top1Rate:
       baseTop1 == null ||
       learnedTop1 == null
        ? null
        : learnedTop1-baseTop1,

      top3Rate:
       baseTop3 == null ||
       learnedTop3 == null
        ? null
        : learnedTop3-baseTop3,

      meanWinnerRankGain:
       baseRank == null ||
       learnedRank == null
        ? null
        : baseRank-learnedRank
     }
    },

    samples:{
     labelledRaces:
      Number(
       samples?.labelled_races ??
       0
      ),

     labelledRunners:
      Number(
       samples?.labelled_runners ??
       0
      ),

     latestLabelDate:
      samples?.latest_label_date ??
      null
    }
   });

  } catch(e) {
   return json({
    ok:false,
    error:errorMessage(e)
   },500);
  }
 }


 if(url.pathname==="/api/debug/learning-pipeline") {
  try {
   const races=await env.DB.prepare(`
    SELECT
     COUNT(*) total,
     SUM(CASE WHEN labelled_at IS NOT NULL THEN 1 ELSE 0 END) labelled,
     MIN(race_date) first_date,
     MAX(race_date) last_date
    FROM learning_races
   `).first<any>();

   const runners=await env.DB.prepare(`
    SELECT
     COUNT(*) total,
     SUM(CASE WHEN finish_position IS NOT NULL THEN 1 ELSE 0 END) labelled,
     SUM(CASE WHEN model_score IS NOT NULL THEN 1 ELSE 0 END) scored
    FROM learning_runner_features
   `).first<any>();

   const candidates=await env.DB.prepare(`
    SELECT
     COUNT(*) total,

     SUM(
      CASE
       WHEN starts_at <= ?
        AND captured_at < starts_at
       THEN 1
       ELSE 0
      END
     ) eligible_for_promotion,

     SUM(
      CASE
       WHEN captured_at >= starts_at
       THEN 1
       ELSE 0
      END
     ) invalid_capture_timing,

     MIN(starts_at) earliest_start,
     MAX(starts_at) latest_start,
     MAX(captured_at) latest_capture

    FROM learning_snapshot_candidates
   `)
    .bind(
     new Date().toISOString()
    )
    .first<any>();

   const candidateExamples=await env.DB.prepare(`
    SELECT
     race_date,
     city,
     race_number,
     starts_at,
     captured_at,

     CASE
      WHEN starts_at <= ?
       AND captured_at < starts_at
      THEN 1
      ELSE 0
     END eligible_for_promotion

    FROM learning_snapshot_candidates

    ORDER BY starts_at
    LIMIT 20
   `)
    .bind(
     new Date().toISOString()
    )
    .all();

   const results=await env.DB.prepare(`
    SELECT
     race_date,
     city,
     status,
     method,
     last_attempt_at,
     last_success_at,
     detail
    FROM official_result_runs
    ORDER BY last_attempt_at DESC
    LIMIT 20
   `).all();

   const unlabelled=await env.DB.prepare(`
    SELECT
     race_date,
     city,
     race_number,
     starts_at,
     snapshot_at
    FROM learning_races
    WHERE labelled_at IS NULL
      AND starts_at IS NOT NULL
      AND starts_at < datetime('now')
    ORDER BY starts_at DESC
    LIMIT 20
   `).all();

   const recent=await env.DB.prepare(`
    SELECT
     race_date,
     city,
     race_number,
     starts_at,
     snapshot_at,
     labelled_at
    FROM learning_races
    ORDER BY race_date DESC, starts_at DESC
    LIMIT 20
   `).all();

   return json({
    ok:true,
    races,
    runners,
    snapshotCandidates:{
     total:Number(candidates?.total ?? 0),

     eligibleForPromotion:
      Number(
       candidates?.eligible_for_promotion ??
       0
      ),

     invalidCaptureTiming:
      Number(
       candidates?.invalid_capture_timing ??
       0
      ),

     earliestStart:
      candidates?.earliest_start ??
      null,

     latestStart:
      candidates?.latest_start ??
      null,

     latestCapture:
      candidates?.latest_capture ??
      null
    },

    candidateExamples:
     candidateExamples.results,

    serverNow:
     new Date().toISOString(),

    officialResultRuns:results.results,
    startedButUnlabelled:unlabelled.results,
    recentLearningRaces:recent.results
   });

  } catch(e) {
   return json({
    ok:false,
    error:errorMessage(e)
   },500);
  }
 }


 if(url.pathname==="/api/debug/model") {
  try {
   const state=
    await env.DB.prepare(`
     SELECT *
     FROM learning_model_state
     WHERE id=1
    `).first<any>();

   const advanced=
    await env.DB.prepare(`
     SELECT *
     FROM learning_advanced_metrics
     WHERE id=1
    `).first<any>();

   const expert=
    await env.DB.prepare(`
     SELECT
      source_key,
      sample_size,
      winner_hit_rate,
      top3_hit_rate,
      multiplier,
      updated_at
     FROM expert_learning_priors
     ORDER BY
      sample_size DESC,
      source_key
    `).all<any>();

   const categories=
    await env.DB.prepare(`
     SELECT
      source_key,
      category,
      sample_size,
      winner_hit_rate,
      top3_hit_rate,
      multiplier,
      updated_at
     FROM expert_category_priors
     ORDER BY
      source_key,
      category
    `).all<any>();

   const context=
    await env.DB.prepare(`
     SELECT
      entity_type,
      COUNT(*) prior_count,
      SUM(sample_size) total_samples,
      MAX(sample_size) max_samples
     FROM learning_context_priors
     GROUP BY entity_type
     ORDER BY entity_type
    `).all<any>();

   const couponMetrics=
    await env.DB.prepare(`
     SELECT
      mode,
      evaluated_races,
      winner_covered_races,
      hit_rate,
      avg_selection_count,
      updated_at
     FROM coupon_strategy_metrics
     ORDER BY mode
    `).all<any>();

   const labelAudit=
    await env.DB.prepare(`
     SELECT
      reason,
      COUNT(*) count,
      MAX(attempted_at)
        last_seen_at
     FROM learning_label_audit
     GROUP BY reason
     ORDER BY count DESC
    `).all<any>();

   const sourceHealth=
    await env.DB.prepare(`
     SELECT
      source_key,
      source_name,
      health_status,
      enabled,
      consecutive_failures,
      last_success_at,
      last_failure_at
     FROM source_registry
     ORDER BY
      enabled DESC,
      source_name
    `).all<any>();

   return json({
    ok:true,

    learningGate:
     state == null
      ? null
      : {
         ...state,

         productionLearningEnabled:
          Number(
           state.learning_scale ??
           0
          ) > 0,

         evaluationMode:
          Number(
           state.evaluated_races ??
           0
          ) < 100
           ? "shadow"
           : "gated-production"
        },

    advancedEvaluation:
     advanced ?? null,

    contextPriors:
     context.results,

    expertSources:
     expert.results,

    expertCategories:
     categories.results,

    couponMetrics:
     couponMetrics.results,

    labelAudit:
     labelAudit.results,

    sourceHealth:
     sourceHealth.results
   });

  } catch(e) {
   return json({
    ok:false,
    error:errorMessage(e)
   },500);
  }
 }


 if(url.pathname==="/api/debug/coverage") {
  try {
   const date =
    turkeyDate();

   const runnerCoverage=
    await env.DB.prepare(`
     SELECT
      r.city,
      r.race_number,

      COUNT(*) runner_count,

      SUM(
       CASE
        WHEN r.agf_percent IS NOT NULL
        THEN 1 ELSE 0
       END
      ) agf_count,

      SUM(
       CASE
        WHEN r.recent_form_raw IS NOT NULL
         AND TRIM(r.recent_form_raw) <> ''
        THEN 1 ELSE 0
       END
      ) form_count,

      SUM(
       CASE
        WHEN EXISTS(
         SELECT 1
         FROM expert_predictions ep
         JOIN source_registry sr
          ON sr.source_key =
             ep.source_key

         WHERE
          ep.race_date =
           r.race_date
          AND ep.city =
           r.city
          AND ep.race_number =
           r.race_number
          AND ep.horse_number =
           r.horse_number
          AND sr.enabled = 1
        )
        THEN 1 ELSE 0
       END
      ) expert_runner_count,

      SUM(
       CASE
        WHEN EXISTS(
         SELECT 1
         FROM agf_market_snapshots ms
         WHERE
          ms.race_date =
           r.race_date
          AND ms.city =
           r.city
          AND ms.race_number =
           r.race_number
          AND ms.horse_number =
           r.horse_number
        )
        THEN 1 ELSE 0
       END
      ) market_runner_count,

      SUM(
       CASE
        WHEN EXISTS(
         SELECT 1
         FROM field_signals fs
         WHERE
          fs.race_date =
           r.race_date
          AND fs.city =
           r.city
          AND fs.race_number =
           r.race_number
          AND fs.horse_number =
           r.horse_number
          AND fs.tjk_score
              IS NOT NULL
        )
        THEN 1 ELSE 0
       END
      ) field_runner_count

     FROM runners r

     WHERE
      r.race_date = ?

     GROUP BY
      r.city,
      r.race_number

     ORDER BY
      r.city,
      r.race_number
    `)
     .bind(date)
     .all<any>();


   const expertRows=
    await env.DB.prepare(`
     SELECT
      ep.city,
      ep.race_number,

      COUNT(*) prediction_rows,

      COUNT(
       DISTINCT ep.source_key
      ) source_count,

      COUNT(
       DISTINCT ep.horse_number
      ) horse_count

     FROM expert_predictions ep

     JOIN source_registry sr
      ON sr.source_key =
         ep.source_key

     WHERE
      ep.race_date = ?
      AND sr.enabled = 1

     GROUP BY
      ep.city,
      ep.race_number

     ORDER BY
      ep.city,
      ep.race_number
    `)
     .bind(date)
     .all<any>();


   const expertBySource=
    await env.DB.prepare(`
     SELECT
      ep.source_key,
      sr.source_name,

      COUNT(*) prediction_rows,

      COUNT(
       DISTINCT ep.city || '|' ||
       ep.race_number
      ) race_count,

      COUNT(
       DISTINCT ep.horse_number
      ) distinct_horse_numbers,

      MAX(ep.updated_at)
       latest_prediction

     FROM expert_predictions ep

     JOIN source_registry sr
      ON sr.source_key =
         ep.source_key

     WHERE
      ep.race_date = ?
      AND sr.enabled = 1

     GROUP BY
      ep.source_key,
      sr.source_name

     ORDER BY
      prediction_rows DESC
    `)
     .bind(date)
     .all<any>();


   const market=
    await env.DB.prepare(`
     SELECT
      city,
      race_number,

      COUNT(*) snapshot_rows,

      COUNT(
       DISTINCT horse_number
      ) horse_count,

      COUNT(
       DISTINCT captured_at
      ) capture_count,

      MIN(captured_at)
       first_capture,

      MAX(captured_at)
       latest_capture

     FROM agf_market_snapshots

     WHERE race_date = ?

     GROUP BY
      city,
      race_number

     ORDER BY
      city,
      race_number
    `)
     .bind(date)
     .all<any>();


   const field=
    await env.DB.prepare(`
     SELECT
      r.city,
      r.race_number,

      COUNT(fs.horse_number)
       signal_rows,

      SUM(
       CASE
        WHEN fs.tjk_score IS NOT NULL
        THEN 1 ELSE 0
       END
      ) scored_rows,

      MAX(frs.status)
       refresh_status,

      MAX(frs.acquisition_method)
       acquisition_method,

      MAX(frs.last_success_at)
       last_success_at,

      MAX(frs.last_attempt_at)
       last_attempt_at,

      MAX(frs.last_error)
       last_error

     FROM races r

     LEFT JOIN field_signals fs
      ON fs.race_date =
         r.race_date
      AND fs.city =
         r.city
      AND fs.race_number =
         r.race_number

     LEFT JOIN field_refresh_state frs
      ON frs.race_date =
         r.race_date
      AND frs.city =
         r.city
      AND frs.race_number =
         r.race_number

     WHERE
      r.race_date = ?

     GROUP BY
      r.city,
      r.race_number

     ORDER BY
      r.city,
      r.race_number
    `)
     .bind(date)
     .all<any>();


   const totals=
    await env.DB.prepare(`
     SELECT
      COUNT(*) total_runners,

      SUM(
       CASE
        WHEN agf_percent IS NOT NULL
        THEN 1 ELSE 0
       END
      ) agf_runners,

      SUM(
       CASE
        WHEN recent_form_raw IS NOT NULL
         AND TRIM(recent_form_raw) <> ''
        THEN 1 ELSE 0
       END
      ) form_runners

     FROM runners

     WHERE race_date = ?
    `)
     .bind(date)
     .first<any>();


   return json({
    ok:true,
    date,

    totals:{
     runners:
      Number(
       totals?.total_runners ??
       0
      ),

     agf:
      Number(
       totals?.agf_runners ??
       0
      ),

     form:
      Number(
       totals?.form_runners ??
       0
      )
    },

    runnerCoverage:
     runnerCoverage.results,

    expertRaces:
     expertRows.results,

    expertBySource:
     expertBySource.results,

    marketRaces:
     market.results,

    fieldRaces:
     field.results
   });

  } catch(e) {
   return json({
    ok:false,
    error:errorMessage(e)
   },500);
  }
 }

 if(url.pathname==="/api/debug/win-model") return json(await winModelState(env));
 if(url.pathname==="/api/admin/win-model" && request.method==="POST") {
  const body=await request.json().catch(()=>({})) as {model?:unknown;reason?:unknown};
  if(!isWinModelId(body.model)) return json({ok:false,error:"UNKNOWN_WIN_MODEL"},400);
  return json({ok:true,...(await setActiveWinModel(env,body.model,String(body.reason??"manual")))});
 }
 if(url.pathname==="/api/debug/value-model") return json(await valueModelStatus(env));
 if(url.pathname==="/api/admin/refresh-value-model" && request.method==="POST") {
  await refreshValueModel(env);
  return json({ok:true,...(await valueModelStatus(env))});
 }
 if(url.pathname==="/api/debug/refresh-state") return json({states:(await env.DB.prepare("SELECT * FROM refresh_state ORDER BY pipeline_key").all()).results});
 return json({error:"not_found",path:url.pathname},404);
}
