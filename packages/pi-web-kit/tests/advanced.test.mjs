import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Check } from "typebox/value";
import extension from "../extensions/index.ts";
import { fetchCache } from "../src/cache.ts";
import { createFetchProvider, createSearchProvider } from "../src/index.ts";

const a = "https://a.test/docs/page";
const b = "https://b.test/page";
const c = "https://c.test/page";
const q = { query:"pipeline", purpose:"Find cancellation evidence" };
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status, headers: { "content-type":"application/json", ...headers },
});

// Use the registered schemas, executor and public projection. No live accounts.
function setup(t, provider, respond, config = {}) {
  const saved = { ...process.env };
  const home = mkdtempSync(join(tmpdir(),"pi-web-advanced-"));
  const path = join(home,"pi-web-kit.json");
  Object.assign(process.env, {
    PI_CODING_AGENT_DIR:home, HOME:home, PI_TELEMETRY:"0",
    EXA_API_KEY:"fake-key-exa", EXA_EU_API_KEY:"fake-key-eu", BRAVE_SEARCH_API_KEY:"fake-key-brave",
    FIRECRAWL_API_KEY:"fake-key-fire", TINYFISH_API_KEY:"fake-key-tiny", CONTEXT7_API_KEY:"fake-key-context",
  });
  const configure = patch => writeFileSync(path,JSON.stringify({
    provider_search:provider === "context7" ? "exa" : provider,
    provider_fetch:provider === "brave" ? "exa" : provider,
    ...config,...patch,
  }));
  configure({});
  fetchCache.clear();
  t.after(() => {
    fetchCache.clear();
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env,saved);
    rmSync(home,{ recursive:true, force:true });
  });
  const requests = [], events = [], exaEvents = [], tools = {}, handlers = {};
  t.mock.method(globalThis,"fetch", async (url,init) => {
    const request = { url:new URL(url), headers:new Headers(init.headers), signal:init.signal,
      method:init.method ?? "GET", body:init.body && JSON.parse(init.body) };
    requests.push(request);
    return respond(request,requests.length);
  });
  extension({
    registerFlag() {}, getFlag() {}, registerTool(tool) { tools[tool.name] = tool; },
    on(name,handler) { handlers[name] = handler; },
    events:{ emit(name,data) {
      if (name === "pi-web-kit:diagnostics") events.push(data);
      if (name === "pi-web-kit:exa-diagnostics") exaEvents.push(data);
    } },
  });
  const ctx = { cwd:home, mode:"print", isProjectTrusted:() => false };
  handlers.session_start({},ctx);
  const execute = (name,args,signal) => tools[name].execute("test",args,signal,undefined,ctx);
  const call = async (name,args,signal) => {
    assert.ok(Check(tools[name].parameters,args),`${name} input: ${JSON.stringify(args).slice(0,200)}`);
    const result = await execute(name,args,signal);
    assert.ok(Check(tools[name].outputSchema,result.structuredContent));
    const text = result.content[0].text;
    assert.deepEqual(JSON.parse(text),result.structuredContent);
    assert.ok(Buffer.byteLength(text) <= 50000);
    assert.doesNotMatch(text,/fake-key-|private-error|private-validator/);
    return result.structuredContent;
  };
  return { tools,requests,events,exaEvents,configure,execute,call,
    search:async args => (await call("web_search",{ ...q,...args })).queries[0],
    page:async args => (await call("web_fetch",{ url:a,...args })).results[0] };
}

test("Firecrawl checks target status on direct, cached, inline and Exa fallback paths", async t => {
  const bad = { markdown:"error document",metadata:{ statusCode:404 } };
  const h = setup(t,"firecrawl", ({url},n) => {
    if (url.pathname === "/contents") return json({results:[]});
    if (url.pathname.endsWith("/search")) return json({data:{web:[
      { url:a,...bad }, { url:b,description:"text".repeat(501) },
    ]}});
    return json({ success:true,data:n === 2 ? { markdown:"good",metadata:{ statusCode:200,url:c,sourceURL:a } } : bad });
  },{fallbackProviders:["firecrawl"]});
  const first = await h.page();
  assert.equal(first.statusCode,404);
  assert.ok(first.error);
  const next = await h.page();
  assert.equal(next.url,a);
  assert.equal(next.fetchedUrl,c);
  assert.equal((await h.page()).cached,true);
  assert.equal(h.requests.length,2);
  const group = await h.search({scrape:true});
  assert.equal(group.results[0].content.length,2004);
  assert.equal(group.results[0].snippet,undefined);
  assert.equal(group.omittedResultCount,1);
  assert.equal((await h.search({highlights:false})).results[0].content,undefined);
  h.configure({provider_fetch:"exa"});
  await h.call("web_search",q); // synchronize tailored tools
  assert.ok((await h.page()).error);
  assert.equal(h.requests.at(-1).url.hostname,"api.firecrawl.dev");
});

test("markdown.new validates JSON envelopes without interpreting plain page text", async t => {
  const replies = [
    json({success:false,content:"private-error"}),json({success:true,content:" "}),
    json({success:true,content:"x",url:"file:///etc"}),json({success:true,content:"x",title:{}}),
    new Response("{",{headers:{"content-type":"application/json"}}),
    json({success:true,url:b,title:"Title",method:"browser",tokens:7,content:"converted"}),
    new Response('{"success":false}'),
  ];
  const h = setup(t,"markdown_new",() => replies.shift());
  for (let n=0;n<5;n++) assert.ok((await h.page()).error);
  const result = await h.page();
  assert.deepEqual([result.content,result.title,result.fetchedUrl,result.estimatedTokens,result.conversionMethod],
    ["converted","Title",b,7,"browser"]);
  assert.equal((await h.page({refresh:true})).content,'{"success":false}');
  assert.equal(replies.length,0);
});

