'use strict';
(function(root,factory){
 const api=factory();
 if(typeof module==='object'&&module.exports)module.exports=api;
 else{root.RackRelicAdminOverview=api;if(root.document&&!root.document.getElementById('command-signin'))api.mount({document:root.document,window:root,fetchImpl:root.fetch.bind(root),storage:root.sessionStorage,environments:root.RackRelicTestEnvironments});}
})(globalThis,function(){
 const reserveRead=typeof module==='object'&&module.exports?require('./test-reserve-read.js'):globalThis.RackRelicReserveRead;
 const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
 const CASE=/^case_[a-f0-9]{32}$/;
 const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
 const countKeys=['orders','paidOrders','heldOrders','sellers','openCases','alertDeliveryGaps'];
 const shippingLabels=Object.freeze({UNKNOWN:'Carrier status unknown',PRE_TRANSIT:'Label created; not picked up',TRANSIT:'In transit',DELIVERED:'Sample delivery recorded',RETURNED:'Sample package returned',FAILURE:'Delivery problem',REVIEW:'Conflicting sample evidence — check manually'});
 function orderShipping(v,now){
  if(v===null)return null;
  if(!v||Array.isArray(v)||typeof v!=='object'||!Object.hasOwn(shippingLabels,v.status)||typeof v.observedAt!=='string')throw Error('Invalid order shipping evidence');
  return {status:v.status,observedAt:date(v.observedAt,now)};
 }
 const states=['reserved','checkout_open','payment_pending','paid','expired','review','payment_failed','cancelled'];
 const caseStates=['warning_received','warning_needs_response','warning_under_review','warning_closed','needs_response','under_review','appeal_needs_response','appeal_under_review','won','lost','prevented','conflicting_evidence'];
 const date=(value,now,nullable=false)=>{if(nullable&&value===null)return null;if(typeof value!=='string'||!ISO.test(value)||!Number.isFinite(Date.parse(value))||Date.parse(value)>now+30000)throw Error('Invalid source observation');return value;};
 const number=value=>{if(!Number.isSafeInteger(value)||value<0||value>1000000000)throw Error('Invalid overview count');return value;};
 function sanitizeAdminSnapshot(raw,{now=Date.now()}={}){
  if(raw?.test!==true||raw.live!==false||raw.releaseEnabled!==false||!Number.isSafeInteger(now))throw Error('Private test overview required');
  const observedAt=date(raw.observedAt,now);if(now-Date.parse(observedAt)>60000)throw Error('Stale database snapshot');
  const counts=Object.fromEntries(countKeys.map(k=>[k,number(raw.counts?.[k])]));
  if(counts.paidOrders>counts.orders||counts.heldOrders>counts.orders||!Array.isArray(raw.orders)||raw.orders.length>15||!Array.isArray(raw.cases)||raw.cases.length>10||raw.orders.length+raw.cases.length>25||typeof raw.hasMoreOrders!=='boolean'||typeof raw.hasMoreCases!=='boolean')throw Error('Bounded overview required');
  const orders=raw.orders.map(o=>{if(!UUID.test(o?.orderRef||'')||!states.includes(o.state)||!['pending','clear','review','blocked'].includes(o.riskStatus)||!['none','pending','partial','refunded','failed','review'].includes(o.refundState)||o.holdRequired!==true)throw Error('Invalid order overview');const totalCents=number(o.totalCents);if(totalCents>30000000)throw Error('Invalid order total');return {orderRef:o.orderRef,state:o.state,riskStatus:o.riskStatus,refundState:o.refundState,totalCents,observedAt:date(o.observedAt,now),holdRequired:true,...(o.shipping===undefined?{}:{shipping:orderShipping(o.shipping,now)})};});
  const cases=raw.cases.map(c=>{if(!CASE.test(c?.caseRef||'')||!UUID.test(c.orderRef||'')||!['dispute','early_fraud_warning'].includes(c.kind)||!caseStates.includes(c.status)||typeof c.requiresResponse!=='boolean'||c.holdRequired!==true)throw Error('Invalid case overview');return {caseRef:c.caseRef,orderRef:c.orderRef,kind:c.kind,status:c.status,requiresResponse:c.requiresResponse,dueBy:c.dueBy===null?null:deadline(c.dueBy),observedAt:date(c.observedAt,now),holdRequired:true};});
  if(new Set(orders.map(o=>o.orderRef)).size!==orders.length||new Set(cases.map(c=>c.caseRef)).size!==cases.length)throw Error('Duplicate overview reference');
  const sources={stripeObservedAt:date(raw.sources?.stripeObservedAt,now,true),sellerObservedAt:date(raw.sources?.sellerObservedAt,now,true),shippingObservedAt:date(raw.sources?.shippingObservedAt,now,true)};
  return {test:true,live:false,releaseEnabled:false,observedAt,counts,orders,cases,hasMoreOrders:raw.hasMoreOrders,hasMoreCases:raw.hasMoreCases,sources};
 }
 function deadline(value){if(typeof value!=='string'||!ISO.test(value)||!Number.isFinite(Date.parse(value)))throw Error('Invalid case deadline');return value;}
 function source(kind,observedAt,now){return {kind,observedAt,state:observedAt===null?'not_recorded':now-Date.parse(observedAt)>300000?'stale':'stored_evidence',health:'unverified'};}
 function projectAdminOverview(raw,{environmentId,revision,now=Date.now()}={}){
  if(!['legacy','acceptance-v1'].includes(environmentId))throw Error('Approved test environment required');
  const s=sanitizeAdminSnapshot(raw,{now});
  return {...s,environmentId,sources:{
   database:{kind:'supabase_snapshot',state:'snapshot',observedAt:s.observedAt,health:'unverified'},
   stripe:source('stored_sandbox_events',s.sources.stripeObservedAt,now),
   sellers:source('stored_sandbox_verification',s.sources.sellerObservedAt,now),
   shipping:source('stored_sample_tracking',s.sources.shippingObservedAt,now),
   vercel:{kind:'deployment_metadata_only',state:'unavailable',observedAt:null,health:'unverified',revision:typeof revision==='string'&&/^[a-f0-9]{40}$/.test(revision)?revision:null},
   backups:{kind:'restore_acceptance',state:'unavailable',observedAt:null,health:'unverified'}
  }};
 }
 function readWebsiteAvailability(value,environmentId,now){
  if(environmentId!=='acceptance-v1'||!value||!['reachable','unexpected_response','unknown'].includes(value.state)||typeof value.checkedAt!=='string'||!ISO.test(value.checkedAt))return null;
  const checked=Date.parse(value.checkedAt);
  if(!Number.isFinite(checked)||checked>now+30000||now-checked>300000)return null;
  return {state:value.state,checkedAt:value.checkedAt};
 }
 function validateAdminOverview(value,{environmentId,now=Date.now()}={}){
  if(value?.environmentId!==environmentId)throw Error('Overview environment mismatch');
  const s=sanitizeAdminSnapshot({...value,sources:{stripeObservedAt:value.sources?.stripe?.observedAt,sellerObservedAt:value.sources?.sellers?.observedAt,shippingObservedAt:value.sources?.shipping?.observedAt}},{now});
  const expected=projectAdminOverview(s,{environmentId,revision:value.sources?.vercel?.revision,now});
  for(const [key,source]of Object.entries(expected.sources)){
   const provided=value.sources?.[key];if(!provided)throw Error('Invalid source classification');
   for(const field of Object.keys(source)){
    if(field==='state'&&['stripe','sellers','shipping'].includes(key)&&['stored_evidence','stale'].includes(source.state)&&['stored_evidence','stale'].includes(provided.state)){if(provided.state==='stale')source.state='stale';continue;}
    if(provided[field]!==source[field])throw Error('Invalid or stale source classification');
   }
  }
  const websiteAvailability=readWebsiteAvailability(value.websiteAvailability,environmentId,now);
  if(websiteAvailability)expected.websiteAvailability=websiteAvailability;
  if(value.reserve!==undefined)expected.reserve=reserveRead.validate(value.reserve,{environmentId,now});
  if(value.ownerFixtureSetupAvailable!==undefined){if(typeof value.ownerFixtureSetupAvailable!=='boolean')throw Error('Invalid practice setup availability');expected.ownerFixtureSetupAvailable=value.ownerFixtureSetupAvailable;}
  return expected;
 }
 function adminAttention(value,{environmentId,now=Date.now()}={}){
  const data=validateAdminOverview(value,{environmentId,now}),items=[];
  const steps={deadline_reached:'Keep the money on hold. Ask for help reviewing the Stripe case and its response options now.',deadline_soon:'Keep the money on hold. Arrange a review of the Stripe case before the recorded deadline.',deadline_unknown:'Check the case in Stripe through authorized access. A missing deadline does not mean there is no deadline.',response_required:'Arrange a review of the Stripe case and record who will respond before the deadline.',case_conflict:'Keep the money on hold until the conflicting records have been checked.',alert_delivery:'Check the cases on this page and have alert delivery checked. Do not wait for an email that may not arrive.',case_coverage:'Have the remaining cases checked through authorized access before relying on this list.',order_coverage:'Have the remaining order records checked through authorized access.',source_missing:'Have this connection and its latest records checked before making a decision.',source_stale:'Have the latest information checked directly; refreshing this page alone will not update the service.',website_coverage:'Use authorized Vercel access to check website errors if there is a problem.',backup_coverage:'Complete and verify a recovery test before relying on backups for launch.'};
  const add=(kind,priority,message,details={})=>items.push({kind,priority,message,nextStep:steps[kind],...details});
  for(const c of data.cases){
   if(c.requiresResponse){
    const remaining=c.dueBy===null?null:Date.parse(c.dueBy)-now;
    const kind=remaining===null?'deadline_unknown':remaining<=0?'deadline_reached':remaining<=86400000?'deadline_soon':'response_required';
    const priority=remaining===null?2:remaining<=0?0:remaining<=86400000?1:3;
    const message=remaining===null?'Response required; no deadline was provided. Check the provider case.':remaining<=0?'Response deadline reached or overdue. Review this case now.':remaining<=86400000?'Response due within 24 hours. Review this case.':'Response required. Review the recorded deadline.';
    add(kind,priority,message,{caseRef:c.caseRef,dueBy:c.dueBy});
   }
   if(c.status==='conflicting_evidence')add('case_conflict',2,'Conflicting case evidence needs review; money stays held.',{caseRef:c.caseRef,dueBy:null});
  }
  if(data.counts.alertDeliveryGaps>0)add('alert_delivery',2,data.counts.alertDeliveryGaps+(data.counts.alertDeliveryGaps===1?' case alert has':' case alerts have')+' no confirmed delivery. Do not assume a notification reached you.');
  if(data.hasMoreCases)add('case_coverage',3,'More cases are not shown here. The deadlines on this page are not a complete list.');
  if(data.hasMoreOrders)add('order_coverage',3,'More orders are not shown here. This is a recent-order summary.');
  const names={stripe:'Payments and disputes',sellers:'Seller verification',shipping:'Shipping updates'};
  for(const [key,name]of Object.entries(names)){
   const s=data.sources[key];
   if(s.state==='not_recorded')add('source_missing',4,name+': no information recorded yet. Current status is unknown.');
   else if(s.state==='stale')add('source_stale',4,name+': the last saved update is more than five minutes old.');
  }
  if(data.websiteAvailability?.state!=='reachable')add('website_coverage',data.websiteAvailability?.state==='unexpected_response'?3:4,data.websiteAvailability?.state==='unexpected_response'?'Rack Relic’s homepage returned an unexpected response. Open the public site to verify.':'Rack Relic’s homepage reachability could not be confirmed here.');
  if(data.sources.backups.state==='unavailable')add('backup_coverage',4,'Backup recovery has not been verified here yet.');
  const due=item=>typeof item.dueBy==='string'?Date.parse(item.dueBy):Infinity;
  items.sort((a,b)=>a.priority-b.priority||due(a)-due(b)||String(a.caseRef||'').localeCompare(String(b.caseRef||'')));
  return items;
 }
 function mount({document,window,fetchImpl,storage,environments,sessionProvider=null,onSessionLost=()=>{},onSignOut=null,endpoint='/api/test-admin',workModule=window.RackRelicAdminWork,queueModule=window.RackCommandQueue,setTimer=window.setTimeout.bind(window),clearTimer=window.clearTimeout.bind(window),clock=Date.now}={}){
  if(!['/api/test-admin','/api/command-center'].includes(endpoint)||sessionProvider!==null&&typeof sessionProvider!=='function'||sessionProvider&&endpoint!=='/api/command-center')throw Error('Invalid owner session transport');
  const $=id=>document.getElementById(id),notice=text=>{$('notice').textContent=text;};
  let config=null,key=null,timer=null,controller=null,generation=0,pending=false,focused=typeof document.hasFocus==='function'?document.hasFocus():true,destroyed=false,sessionRaw=null,workClient=null,workRoot=null,queueClient=null,queueRoot=null,layoutReady=false,fixtureLinkVersion=0,shippoController=null,shippoResult='';
  const visible=()=>!destroyed&&focused&&document.hidden!==true&&document.visibilityState!=='hidden';
  function clearFixtureSetup(){fixtureLinkVersion++;const root=$('owner-fixture-setup');if(root){root.replaceChildren();root.hidden=true;}}
  function clearData(){if(shippoController){shippoController.abort();shippoController=null;}shippoResult='';queueClient?.destroy();queueClient=null;queueRoot?.replaceChildren();queueRoot=null;clearFixtureSetup();workClient?.destroy();workClient=null;workRoot?.replaceChildren();workRoot=null;layoutReady=false;$('overview').hidden=true;for(const id of ['attention','counts','sources','orders','cases','reserve-read'])$(id)?.replaceChildren();$('overview').replaceChildren();$('as-of').textContent='';if($('page-title'))$('page-title').textContent='Sign in to Rack Command';}
  function stop(){generation++;if(timer!==null){clearTimer(timer);timer=null;}if(controller){controller.abort();controller=null;}pending=false;$('refresh').disabled=true;clearData();}
  function readSession(){if(sessionProvider){const s=sessionProvider();return UUID.test(s?.member||'')&&UUID.test(s?.sessionRef||'')?{raw:s.member+':'+s.sessionRef,member:s.member,sessionRef:s.sessionRef}:null;}if(!key)return null;try{const raw=storage.getItem(key);if(typeof raw!=='string'||raw.length>16384)return null;const saved=JSON.parse(raw);if(typeof saved?.token!=='string'||!/^\S{1,8192}$/.test(saved.token)||!UUID.test(saved.member||''))return null;return {raw,token:saved.token,member:saved.member};}catch{return null;}}
  function signedOut(message,remove=false){stop();if(remove&&key&&!sessionProvider)try{storage.removeItem(key);}catch{}if(remove&&sessionProvider)onSessionLost();sessionRaw=null;$('logout').hidden=true;$('signin-link').hidden=false;notice(message||'Sign in above with your practice owner account to open your control center.');}
  function schedule(){if(visible()&&readSession()&&timer===null)timer=setTimer(()=>{timer=null;void refresh();},30000);}
  function current(version,raw){if(generation!==version||!visible())return false;if(readSession()?.raw!==raw){stop();sessionRaw=null;notice('Your sign-in changed. Private information has been hidden.');return false;}return true;}
  const text=(tag,value)=>{const el=document.createElement(tag);el.textContent=value;return el;};
  const format=value=>value===null?'Not recorded':new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric',year:'numeric',hour:'numeric',minute:'2-digit',timeZone:'America/Los_Angeles',timeZoneName:'short'}).format(new Date(value));
  const orderLabels={reserved:'Checkout being prepared',checkout_open:'Checkout open',payment_pending:'Waiting for payment confirmation',paid:'Practice payment recorded',expired:'Checkout expired',review:'Order needs review',payment_failed:'Payment failed',cancelled:'Order cancelled'};
  const riskLabels={pending:'Payment checks pending',clear:'No risk flag in the last saved check',review:'Payment review needed',blocked:'Payment flagged — keep on hold'};
  const refundLabels={none:'No refund recorded',pending:'Waiting for refund confirmation',partial:'Partial refund recorded',refunded:'Full refund recorded',failed:'Refund failed — review needed',review:'Refund needs review'};
  const caseLabels={warning_received:'Fraud warning received',warning_needs_response:'Fraud warning needs a response',warning_under_review:'Fraud warning under review',warning_closed:'Fraud warning closed',needs_response:'Response needed',under_review:'Stripe is reviewing the dispute',appeal_needs_response:'Appeal needs a response',appeal_under_review:'Appeal under review',won:'Dispute outcome: won',lost:'Dispute outcome: lost',prevented:'Dispute reported as prevented',conflicting_evidence:'Records disagree — review needed'};
  function reference(label,value){const el=document.createElement('details'),summary=text('summary',label+' '+value.replace(/^case_/,'').slice(0,8));el.append(summary,text('p','Full reference: '+value));return el;}
  function recordLink(label,target){const a=text('a',label);a.href='#'+target;return a;}
  function renderShippoCheck(card){
   const button=text('button','Check Shippo test connection'),status=text('p',shippoResult||'Checks a fictional Shippo shipment only. It will not save tracking on an order.');
   button.id='rr-shippo-check-button';button.type='button';button.disabled=!!shippoController;
   status.id='rr-shippo-check-status';status.setAttribute?.('role','status');
   card.append(button,status);
   button.addEventListener('click',async()=>{
    const session=readSession(),version=generation;
    if(!session||!current(version,session.raw)||shippoController)return;
    const request=new AbortController();shippoController=request;shippoResult='Checking the Shippo test connection…';
    status.textContent=shippoResult;button.disabled=true;
    try{
     const response=await fetchImpl(endpoint+'?action=shippo-check',{method:'GET',credentials:'same-origin',cache:'no-store',redirect:'error',headers:{'X-Rack-Shippo-Check':'owner-click-v1'},signal:AbortSignal.any([request.signal,AbortSignal.timeout(15000)])});
     if(!current(version,session.raw)||request.signal.aborted)return;
     if(response.status===401||response.status===403){signedOut('Your owner access could not be confirmed. Sign in again to open Rack Command.',true);return;}
     if(!response.ok||cached(response)||response.headers?.get('X-Rack-Command-Session')!==session.sessionRef)throw Error('not verified');
     const value=await response.json();
     if(!current(version,session.raw)||request.signal.aborted)return;
     if(value?.test!==true||value.mode!=='mock_tracking_probe'||value.status!=='TRANSIT')throw Error('not verified');
     shippoResult='Shippo test connection responded: In transit (fictional). This did not record tracking on an order.';
    }catch{if(current(version,session.raw)&&!request.signal.aborted)shippoResult='Shippo test connection could not be verified. Live tracking was not checked.';}
    finally{
     if(shippoController===request){
      shippoController=null;
      if(current(version,session.raw)){const b=$('rr-shippo-check-button'),s=$('rr-shippo-check-status');if(b)b.disabled=false;if(s)s.textContent=shippoResult;}
     }
    }
   });
  }
  function renderFixtureSetup(data,now){
   clearFixtureSetup();
   if(endpoint!=='/api/command-center'||typeof sessionProvider!=='function'||config.cookieSession!==true||config.environmentId!=='acceptance-v1'||data.ownerFixtureSetupAvailable!==true)return;
   const root=$('owner-fixture-setup'),card=text('article',''),link=text('a','Review fictional seller setup');if(!root)return;
   const version=generation,raw=sessionRaw,linkVersion=fixtureLinkVersion,observedAt=Date.parse(data.observedAt);card.className='card';link.href='/api/closed-practice-seller/begin';
   link.addEventListener('click',event=>{const stamp=clock();if(linkVersion!==fixtureLinkVersion||!current(version,raw)||!Number.isSafeInteger(stamp)||stamp<now||stamp-observedAt>60000){event.preventDefault();clearFixtureSetup();}});
   card.append(text('h2','Fictional seller rehearsal'),text('p','Owner-operated practice only. Payments stay closed. Seller setup has not been verified.'),link);root.append(card);root.hidden=false;
  }
  function draftButton(record){
   if(config.workEnabled!==true||typeof workClient?.startFromRecord!=='function')return null;
   const version=generation,raw=sessionRaw,button=text('button','Draft follow-up');button.type='button';
   button.addEventListener('click',()=>{if(!current(version,raw))return;workClient?.startFromRecord(record);window.location.hash='work-heading';});return button;
  }
  const showOrderRehearsal=()=>endpoint==='/api/command-center'&&typeof sessionProvider==='function'&&config.cookieSession===true&&config.environmentId==='acceptance-v1';
  function layout(){
   const el=(tag,id,value)=>{const node=document.createElement(tag);if(id)node.id=id;if(value)node.textContent=value;return node;};
   const content=el('div','workspace-content');
   const section=(title,id)=>{const node=el('section');node.className='card';node.append(el('h2',null,title));if(id)node.append(el('div',id));content.append(node);return node;};
   const links=el('nav');links.className='rack-navigation';links.setAttribute?.('aria-label','Control center sections');for(const [label,id]of [...(showOrderRehearsal()?[['Start here','owner-start-heading']]:[]),['Needs attention','attention-heading'],['Follow-up work','work-heading'],['Seller money held','reserve-heading'],['Orders at a glance','counts-heading'],['People','people-heading'],['Companies and connections','sources-heading'],['Recent orders','orders-heading'],['Disputes and reviews','cases-heading']]){const a=el('a',null,label);a.href='#'+id;links.append(a);}$('overview').append(links,content);
   if(showOrderRehearsal()){
    const start=section('Start here');start.className+=' owner-start';start.setAttribute?.('aria-labelledby','owner-start-heading');start.children[0].id='owner-start-heading';
    start.append(el('p',null,'New to Rack Command? Start with these four checks. This is a private practice dashboard, not a view of live sales.'));
    const list=el('ol');list.className='owner-checklist';
    const alertLink=el('a',null,'Review urgent alert setup');alertLink.href='/api/test-owner-alert';
    const steps=[
     ['Daily check','See what needs attention','Open this list first. Each item tells you what to check and what to do next.',recordLink('View items needing attention','attention-heading')],
     ['Practice only','One-order launch rehearsal','Pick one sample order and check its payment, shipping update, refund and seller hold. A saved sample delivery does not clear a hold.',recordLink('View practice orders','orders-heading')],
     ['Launch blocked','Keep checkout off','Wait for Stripe to confirm we can block all seller payouts until two business days after verified delivery, and longer if there is an open dispute. This page cannot turn checkout on.'],
     ['Needs a test','Confirm urgent emails reach you','Review setup, then verify delivery to your Rack Relic inbox before relying on alerts. Opening setup does not send an email.',alertLink],
    ];
    for(const [status,title,description,link] of steps){const item=el('li');item.append(el('strong',null,status),el('h3',null,title),el('p',null,description));if(link)item.append(link);list.append(item);}
    start.append(list,el('p',null,'Practice only: no real charges, shipping labels, refunds or payouts can be started here.'));
   }else{
    const help=el('details');help.append(el('summary',null,'How to use your control center'),el('p',null,'1. Read the items needing attention.  2. Check the related order or case.  3. Follow its next step. Payment information is view-only: this page cannot approve payments, issue refunds or pay sellers.'));content.append(help);
   }
   const attention=section('Needs your attention');attention.children[0].id='attention-heading';attention.append(el('ul','attention'));
   const work=section('Your follow-up work');work.children[0].id='work-heading';if(!workRoot){workRoot=el('div','work-tools');if(config.workEnabled!==true)workRoot.append(el('p',null,'Your follow-up tools are being prepared for activation. They are not connected to this website yet.'));}work.append(workRoot);
   if(config.queueAckEnabled===true&&sessionProvider){const q=section('All orders and cases');q.children[0].id='queue-heading';queueRoot=el('div','queue-tools');q.append(queueRoot);}
   const reserve=section('Seller money owed and held');reserve.children[0].id='reserve-heading';const reserveRoot=el('div','reserve-read');reserve.append(reserveRoot);
   const counts=section('Orders at a glance');counts.children[0].id='counts-heading';counts.append(el('dl','counts'));
   const people=section('Customers and sellers');people.children[0].id='people-heading';people.append(el('p',null,'Live customer and seller profiles are not loaded into this practice view yet. Their details must come from Rack Relic\'s verified records; CCP contacts are kept separate.'));
   if(endpoint==='/api/command-center'&&typeof sessionProvider==='function'&&config.cookieSession===true&&config.environmentId==='acceptance-v1'){const fixtureSetup=el('div','owner-fixture-setup');fixtureSetup.hidden=true;content.append(fixtureSetup);}
   const sources=section('Companies, connections and last updates');sources.children[0].id='sources-heading';sources.append(el('div','sources'));
   for(const [title,note,rows,headings]of [['Recent orders','order-note','orders',['Order','What is happening','Buyer total','Last update']],['Disputes and payment reviews','case-note','cases',['Case and order','What is happening','Response deadline','Last update']]]){
    const node=section(title),table=el('table'),thead=el('thead'),tr=el('tr'),wrap=el('div');node.children[0].id=rows+'-heading';wrap.className='table';for(const label of headings)tr.append(el('th',null,label));thead.append(tr);table.append(thead,el('tbody',rows));wrap.append(table);node.append(el('p',note),wrap);
   }
  }
  function render(data,now){
   if(!layoutReady){clearData();layout();layoutReady=true;}else for(const id of ['attention','counts','sources','orders','cases','reserve-read'])$(id).replaceChildren();if($('page-title'))$('page-title').textContent='Rack Command';$('overview').hidden=false;$('signin-link').hidden=true;$('as-of').textContent='Records last updated: '+format(data.observedAt)+'. Each connection below shows its own last saved update.';
   if(config.workEnabled===true){
    if(!workClient&&typeof workModule?.mount==='function'){const boundGeneration=generation,boundSession=sessionRaw;workClient=workModule.mount({root:workRoot,document,window,fetchImpl,storage,environmentId:config.environmentId,clock,endpoint,cookieSession:!!sessionProvider,session:()=>{const s=readSession();return visible()&&generation===boundGeneration&&s?.raw===boundSession?s:null;},onAccessLost:()=>{if(current(boundGeneration,boundSession))signedOut('Your owner access could not be confirmed. Sign in again to open Rack Command.',true);}});}
    if(workClient)void workClient.refresh();else{workRoot.replaceChildren();workRoot.append(text('p','Follow-up tools could not be opened. Ask for help checking their setup.'));}
   }
   if(queueRoot&&!queueClient&&typeof queueModule?.mount==='function'){const g=generation,raw=sessionRaw;queueClient=queueModule.mount({root:queueRoot,document,window,fetchImpl,storage,clock,session:()=>current(g,raw)?readSession():null,onAccessLost:()=>{if(current(g,raw))signedOut('Your owner access could not be confirmed. Sign in again.',true);}});}
   for(const item of adminAttention(data,{environmentId:config.environmentId,now})){const li=document.createElement('li');li.className='attention-item '+(item.priority===0?'urgent':item.priority<=2?'review':'setup');li.append(text('strong',item.priority===0?'Act now':item.priority===1?'Due soon':item.priority<=3?'Needs review':'Setup needed'),text('p',item.message));if(item.caseRef)li.append(reference('Case',item.caseRef));if(item.dueBy)li.append(text('p','Recorded deadline: '+format(item.dueBy)));li.append(text('p','Next step: '+item.nextStep));const target=item.caseRef?'case-'+item.caseRef:['case_coverage','alert_delivery'].includes(item.kind)?'cases-heading':item.kind==='order_coverage'?'orders-heading':'sources-heading';li.append(recordLink(item.caseRef?'View this case':target==='cases-heading'?'View cases':target==='orders-heading'?'View orders':'View connections',target));$('attention').append(li);}
   const reserve=config.reserveReadEnabled===true&&config.reserveReadVersion===reserveRead.VERSION?(data.reserve||reserveRead.coverage('source_old',{now,environmentId:config.environmentId})):reserveRead.coverage(config.reserveReadVersion===undefined?'source_old':'disabled',{now,environmentId:config.environmentId});
   reserveRead.render($('reserve-read'),document,reserve,{now,environmentId:config.environmentId});
   const labels={orders:'Practice orders',paidOrders:'Practice payments recorded',heldOrders:'Orders still on hold',sellers:'Practice seller accounts',openCases:'Cases needing a response or review',alertDeliveryGaps:'Alerts not confirmed as delivered'};
   for(const k of countKeys)$('counts').append(text('dt',labels[k]),text('dd',String(data.counts[k])));
   const names={database:'Orders and records · Supabase',stripe:'Payments and disputes · Stripe',sellers:'Seller verification · Stripe',shipping:'Shipping updates · Shippo',vercel:'Website · Vercel',backups:'Backups and recovery'};
   for(const [k,s]of Object.entries(data.sources)){const card=document.createElement('article');card.className='card';card.append(text('h3',names[k]));let description;
    if(k==='database')description='Practice records loaded. This does not check the other services directly.';
    else if(k==='vercel')description=data.websiteAvailability?(data.websiteAvailability.state==='reachable'?'The public homepage responded.':data.websiteAvailability.state==='unexpected_response'?'The public homepage returned an unexpected response.':'Public homepage reachability is unknown.')+' This checks the homepage only, not Vercel errors, checkout, or other pages.':'Not checked here yet. Website errors and availability are not connected to this page.';
    else if(k==='backups')description='Not verified yet. A backup plan alone does not prove that records and photos can be restored.';
    else description=s.state==='not_recorded'?'No information recorded yet. Current status is unknown.':s.state==='stale'?'Last saved update is more than five minutes old. Current status is unknown.':'Recent practice information is saved. The service itself has not been checked directly.';
    card.append(text('p',description),text('p',k==='vercel'?'Homepage checked: '+(data.websiteAvailability?format(data.websiteAvailability.checkedAt):'not confirmed'):'Last saved update: '+format(s.observedAt)));const shortcut=k==='database'?['Open Rack test database','https://supabase.com/dashboard/project/tzymapahsfiyhgilsmxl']:k==='backups'?['Open private photo archive','https://dash.cloudflare.com/7a3ed4f82692abebebc6447e5f5e217c/r2/default/buckets/rack-relic-private-photo-archive']:null;if(shortcut&&config.environmentId==='acceptance-v1'){const link=text('a',shortcut[0]);link.href=shortcut[1];link.target='_blank';link.rel='noopener noreferrer';card.append(link);}if(k==='vercel'&&s.revision){const details=document.createElement('details');details.append(text('summary','Technical details'),text('p','Practice website version: '+s.revision));card.append(details);}if(k==='shipping'&&config.shippoProbeAvailable===true&&showOrderRehearsal())renderShippoCheck(card);$('sources').append(card);
   }
   for(const [name,description]of [['Domain name · GoDaddy','Manages Rack Relic\'s domain name. Domain and billing status are not checked here yet.'],['Rack Relic email · Microsoft 365','Rack Relic\'s mailbox is not connected to this control center yet. No CCP mailbox is used.'],['Email alerts · Resend','Not verified here. The earlier fictional email test is preserved; this page does not establish live alert coverage.'],['Source code · GitHub','Not verified here. Refreshing Rack Command does not check the repository, pull request or build.']]){const card=document.createElement('article');card.className='card';card.append(text('h3',name),text('p',description));if(name==='Email alerts · Resend'&&config.environmentId==='acceptance-v1'&&typeof sessionProvider==='function'){const link=text('a','Email alert setup check');link.href='/api/test-owner-alert';card.append(link);}$('sources').append(card);}
   for(const o of data.orders){const row=document.createElement('tr');row.id='order-'+o.orderRef;const ref=text('td',''),status=text('td','');ref.append(reference('Order',o.orderRef));const draft=draftButton({kind:'order',ref:o.orderRef});if(draft)ref.append(draft);const shipping=o.shipping===undefined?'Shipping: not connected to this order view yet':o.shipping===null?'Shipping: no sample tracking saved':'Shipping (last saved sample): '+shippingLabels[o.shipping.status]+' · '+format(o.shipping.observedAt);for(const line of [orderLabels[o.state],riskLabels[o.riskStatus],...(showOrderRehearsal()?[shipping]:[]),refundLabels[o.refundState],'Seller money stays on hold'])status.append(text('p',line));row.append(ref,status,text('td',new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'}).format(o.totalCents/100)),text('td',format(o.observedAt)));$('orders').append(row);}
   for(const c of data.cases){const row=document.createElement('tr');row.id='case-'+c.caseRef;const ref=text('td',''),status=text('td','');ref.append(reference('Case',c.caseRef),reference('Order',c.orderRef));if(queueClient){for(const [label,kind,id]of [['View related order','orders',c.orderRef],['Review this case','cases',c.caseRef]]){const b=text('button',label);b.type='button';b.addEventListener('click',()=>{void queueClient?.lookup(kind,id);window.location.hash='queue-heading';});ref.append(b);}}else if(data.orders.some(o=>o.orderRef===c.orderRef))ref.append(recordLink('View related order','order-'+c.orderRef));const draft=draftButton({kind:'case',ref:c.caseRef,orderRef:c.orderRef});if(draft)ref.append(draft);status.append(text('p',c.kind==='dispute'?'Bank dispute':'Early fraud warning'),text('p',caseLabels[c.status]),text('p',c.requiresResponse?'A response is needed. Seller money stays on hold.':'Seller money stays on hold.'));row.append(ref,status,text('td',c.dueBy===null?'No deadline recorded — check the case':format(c.dueBy)),text('td',format(c.observedAt)));$('cases').append(row);}
   $('order-note').textContent=data.hasMoreOrders?'Showing the latest 15 orders. More orders are not shown here.':data.orders.length?'Practice orders only.':'No practice orders yet. This does not show live sales.';
   $('case-note').textContent=data.hasMoreCases?'Showing up to 10 priority cases. More cases need checking before you rely on this list.':data.cases.length?'A closed case does not automatically release seller money.':'No practice cases recorded. Live disputes are not verified by this page.';
   renderFixtureSetup(data,now);notice('Your practice control center is open. Real payments and seller payouts are off.');
  }
  async function refresh(){
   if(!config||!visible()||pending)return;
   const session=readSession();if(!session){signedOut();return;}
   if(sessionRaw!==null&&sessionRaw!==session.raw)stop();sessionRaw=session.raw;
   clearFixtureSetup();
   if(timer!==null){clearTimer(timer);timer=null;}pending=true;const version=generation,raw=session.raw;controller=new AbortController();const active=controller;$('refresh').disabled=true;$('logout').hidden=false;notice('Checking authorized test records…');
   try{const response=await fetchImpl(endpoint+'?action=overview',{method:'GET',cache:'no-store',redirect:'error',signal:AbortSignal.any([active.signal,AbortSignal.timeout(20000)]),credentials:'same-origin',headers:sessionProvider?{}:{Authorization:'Bearer '+session.token}});
    if(!current(version,raw))return;
    if(response.status===401||response.status===403){signedOut('Your owner access could not be confirmed. Sign in again to open Rack Command.',true);return;}
    if(sessionProvider&&response.headers?.get('X-Rack-Command-Session')!==session.sessionRef){signedOut('Your sign-in changed. Checking your account again…',true);return;}
    if(!response.ok||cached(response))throw Error('Private overview is unavailable; provider status remains unknown.');
    const data=await response.json();if(!current(version,raw))return;const now=clock();render(validateAdminOverview(data,{environmentId:config.environmentId,now}),now);
   }catch{if(current(version,raw)){clearData();notice('We could not load your latest information. Private details have been hidden. Try Refresh now; the current status of Stripe and shipping is unknown.');}}
   finally{if(generation===version){pending=false;if(controller===active)controller=null;$('refresh').disabled=!visible()||!readSession();schedule();}}
  }
  async function start(){
   try{const response=await fetchImpl(endpoint+'?action=config',{method:'GET',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(10000)});if(!response.ok||cached(response))throw Error('Unavailable configuration');const value=await response.json();if(destroyed)return;
    const row=Array.isArray(environments)?environments.find(e=>e.id===value.environmentId&&e.projectUrl===value.projectUrl&&e.returnUrl===value.returnUrl):null;
    if(!!sessionProvider!==(value.cookieSession===true)||value.test!==true||value.live!==false||value.queueAckEnabled!==undefined&&typeof value.queueAckEnabled!=='boolean'||value.queueAckEnabled===true&&(!sessionProvider||value.environmentId!=='acceptance-v1')||value.shippoProbeAvailable!==undefined&&(typeof value.shippoProbeAvailable!=='boolean'||value.shippoProbeAvailable&&(!sessionProvider||value.environmentId!=='acceptance-v1'))||value.workEnabled!==undefined&&typeof value.workEnabled!=='boolean'||value.reserveReadEnabled!==undefined&&typeof value.reserveReadEnabled!=='boolean'||value.reserveReadEnabled===true&&(value.environmentId!=='acceptance-v1'||value.reserveReadVersion!==reserveRead.VERSION)||!row||window.location?.origin!==new URL(row.returnUrl).origin)throw Error('Unapproved test environment');
    config=value;key='rr-private-test-session'+(row.id==='acceptance-v1'?':acceptance-v1':'');$('signin-link').href=sessionProvider?'#command-signin':row.returnUrl;await refresh();if(!readSession())signedOut();
   }catch{signedOut('This practice control center is not ready to open yet. Ask for help checking its setup.');}
  }
  function cached(response){const age=response.headers?.get('age');return age!=null&&(!/^\d+$/.test(age)||Number(age)>0)||['x-vercel-cache','cf-cache-status'].some(k=>['HIT','STALE','UPDATING'].includes((response.headers?.get(k)||'').toUpperCase()));}
  function notifyCommandSignOut(){
   if(!sessionProvider)return;
   // A nonsecret denial notification, never a session or an authorization grant.
   let value;try{value=JSON.stringify({version:'rr-command-denial-v1',action:'signed-out',nonce:window.crypto.randomUUID()});}catch{}
   try{if(value)window.localStorage.setItem('rr-command-denial-v1',value);}catch{}
   try{window.dispatchEvent(new window.CustomEvent('rr-command-denial',{detail:value}));}catch{}
  }
  $('refresh').addEventListener('click',()=>void refresh());$('logout').addEventListener('click',()=>{signedOut('Signed out. Private overview cleared.',!sessionProvider);notifyCommandSignOut();if(onSignOut)void onSignOut();});
  function pause(message){stop();if(sessionRaw!==null&&$('page-title'))$('page-title').textContent='Rack Command paused';notice(message+' Private information is hidden. Return here to continue.');}
  const visibility=()=>{if(!visible())pause('Overview paused while this page is hidden.');else void refresh();};
  const blur=()=>{focused=false;pause('Overview paused while this window is inactive.');},focus=()=>{focused=true;void refresh();};
  const storageChange=e=>{if(e.key===key&&readSession()?.raw!==sessionRaw){stop();sessionRaw=null;void refresh();}};
  document.addEventListener('visibilitychange',visibility);window.addEventListener('blur',blur);window.addEventListener('focus',focus);window.addEventListener('storage',storageChange);
  void start();return {refresh,destroy(){destroyed=true;stop();document.removeEventListener?.('visibilitychange',visibility);window.removeEventListener?.('blur',blur);window.removeEventListener?.('focus',focus);window.removeEventListener?.('storage',storageChange);}};
 }
 return Object.freeze({sanitizeAdminSnapshot,projectAdminOverview,validateAdminOverview,adminAttention,mount});
});