test("keyless search caps organic rows, joins extraction by URL and excludes combined content", async t => {
  const h = setup(t,"markdown_new",() => json({
    results:[{link:a},{link:b},{link:c}], markdown:"private-error",
    extracted:[{url:b,error:"private-error",markdown:"private-error"},{url:a,markdown:"matched"}],
  }));
  const group = await h.search({numResults:2,gl:"US",hl:"en",retainImages:true});
  assert.equal(group.results[0].content,"matched");
  assert.equal(group.omittedResultCount,1);
  assert.equal(group.notices[0].code,"EXTRACTION_FAILED");
  assert.deepEqual(h.requests[0].body,{q:q.query,n:2,gl:"US",hl:"en",format:"json",retain_images:true});
  assert.equal(h.requests[0].headers.has("authorization"),false);
});

test("Context7 reports the served version separately, supports ranges and rejects inexact pins", async t => {
  const h = setup(t,"context7",() => json({
    version:{requested:"15.0.0",served:"v15.0.8",status:"verified",libraryId:"/next/v15.0.8"},
    codeSnippets:[{codeTitle:"last",rank:2}],infoSnippets:[{content:"first",rank:1,generationDate:"2026-01-01"}],
  }));
  const args = {libraryId:"/next",query:"cookies",language:"TypeScript",version:"15.0.0",totalLimit:1};
  const result = await h.call("library_docs",args);
  assert.equal(result.version.exactMatch,false);
  assert.equal(result.version.served,"v15.0.8");
  assert.ok(result.warning);
  assert.equal(result.localOmittedCode,1);
  assert.equal(result.infoSnippets[0].rank,1);
  assert.equal(h.requests[0].url.searchParams.get("libraryId"),"/next@15.0.0");
  await assert.rejects(h.call("library_docs",{...args,exactVersion:true}),/exact/);
  await h.call("library_docs",{...args,version:"^15.0.0"});
  assert.equal(h.requests.at(-1).url.searchParams.get("version"),"^15.0.0");
  assert.equal(h.requests.at(-1).url.searchParams.get("language"),"TypeScript");
  await assert.rejects(h.call("library_docs",{...args,libraryId:"/next@16"}),/Conflicting/);
  await assert.rejects(h.call("library_docs",{query:"cookies",libraryName:"next",exactVersion:true}),/exact/);
  assert.equal(h.requests.length,3);
});

test("Context7 displays substituted versions and preserves unchecked page warnings",async t => {
  const h = setup(t,"context7",({url}) => url.pathname.endsWith("/fetch")
    ? json({url:a,content:"text",truncated:true},200,{"X-Context7-Content-Check":"unavailable","X-Context7-Search-Status":"partial"})
    : json({version:{served:"v15.0.8",status:"verified"},infoSnippets:[{content:"text"}]}));
  const result = await h.execute("library_docs",{query:"cookies",version:"15.0.0",libraryId:"/next"});
  const theme = {fg:(_,text)=>text,bold:text=>text};
  const lines = h.tools.library_docs.renderResult(result,{expanded:true,isPartial:false},theme,{state:{}}).render(200).join("\n");
  assert.match(lines,/served: v15\.0\.8/);
  assert.match(lines,/not verified/);
  const page = await h.page();
  assert.match(page.warning,/unchecked/);
  assert.equal(page.contentCheck,"unavailable");
  assert.equal(page.upstreamTruncated,true);
  assert.equal(page.searchStatus,"partial");
});

test("Context7 only reads a version suffix from the last path component",async t => {
  const h = setup(t,"context7",() => json({infoSnippets:[]}));
  const args = {query:"a&library=other",libraryId:"/@scope/package@^15"};
  await h.call("library_docs",args);
  const url = h.requests[0].url;
  assert.equal(url.pathname,"/api/v2/context");
  assert.equal(url.searchParams.get("libraryId"),"/@scope/package");
  assert.equal(url.searchParams.get("version"),"^15");
  assert.equal(url.searchParams.get("query"),args.query);
  assert.equal(url.searchParams.has("library"),false);
  await h.call("library_docs",{...args,libraryId:"/@scope"});
  assert.equal(h.requests[1].url.searchParams.get("libraryId"),"/@scope");
  assert.equal(h.requests[1].url.searchParams.has("version"),false);
});

test("Context7 multi-library search exposes partial status; page continuation is not local offset", async t => {
  const h = setup(t,"context7",({url}) => url.pathname.endsWith("/search")
    ? json({infoSnippets:[{content:"source",libraryId:"/a"}],version:{libraries:[{libraryId:"/a",served:"1"}]}},200,
      {"X-Context7-Search-Status":"partial","X-Context7-Search-Reason":"partialSearchFailure"})
    : json({url:a,content:"page slice",offset:1200,nextOffset:2400,contentCheck:"passed"}));
  const docs = await h.call("library_docs",{mode:"search",query:"router",libraries:["next","react"],broad:true});
  assert.equal(docs.searchReason,"partialSearchFailure");
  assert.equal(docs.version.libraries[0].served,"1");
  assert.equal(docs.infoSnippets[0].libraryId,"/a");
  assert.deepEqual(h.requests[0].url.searchParams.getAll("library"),["next","react"]);
  assert.equal(h.requests[0].url.searchParams.get("context"),"broad");
  const page = await h.page({tokens:300,providerOffset:1200,offset:5});
  assert.equal(page.nextProviderOffset,2400);
  assert.equal(page.untrusted,true);
  assert.equal(page.content,"slice");
  assert.equal(h.requests[1].url.searchParams.get("offset"),"1200");
  assert.equal(h.requests.length,2);
});

for (const provider of ["tinyfish","exa","firecrawl","context7"]) {
  test(`${provider}: focused evidence is bounded, separate from full pages and never retried`,async t => {
    const h = setup(t,provider,({body,url},n) => {
      const focused = body?.highlights || body?.formats?.[0]?.type === "highlights" || url.searchParams.has("query");
      const row = {url:a,text:focused ? null : "whole",markdown:focused ? undefined : "whole",content:focused ? undefined : "whole",
        highlights:n > 2 ? [] : [{text:"a".repeat(160),heading:"Intro",rank:2,relevance:0.9},"another"]};
      return json({ ...row, results:[row], data:row });
    });
    const options = {question:"How?",passageCharacters:100,passageLimit:1};
    const page = await h.page(options);
    assert.equal(page.passages[0].text.length,100);
    assert.equal(page.passages[0].rank,2);
    assert.equal(page.omittedPassageCharacters,67);
    assert.equal(page.omittedPassageCount,1);
    assert.equal(page.range,undefined);
    assert.equal((await h.page(options)).cached,true);
    assert.equal((await h.page()).content,"whole");
    assert.ok((await h.page({...options,question:"Where?"})).error);
    await assert.rejects(h.page({...options,find:"whole"}),/question/);
    await assert.rejects(h.page({...options,offset:0}),/question/);
    assert.equal(h.requests.length,3);
  });
}

test("Context7 distinguishes missing, irrelevant, unsafe and blocked pages without retry", async t => {
  const cases = [[404,"page_not_found"],[404,"no_relevant_content"],[422,"unsafe_content"],[403,"policy"],[502,"page_unavailable"]];
  const h = setup(t,"context7",(_,n) => json({error:cases[n-1][1],message:"private-error"},cases[n-1][0]));
  for (const [,reason] of cases) assert.equal((await h.page({question:"Why?"})).reason,reason);
  assert.equal(h.requests.length,cases.length);
});

test("TinyFish keeps short pages, distinct query slashes, vertical metadata and partial failures", async t => {
  const urls = [a,b,a+"?id=/",a+"?id=",c];
  const h = setup(t,"tinyfish",({url}) => {
    const page = Number(url.searchParams.get("page"));
    if (page === 3) return json({error:"private-error"},503);
    const rows = [urls.slice(0,2),urls.slice(2,3),urls.slice(3)][page];
    return json({total_results:rows.length,results:rows.map(url => ({
      url,site_name:"journal",authors:["A"],venue:"B",year:2025,cited_by_count:9,pdf_url:b,position:23,
    }))});
  });
  const group = await h.search({domainType:"research_paper",pubYearMin:2020});
  assert.deepEqual(group.results.map(r=>r.url),urls);
  assert.equal(group.results[0].siteName,"journal");
  assert.equal(group.results[0].citations,9);
  assert.equal(group.results[0].position,23);
  assert.equal(group.results[0].mergedPosition,1);
  assert.equal(group.notices[0].code,"PARTIAL_PAGE");
  assert.equal((await h.search({requestLimit:1})).resultCount,2);
  assert.equal(h.requests.length,5);
  for (const args of [{afterDate:"2025-02-29"},{domainType:"news",pubYearMin:2025},
    {recencyMinutes:2,afterDate:"2026-01-01"},{domainType:"research_paper",recencyMinutes:1},
    {includeDomains:["a".repeat(1001)]}]) await assert.rejects(h.search(args));
  assert.equal(h.requests.length,5);
});

test("TinyFish stops on two stalls; explicit extraction limits pages and retains rows on failure", async t => {
  const h = setup(t,"tinyfish",({body}) => body ? json({error:"private-error"},402) : json({results:[{url:a},{url:b}]}));
  const group = await h.search({extraction:"pages",pageLimit:1});
  assert.equal(group.resultCount,2);
  assert.equal(group.notices[0].code,"EXTRACTION_FAILED");
  assert.equal(h.requests.length,4);
  assert.deepEqual(h.requests.at(-1).body.urls,[a]);
  await h.search({extraction:"discovery",numResults:1,contextTokens:5000});
  assert.equal(h.requests.length,5);
});

test("TinyFish replays private validators only against the exact cached body and variant", async t => {
  const h = setup(t,"tinyfish",(_,n) => json({results:[n === 1 ? {
    url:a,text:"body",etag:"private-validator",page_metadata:{canonical:b},iframe_links:[b,"javascript:unsafe"],
  } : {url:a,not_modified:true}]}));
  const args = {conditional:true,ttl:0,pageMetadata:true,iframeLinks:true};
  const page = await h.page(args);
  assert.equal(page.canonicalUrl,b);
  assert.deepEqual(page.iframeLinks,[b]);
  const next = await h.page(args);
  assert.equal(next.content,"body");
  assert.equal(next.revalidated,true);
  assert.equal(h.requests[1].body.if_none_match,"private-validator");
  assert.ok((await h.page({...args,includeSelectors:["main"]})).error);
  fetchCache.clear();
  assert.equal((await h.page(args)).reason,"missing_cached_body");
  assert.ok(h.requests.slice(2).every(r => !r.body.if_none_match));
  await assert.rejects(h.page({ttl:1,maxAgeMs:1000}));
  assert.equal(h.requests.length,4);
});

test("TinyFish preserves selector diagnostics and converts sub-second freshness without rounding up", async t => {
  const h = setup(t,"tinyfish",() => json({errors:[{url:a,error:"selector_not_matched",unmatched_selectors:["main"],candidate_selectors:["article"]}]}));
  const page = await h.page({includeSelectors:["main"],maxAgeMs:999});
  assert.equal(h.requests[0].body.ttl,0);
  assert.equal(page.reason,"selector_not_matched");
  assert.deepEqual(page.candidateSelectors,["article"]);
});

test("Concurrent TinyFish readers share one revalidation but never revive an evicted body", async t => {
  const h = setup(t,"tinyfish",(_,n) => {
    if (n === 1) return json({results:[{url:a,text:"body",etag:"private-validator"}]});
    if (n === 3) fetchCache.clear();
    return json({results:[{url:a,not_modified:true}]});
  });
  const args = {conditional:true,ttl:0};
  await h.page(args);
  const pair = await Promise.all([h.page(args),h.page(args)]);
  assert.equal(h.requests.length,2);
  for (const page of pair) {
    assert.equal(page.content,"body");
    assert.equal(page.revalidated,true);
  }
  assert.equal((await h.page(args)).reason,"missing_cached_body");
});

test("TinyFish uses Last-Modified when no ETag exists and never retries unsupported reads", async t => {
  const h = setup(t,"tinyfish",(_,n) => n === 1
    ? json({results:[{url:a,text:"body",last_modified:"private-validator"}]})
    : json({errors:[{url:a,error:"conditional_unsupported"}]}));
  const args = {conditional:true,maxAgeMs:0};
  await h.page(args);
  assert.equal((await h.page(args)).reason,"conditional_unsupported");
  assert.equal(h.requests[1].body.if_modified_since,"private-validator");
  for (const suffix of [".pdf",".csv"]) await assert.rejects(h.page({...args,url:a+suffix}),/Conditional/);
  assert.equal(h.requests.length,2);
});

test("Brave pins GET/POST, joins URL metadata, limits snippets locally and checks domain boundaries", async t => {
  const h = setup(t,"brave",() => json({
    sources:{[b]:{site_name:"wrong"},[a]:{site_name:"right",age:[0,0,0,"2026-02-01"],fetched_content_timestamp:42}},
    grounding:{generic:[{url:a,snippets:["one","two","three"]},{url:b,snippets:["four"]}],map:[{name:"Place",url:b}]},
  }));
  const query = "中".repeat(590)+" site:test";
  const result = await h.search({query,operators:true,operatorsFallback:false,candidateCount:20,numResults:3,
    maxSnippets:2,maxSnippetsPerUrl:1,sourceMetadata:true,fetchMetadata:true,includeDomains:["a.test/docs"],strictDomains:true});
  const req = h.requests[0];
  assert.equal(req.method,"POST");
  assert.equal(req.headers.get("Api-Version"),"2026-07-31");
  assert.equal(req.body.q,query);
  assert.equal(req.body.count,20);
  assert.equal(req.body.maximum_number_of_urls,3);
  assert.equal(req.body.operators_fallback,false);
  assert.doesNotMatch(JSON.stringify(req.body),/snippet/);
  assert.equal(result.omittedSnippetCount,3); // two over the per-URL limit, one outside scope
  assert.equal(result.omittedResultCount,1);
  assert.equal(result.results[0].content,"one");
  assert.equal(result.results[0].siteName,"right");
  assert.equal(result.results[0].publishedDate,"2026-02-01");
  assert.equal(result.results[0].fetchedTimestamp,42);
  const local = await h.search({local:{city:"London",country:"GB"}});
  assert.equal(local.supplements.places[0].url,b);
  assert.equal(h.requests[1].headers.get("X-Loc-City"),"London");
  assert.equal(h.requests[1].headers.get("Api-Version"),"2026-07-31");
  await assert.rejects(h.search({query:"x ".repeat(76)}),/75 words/);
  assert.equal(h.requests.length,2);
});

test("Brave discovery uses one vertical endpoint without an implicit context search",async t => {
  const h = setup(t,"brave",() => json({results:[{url:a,description:"preview",properties:{url:b}}]}));
  for (const vertical of ["web","news","images","videos"]) {
    const group = await h.search({vertical,safesearch:"strict",extraction:"discovery"});
    assert.equal(h.requests.at(-1).url.pathname,`/res/v1/${vertical}/search`);
    assert.equal(group.results[0].mediaUrl,b);
    assert.equal(group.results[0].content,undefined);
  }
  await assert.rejects(h.search({vertical:"images",page:1}));
  await assert.rejects(h.search({vertical:"images",safesearch:"moderate"}));
  assert.equal(h.requests.length,4);
});

test("Excluded Brave sources do not exhaust the local snippet budget",async t => {
  const h = setup(t,"brave",() => json({sources:[{url:a,site_name:"allowed"}],grounding:{generic:[
    {url:b,snippets:["out of scope"]},{url:a,snippets:["evidence","extra"]},
  ]}}));
  const group = await h.search({includeDomains:["a.test"],maxSnippets:1});
  assert.equal(group.results[0].content,"evidence");
  assert.equal(group.results[0].siteName,"allowed");
  assert.equal(group.omittedResultCount,1);
  assert.equal(group.omittedSnippetCount,2);
});

test("Domain filters normalize DNS root dots and reject explicit ports before dispatch",async t => {
  const h = setup(t,"brave",() => json({results:[{url:"https://a.test./page"},{url:b}]}));
  assert.deepEqual((await h.search({excludeDomains:["a.test"]})).results.map(r=>r.url),[b]);
  assert.deepEqual((await h.search({includeDomains:["b.test."]})).results.map(r=>r.url),[b]);
  for (const host of ["a.test:443","http://a.test:80","https://a.test:443/docs","a.test:8080"])
    await assert.rejects(h.search({includeDomains:[host]}),/ports/);
  const brave = createSearchProvider({provider_search:"brave",apiKeys:{brave:"fake-key-brave"}});
  await assert.rejects(brave.search({...q,includeDomains:["*"]}),/filter/);
  await assert.rejects(brave.search({...q,local:{city:"東京",country:"JP"}}),/local/);
  await assert.rejects(h.execute("web_search",{...q,local:{city:"東京",country:"JP"}}),/local/);
  assert.equal(h.requests.length,2);
});

test("Firecrawl keeps the original section URL when matching paid page reads",async t => {
  const h = setup(t,"firecrawl",({url}) => url.pathname.endsWith("/search")
    ? json({data:{web:[{url:a+"#intro",description:"preview"}]}})
    : json({data:{markdown:"full content",metadata:{statusCode:200}}}));
  const group = await h.search({extraction:"pages",pageLimit:1});
  assert.equal(h.requests[1].body.url,a);
  assert.equal(group.results[0].url,a+"#intro");
  assert.equal(group.results[0].content,"full content");
  assert.equal(group.results[0].evidence,"extracted");
});

test("Firecrawl independent indexes retain citations, scope, relationship and passage signals", async t => {
  const paper = {paperId:"paper-id",ids:{arxiv:["1706.03762"]},authors:"Alice, Bob",abstract:"idea",createdDate:"2017-06-01"};
  const h = setup(t,"firecrawl",({url}) => {
    if (url.pathname.endsWith("/developer")) return json({partial:true,repos:[{repo:"nodejs/node",indexed:true}],
      results:[{url:a,id:"gh",license:"MIT",passages:[{text:"",score:0.5},{text:"abort",score:0.91}]}]});
    if (url.pathname.endsWith("/gov")) return json({data:{gov:[{url:b,jurisdiction:"us",court:"scotus",cites:["case"]}]}});
    if (url.pathname.endsWith("/map")) return json({links:[{url:a},{url:b},{url:"https://sub.a.test/"}]});
    if (url.pathname.endsWith("/similar")) return json({results:[{...paper,signals:{semantic:0.74}}]});
    if (url.pathname.endsWith("/papers")) return json({results:[paper]});
    return json({paper,passages:[{text:"evidence",score:0.9}]});
  });
  const dev = await h.search({vertical:"developer",developer:{repos:["nodejs/node"],minStars:10,types:["issue"],passages:1}});
  assert.equal(h.requests[0].body.min_stars,10);
  assert.equal(dev.supplements.scopes[0].indexed,true);
  assert.equal(dev.results[0].passageRanges[0].score,0.91);
  assert.equal(dev.notices[0].code,"PARTIAL_INDEX");
  const gov = await h.search({vertical:"gov",court:"scotus",jurisdiction:"us",issuerDomain:"a.test"});
  assert.equal(h.requests[1].url.searchParams.get("sources"),"gov");
  assert.deepEqual(gov.results[0].cites,["case"]);
  const map = await h.search({vertical:"map",siteUrl:a,sitemap:"only"});
  assert.deepEqual(map.results.map(r=>r.url),[a]);
  const papers = await h.search({vertical:"papers",from:"2017-01-01",to:"2018-01-01"});
  assert.equal(papers.results[0].url,"https://arxiv.org/abs/1706.03762");
  assert.deepEqual(papers.results[0].authors,["Alice","Bob"]);
  const paperId = "arxiv:1706.03762";
  assert.equal((await h.search({vertical:"paper",paperId})).results[0].content,"evidence");
  const related = await h.search({vertical:"related",paperId,relationship:"similar"});
  assert.equal(related.results[0].signals.semantic,0.74);
  assert.equal(h.requests[5].url.searchParams.get("intent"),q.query);
  await assert.rejects(h.search({vertical:"related"}),/paperId/);
  await assert.rejects(h.search({vertical:"map",siteUrl:"file:///etc"}));
  assert.equal(h.requests.length,6);
});

test("Firecrawl groups share one output cap; no implicit actions, tools or anonymous retries", async t => {
  const h = setup(t,"firecrawl",(_,n) => n === 2 ? json({error:"private-error"},402) : json({
    creditsUsed:2,data:{web:[{url:a},{url:c}],news:[{url:b}],tools:["private-error"],
      additionalResults:[{type:"stock",data:{prices:[{ticker:"TEST",price:10,as_of:"2026-01-01"}]}}]},
  }));
  const result = await h.search({sources:["web","news"],groupLimit:1,enrichment:true,numResults:2,safe:true});
  assert.deepEqual(result.results.map(r=>r.url),[a,b]);
  assert.equal(result.supplements.stock[0].symbol,"TEST");
  assert.equal(h.events.find(e=>e.credits)?.credits,2);
  const denied = await h.search({});
  assert.equal(denied.error.reason,"credits");
  assert.equal(h.requests.length,2);
  assert.ok(h.requests[1].headers.has("authorization"));
  h.configure({firecrawlAnonymous:true});
  await h.search({});
  assert.equal(h.requests[2].headers.has("authorization"),false);
  for (const patch of [
    {scrapeOptions:{formats:["markdown"],headers:{}}},{scrapeOptions:{actions:[]}},
    {includeDomains:["a.test"],excludeDomains:["b.test"]},{categories:["gov","developer"]},
    {scrape:true,extraction:"included"},{query:"x".repeat(501)},
  ]) await assert.rejects(h.execute("web_search",{...q,...patch}));
  assert.equal(h.requests.length,3);
});

test("Firecrawl projects company and catalogue fields, never instructions or endpoints",async t => {
  const h = setup(t,"firecrawl",() => json({data:{
    additionalResults:[{type:"company",data:{name:"Example",domain:"a.test",secret:"private-error"}}],
    tools:[{provider:"data",capability:"stock",creditsCost:2,description:"private-error",endpoint:b},
      {provider:"data",capability:"do something"}],
  }}));
  const group = await h.search({sources:["alexandria"],enrichment:true});
  assert.deepEqual(group.supplements.company,{name:"Example",domain:"a.test"});
  assert.deepEqual(group.supplements.catalogue,[{provider:"data",capability:"stock",creditsCost:2}]);
  assert.equal((await h.search({})).supplements,undefined);
  assert.equal(h.requests.length,2);
});

test("Firecrawl honors exact host policy, cache misses, PDF and product controls", async t => {
  const h = setup(t,"firecrawl",(_,n) => n === 1 ? json({code:"SCRAPE_LOCKDOWN_CACHE_MISS"},404)
    : json({data:{markdown:"page",product:{price:10},links:[b,"file:///etc"],images:[c],
      metadata:{statusCode:200,cacheState:"hit",cachedAt:"2026-01-01",numPages:2}}}),
  {firecrawlHosts:["a.test"]});
  assert.equal((await h.page({url:b})).reason,"policy");
  await assert.rejects(h.search({scrape:true}),/firecrawlHosts/);
  await assert.rejects(h.page({cacheOnly:true,refresh:true}));
  assert.equal(h.requests.length,0);
  assert.equal((await h.page({lockdown:true,cacheOnly:true})).reason,"cache_miss");
  assert.equal(h.requests[0].body.minAge,1);
  const result = await h.page({pdf:{maxPages:2,mode:"fast"},links:true,imageLinks:true,
    includeTags:["main"],storeInCache:false,checkPromptInjection:true,zeroDataRetention:true});
  assert.deepEqual(h.requests[1].body.parsers,[{type:"pdf",maxPages:2,mode:"fast"}]);
  assert.deepEqual(result.links,[b]);
  assert.equal(result.cacheState,"hit");
  assert.equal(result.numPages,2);
  const product = await h.page({product:true});
  assert.equal(JSON.parse(product.content).price,10);
  assert.deepEqual(h.requests[2].body.formats,["product"]);
});

test("Exa separates source metadata, highlights, previews, generated fields and Decisions", async t => {
  const h = setup(t,"exa",() => json({
    results:[{url:a,author:"Jane",publishedDate:"2020-01-01",highlights:["abc","defg"],
      entities:[{type:"person",id:"private-error"},{type:"publication",properties:{doi:"10.1/test",citationCount:12}}]},
      {url:b,title:"Podcast",publishedDate:"2026-01-01"}],
    notices:[{code:"RESTRICTIONS_RELAXED",message:"Relaxed"}],
    output:{content:{summary:"generated",hidden:"private-error"},
      grounding:[null,{field:"summary",confidence:"high",citations:[null,{url:a},{url:"file:///etc"}]}]},
    decisions:{answers:{found:{type:"noul",noul:0.25},which:{type:"refusal"},rating:{type:"score",score:1.75,confidence:2}}},
  }));
  const group = await h.search({highlightQuery:"specific",highlightCharacters:5,userLocation:"DE",moderation:true,preset:"publication"});
  assert.equal(group.results[0].siteName,"a.test");
  assert.equal(group.results[0].author,"Jane");
  assert.equal(group.results[0].entities[0].citations,12);
  assert.equal(group.results[0].content,"abc\nd");
  assert.equal(group.results[0].passageRanges[1].end,5);
  assert.equal(group.omittedContextCharacters,3);
  assert.equal(group.results[1].evidence,"metadata");
  assert.equal(group.supplements,undefined);
  assert.equal(h.requests[0].body.contents.highlights.query,"specific");
  assert.equal(h.requests[0].body.category,"publication");
  assert.equal(h.requests[0].headers.has("Exa-Beta"),false);
  const dynamic = await h.execute("web_search",{...q,dynamic:true,highlightVerbosity:"low"});
  assert.equal(dynamic.details.queries[0].relaxed,true);
  assert.equal(h.requests[1].headers.get("Exa-Beta"),"dynamic-highlights-2026-08-28");
  assert.equal(h.requests[1].body.contents.highlights.verbosity,"low");
  const deep = await h.search({type:"deep-lite",additionalQueries:["other"],outputFields:["summary"]});
  assert.equal(deep.supplements.generated[0].text,"generated");
  assert.deepEqual(deep.supplements.grounding[0].citations,[{url:a}]);
  const decisions = [
    {name:"found",type:"noul",instructions:"Is the API present?"},
    {name:"which",type:"choice",instructions:"Which platform?",criteria:["Node","Browser"]},
    {name:"rating",type:"score",instructions:"Evidence strength",criteria:["low","high"]},
  ];
  const result = await h.search({decisions,type:"lite"});
  assert.deepEqual(result.supplements.decisions.map(d=>d.type),["noul","refusal","score"]);
  assert.equal(result.supplements.decisions[0].noul,0.25);
  assert.equal(result.supplements.decisions[2].confidence,undefined);
  assert.equal(h.requests[3].body.decisions.questions.which.criteria.option1,"Node");
  for (const args of [{dynamic:true,highlightCharacters:100},{outputFields:["name"]},
    {type:"deep",outputFields:["constructor"]},{decisions:[{...decisions[0],name:"prototype"}]}])
    await assert.rejects(h.search(args));
  assert.equal(h.requests.length,4);
});

test("Exa Contents reads nested extras, bounds same-origin subpages and signals the provider ceiling",async t => {
  const h = setup(t,"exa",() => json({results:[{url:a,text:"x".repeat(100000),
    extras:{links:[b,"file:///etc"],imageLinks:[c],richImageLinks:[{url:c,alt:"image"}]},
    subpages:[{url:a+"/child",text:"x".repeat(995)+"fake-key-exa"},{url:b,text:"private-error"}],
  }]}));
  const result = await h.page({verbosity:"compact",includeSections:["body"],linkStyle:"full",links:true,
    imageLinks:true,richImageLinks:true,subpages:2,subpageTarget:"hooks",offset:99980});
  assert.equal(h.requests[0].body.text.verbosity,"compact");
  assert.equal(result.upstreamTruncated,true);
  assert.equal(result.range.hasNext,false);
  assert.deepEqual(result.links,[b]);
  assert.equal(result.richImages[0].alt,"image");
  assert.equal(result.subpages.length,1);
  assert.notEqual(result.subpages[0].sourceId,result.sourceId);
  assert.ok(result.subpages[0].content.endsWith("*****"));
});

test("Exa fallback provenance persists on cache and find; explicit freshness cannot use markdown.new",async t => {
  const h = setup(t,"exa",({url}) => url.pathname === "/contents" ? json({results:[]}) :
    json({results:[{url:a,final_url:b,text:"cached passage"}]}),{fallbackProviders:["tinyfish"]});
  const result = await h.page({maxAgeMs:2000});
  assert.equal(result.servedBy,"tinyfish");
  assert.equal(result.fallbackReason,"missing_exa_content");
  assert.equal(result.freshness,"ttl:0");
  assert.equal(h.requests[1].body.ttl,0);
  const found = await h.page({maxAgeMs:2000,find:"passage"});
  assert.equal(found.fetchedAt,result.fetchedAt);
  assert.equal(found.servedBy,"tinyfish");
  assert.equal(found.find.count,1);
  assert.match((await h.page({find:"cached",maxAgeMs:0})).error,/Zero age/);
  assert.equal(h.requests.length,2);
  h.configure({fallbackProviders:[]});
  assert.ok((await h.page()).error);
  assert.equal(h.requests.length,3);
});

test("Exa policy refusals cannot trigger fallback; generated previews stay labelled", async t => {
  const h = setup(t,"exa",({url}) => url.pathname === "/contents"
    ? json({statuses:[{id:a,status:"error",error:{httpStatusCode:403}}]})
    : json({results:[{url:a,summary:"generated only"}]}));
  assert.equal((await h.page()).reason,"policy");
  const preview = (await h.search({extraction:"discovery"})).results[0];
  assert.equal(preview.evidence,"generated");
  assert.equal(preview.content,undefined);
  assert.equal(h.requests.length,2);
});

test("Exa stops forwarding refused URLs but still resolves unrelated misses",async t => {
  const h = setup(t,"exa",({url,body}) => {
    if (url.pathname === "/contents") return json({results:[]});
    if (url.hostname === "api.fetch.tinyfish.ai") return json({errors:[
      {url:a,error:"login_required"},{url:b,error:"bot_blocked",status:403},
    ]});
    if (url.hostname === "api.firecrawl.dev") return json({data:{markdown:"error",metadata:{statusCode:403}}});
    return json({success:true,content:"wrong fallback",url:body.url});
  });
  const {results} = await h.call("web_fetch",{urls:[a,b,c]});
  assert.deepEqual(h.requests.slice(2).map(r=>r.body.url),[c]);
  assert.deepEqual(results.map(r=>r.servedBy),["tinyfish","tinyfish","firecrawl"]);
  assert.deepEqual(results.map(r=>r.reason),["login_required","bot_blocked","policy"]);
  assert.ok(results.every(r=>r.error && !r.content));
});

test("A provider-wide access refusal stops fallback even when its message mentions a missing page",async t => {
  const h = setup(t,"exa",({url}) => url.pathname === "/contents"
    ? json({results:[]}) : json({error:"page_not_found: private-error"},403));
  const result = await h.page();
  assert.equal(result.reason,"policy");
  assert.equal(result.servedBy,"tinyfish");
  assert.equal(h.requests.length,2);
});

test("EU and historical Exa fail closed; snapshot requests isolate dates and never call current fallback",async t => {
  const now = new Date(Date.now()-86400000).toISOString();
  const h = setup(t,"exa",() => json({results:[]}),{exaRegion:"eu"});
  await h.search({type:"lite"});
  await h.page();
  await assert.rejects(h.search({type:"deep"}),/EU/);
  await assert.rejects(h.search({snapshotAsOf:now}),/entitled/);
  assert.equal(h.requests.length,2);
  assert.ok(h.requests.every(r => r.url.origin === "https://api.eu.exa.ai" && r.headers.get("x-api-key") === "fake-key-eu"));
  h.configure({exaRegion:"us",allowSnapshots:true});
  assert.equal((await h.search({snapshotAsOf:now})).snapshotAsOf,now);
  await h.page({snapshotAsOf:now});
  assert.equal(h.requests[2].body.contents.snapshotAsOf,now);
  assert.equal(h.requests[3].body.snapshotAsOf,now);
  await assert.rejects(h.search({snapshotAsOf:now,numResults:11}),/ten results/);
  await assert.rejects(h.page({snapshotAsOf:now,urls:[b]}),/one URL/);
  for (const args of [{snapshotAsOf:now,maxAgeHours:-1},{snapshotAsOf:now,subpages:1},{snapshotAsOf:"2020-01-01T00:00:00Z"}])
    await assert.rejects(h.page(args));
  assert.equal(h.requests.length,4);
});

test("Secondary is opt-in, gated by evidence and budget, with canonical fusion and provenance",async t => {
  const h = setup(t,"exa",({url}) => url.hostname === "api.exa.ai" ?
    json({results:[{url:a,highlights:["one"]},{url:b,highlights:["two"]}]}) :
    json({grounding:{generic:[{url:b+"#anchor",snippets:["two"]},{url:c,snippets:["three"]}]}}));
  await assert.rejects(h.search({secondary:"brave"}),/authorized/);
  h.configure({secondaryProviders:["brave"]});
  await h.search({secondary:"brave",minimumResults:2});
  assert.equal(h.requests.length,1);
  const merged = await h.search({secondary:"brave",minimumResults:3});
  assert.deepEqual(merged.results.map(r=>r.url),[b,a,c]);
  assert.deepEqual(merged.results[0].providers,["exa","brave"]);
  assert.equal(h.requests.length,3);
  const limited = await h.search({secondary:"brave",requestLimit:1});
  assert.equal(limited.notices[0].code,"SECONDARY_FAILED");
  assert.equal(h.requests.length,4);
  assert.doesNotMatch(JSON.stringify(h.events),/pipeline|cancellation evidence|fake-key-|a\.test/);
});

test("Public provider factories enforce snapshot policy before dispatch",async t => {
  const h = setup(t,"exa",()=>json({results:[]}));
  const config = {provider_search:"exa",provider_fetch:"exa",apiKeys:{exa:"fake-key-exa"}};
  const snapshotAsOf = new Date(Date.now()-86400000).toISOString();
  await assert.rejects(createSearchProvider(config).search({...q,snapshotAsOf}),/entitled/);
  await assert.rejects(createFetchProvider(config).fetch({url:a,snapshotAsOf}),/entitled/);
  const allowed = {...config,allowSnapshots:true};
  await assert.rejects(createFetchProvider(allowed).fetch({urls:[a,b],snapshotAsOf}),/one URL/);
  await assert.rejects(createFetchProvider(allowed).fetch({url:a,snapshotAsOf:"not-a-date"}),/snapshotAsOf/);
  await assert.rejects(createSearchProvider(allowed).search({...q,snapshotAsOf,numResults:11}),/ten results/);
  assert.equal(h.requests.length,0);
});

test("Secondary threshold counts distinct URLs and emits Exa diagnostics",async t => {
  const h = setup(t,"brave",({url})=>url.hostname === "api.exa.ai"
    ? json({results:[{url:b,highlights:["evidence"]}]})
    : json({results:[{url:a},{url:a+"#anchor"}]}),{secondaryProviders:["exa"]});
  const group = await h.search({secondary:"exa",minimumResults:2});
  assert.deepEqual(group.results.map(r=>r.url),[a,b]);
  assert.equal(h.requests.length,2);
  assert.equal(h.exaEvents.length,1);
  assert.equal(h.exaEvents[0].endpoint,"/search");
});

test("Concurrent searches never share responses across accounts",async t => {
  const pending = Promise.withResolvers();
  const h = setup(t,"exa",async ({headers})=>{
    await pending.promise;
    return json({results:[{url:headers.get("x-api-key") === "fake-key-exa" ? a : b}]});
  });
  const first = h.search({});
  await new Promise(resolve=>setImmediate(resolve));
  h.configure({apiKeys:{exa:"fake-key-other"}});
  const second = h.search({});
  pending.resolve();
  assert.deepEqual((await Promise.all([first,second])).map(g=>g.results[0].url),[a,b]);
  assert.equal(h.requests.length,2);
});

test("Concurrent batches share identical flights, not different options, and preserve order on cancellation",async t => {
  const pending = Promise.withResolvers();
  const h = setup(t,"exa",async ({body}) => {
    await pending.promise;
    return json({results:[{url:a,title:body.query,highlights:["text"]}]});
  });
  const abort = new AbortController();
  const batch = h.call("web_search",{queries:[q.query,"second","third"],purpose:q.purpose,concurrency:2});
  const same = h.call("web_search",q,abort.signal);
  const other = h.search({highlightCharacters:100});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.requests.map(r=>r.body.query),[q.query,"second",q.query]);
  abort.abort();
  await assert.rejects(same,/cancelled/);
  assert.equal(h.requests[0].signal.aborted,false);
  pending.resolve();
  assert.deepEqual((await batch).queries.map(r=>r.results[0].title),[q.query,"second","third"]);
  await other;
  assert.equal(h.requests.length,4);
});

test("Errors distinguish quota and throttling without exposing provider bodies",async t => {
  const h = setup(t,"tinyfish",() => json({error:"daily quota private-error"},429,{"Retry-After":"1"}));
  const group = await h.search({});
  assert.equal(group.error.reason,"daily_quota");
  assert.equal(group.error.retryAfterMs,1000);
  assert.equal(h.requests.length,1);
});

test("Byte trimming keeps passage endpoints within redacted code and search content",async t => {
  const h = setup(t,"exa",() => json({results:[{url:a,highlights:["abc","漢".repeat(32000)]}]}));
  for (const name of ["web_search","code_search"]) {
    const result = await h.call(name,q);
    const row = (result.queries?.[0] ?? result).results[0];
    assert.equal(row.passageRanges.at(-1).end,row.content.length);
    assert.ok(row.passageRanges.at(-1).truncated);
    assert.ok(row.truncated);
  }
  assert.ok(h.events.some(e=>e.tool === "web_search" && e.omittedBytes > 0));
});
