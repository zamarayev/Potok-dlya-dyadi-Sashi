// Public Litlib OPDS catalog and explicitly linked FB2.ZIP files.
// This endpoint never follows HTML reader challenges and never guesses file URLs.
const CATALOG_HOST = "fb.litlib.net";
const MAX_FEED_BYTES = 5 * 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const TIMEOUT_MS = 12000;

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}
function decodeXml(value) {
  return String(value).replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e) => {
    const k=e.toLowerCase();
    if(k==="amp")return "&"; if(k==="lt")return "<"; if(k==="gt")return ">";
    if(k==="quot")return '"'; if(k==="apos")return "'";
    const n=k.startsWith("#x")?parseInt(k.slice(2),16):parseInt(k.slice(1),10);
    return Number.isFinite(n)&&n>0&&n<=0x10ffff?String.fromCodePoint(n):"";
  });
}
function parseXml(source) {
  const root={name:"#root",attrs:{},children:[],text:""};
  const stack=[root];
  const tokens=String(source).match(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<[^>]+>|[^<]+/g)||[];
  for(const token of tokens){
    if(token.startsWith("<!--")||token.startsWith("<?"))continue;
    if(token.startsWith("<![CDATA[")){stack[stack.length-1].text+=token.slice(9,-3);continue}
    if(/^<\//.test(token)){if(stack.length>1)stack.pop();continue}
    if(/^<!/.test(token))continue;
    if(token[0]==="<"){
      const m=token.match(/^<\s*([^\s/>]+)/);if(!m)continue;
      const attrs={};const rest=token.slice(m[0].length,-1);
      for(const a of rest.matchAll(/([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g))attrs[a[1]]=decodeXml(a[3]??a[4]??"");
      const node={name:m[1],attrs,children:[],text:""};
      stack[stack.length-1].children.push(node);
      if(!/\/\s*>$/.test(token))stack.push(node);
    } else stack[stack.length-1].text+=decodeXml(token);
  }
  return root;
}
function local(name){return name.split(":").pop().toLowerCase()}
function children(node,name){return node.children.filter(n=>local(n.name)===name)}
function first(node,name){return children(node,name)[0]||null}
function value(node,name){const n=first(node,name);return n?textOf(n).trim():""}
function textOf(node){return node.text+node.children.map(textOf).join("")}
function parseFeed(xml) {
  const root=parseXml(xml),feed=[...root.children].find(n=>local(n.name)==="feed")||root;
  const entries=children(feed,"entry");
  const links=children(feed,"link");
  const next=links.find(l=>(l.attrs.rel||"").split(/\s+/).includes("next"));
  const search=links.find(l=>(l.attrs.rel||"").split(/\s+/).includes("search"));
  const books=entries.map(entry=>{
    const links=children(entry,"link");
    const file=links.find(l=>/application\/fb2\+zip/i.test(l.attrs.type||"")&&l.attrs.href);
    const authors=children(entry,"author").map(a=>value(a,"name")).filter(Boolean);
    return {
      id:value(entry,"id"),
      title:value(entry,"title")||"Без названия",
      author:authors.join(", "),
      language:value(entry,"language"),
      summary:value(entry,"summary").replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim().slice(0,500),
      fileUrl:file?file.attrs.href:null
    };
  }).filter(b=>b.id&&b.title);
  // OPDS navigation feeds place section links inside <entry>, not only
  // as top-level <feed><link> elements. Treat those entries as navigation,
  // never as downloadable books.
  const entryNavigation=[];
  const navigationEntryKeys=new Set();
  for(const entry of entries){
    const entryLinks=children(entry,"link");
    const navLink=entryLinks.find(l=>{
      const rel=(l.attrs.rel||"").split(/\s+/);
      const type=l.attrs.type||"";
      return rel.includes("subsection")||/profile=opds-catalog\s*;\s*kind=navigation/i.test(type);
    });
    if(navLink&&navLink.attrs.href){
      navigationEntryKeys.add(entry);
      entryNavigation.push({rel:navLink.attrs.rel||"subsection",href:navLink.attrs.href,title:value(entry,"title")||navLink.attrs.title||navLink.attrs.href,type:navLink.attrs.type||""});
    }
  }
  const books=entries.filter(entry=>!navigationEntryKeys.has(entry)).map(entry=>{
    const entryLinks=children(entry,"link");
    const file=entryLinks.find(l=>/application\/fb2\+zip/i.test(l.attrs.type||"")&&l.attrs.href);
    const authors=children(entry,"author").map(a=>value(a,"name")).filter(Boolean);
    return {
      id:value(entry,"id"),
      title:value(entry,"title")||"Без названия",
      author:authors.join(", "),
      language:value(entry,"language"),
      summary:value(entry,"summary").replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim().slice(0,500),
      fileUrl:file?file.attrs.href:null
    };
  }).filter(b=>b.id&&b.title);
  const navigation=links.filter(l=>l.attrs.href&&!(l.attrs.rel||"").split(/\s+/).some(r=>["self","next","search"].includes(r))).map(l=>({rel:l.attrs.rel||"",href:l.attrs.href,title:l.attrs.title||l.attrs.href,type:l.attrs.type||""})).concat(entryNavigation);
  return {title:value(feed,"title")||"Каталог LitLib",updated:value(feed,"updated"),books,nextUrl:next?.attrs.href||null,searchUrl:search?.attrs.href||null,searchType:search?.attrs.type||"",navigation};
}
async function fetchLimited(url,maxBytes,accept,range) {
  let u=new URL(url);
  if(u.protocol!=="https:"||u.hostname!==CATALOG_HOST||u.username||u.password||u.port&&u.port!=="443")throw new Error("Разрешены только HTTPS-ссылки каталога fb.litlib.net.");
  let response=await fetch(u,{redirect:"manual",signal:AbortSignal.timeout(TIMEOUT_MS),headers:{...(accept?{Accept:accept}:{}),...(range?{Range:range}:{})}});
  for(let i=0;response.status>=300&&response.status<400&&i<3;i++){
    const loc=response.headers.get("location");if(!loc)break;
    const next=new URL(loc,u);
    if(next.protocol!=="https:"||next.hostname!==CATALOG_HOST)throw new Error("Каталог перенаправил на другой сайт; переход остановлен.");
    u=next;response=await fetch(u,{redirect:"manual",signal:AbortSignal.timeout(TIMEOUT_MS),headers:{...(accept?{Accept:accept}:{}),...(range?{Range:range}:{})}});
  }
  if(!response.ok)throw new Error("Litlib вернул HTTP "+response.status+".");
  const reader=response.body?.getReader?.();let chunks=[],size=0;
  if(reader){while(true){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>maxBytes){await reader.cancel();throw new Error("Файл превышает безопасный лимит размера.");}chunks.push(part.value)}}
  else {const b=new Uint8Array(await response.arrayBuffer());size=b.byteLength;if(size>maxBytes)throw new Error("Файл превышает безопасный лимит размера.");chunks=[b]}
  const out=new Uint8Array(size);let offset=0;for(const c of chunks){out.set(c,offset);offset+=c.byteLength}
  return {bytes:out,type:response.headers.get("content-type")||"",url:u.href,status:response.status,contentRange:response.headers.get("content-range")||"",contentLength:response.headers.get("content-length")||""};
}
module.exports=async function handler(req,res){
  if(req.method!=="POST")return send(res,405,{error:"Используйте POST."});
  let body=req.body;if(typeof body==="string"){try{body=JSON.parse(body)}catch(_){body=null}}
  if(!body||!["catalog","download"].includes(body.action))return send(res,400,{error:"Неизвестное действие."});
  try{
    if(body.action==="catalog"){
      const raw=typeof body.url==="string"?body.url:"https://fb.litlib.net/top";
      const url=new URL(raw);
      if(url.hostname!==CATALOG_HOST||url.protocol!=="https:"||url.username||url.password||url.port&&url.port!=="443")throw new Error("Вставьте HTTPS-ссылку на публичный каталог fb.litlib.net.");
      let target=url.href;
      if(typeof body.query==="string"&&body.query.trim()){
        const rootResult=await fetchLimited(target,MAX_FEED_BYTES,"application/atom+xml, application/xml, text/xml");
        const rootFeed=parseFeed(new TextDecoder("utf-8").decode(rootResult.bytes));
        if(!rootFeed.searchUrl)throw new Error("Этот раздел каталога не публикует поиск по OPDS.");
        const searchUrl=new URL(rootFeed.searchUrl,target);
        if(searchUrl.protocol!=="https:"||searchUrl.hostname!==CATALOG_HOST||searchUrl.username||searchUrl.password||searchUrl.port&&searchUrl.port!=="443")throw new Error("Ссылка поиска ведёт за пределы каталога Litlib.");
        let template=searchUrl.href;
        if(/opensearchdescription\+xml/i.test(rootFeed.searchType)){
          const descriptor=await fetchLimited(searchUrl.href,1024*1024,"application/opensearchdescription+xml, application/xml, text/xml");
          const doc=parseXml(new TextDecoder("utf-8").decode(descriptor.bytes));
          const urls=[];const walk=n=>{if(local(n.name)==="url"&&n.attrs.template)urls.push(n);for(const c of n.children)walk(c)};walk(doc);
          const candidate=urls.find(n=>/atom\/xml|opds/i.test(n.attrs.type||""));
          if(!candidate)throw new Error("В описании поиска Litlib нет ссылки на Atom/OPDS выдачу.");
          template=candidate.attrs.template;
        }
        if(!template.includes("{searchTerms}"))throw new Error("Шаблон поиска Litlib не содержит параметр searchTerms.");
        target=template.replace(/\{searchTerms\}/g,encodeURIComponent(body.query.trim()));
        const searchTarget=new URL(target,searchUrl);
        if(searchTarget.protocol!=="https:"||searchTarget.hostname!==CATALOG_HOST||searchTarget.username||searchTarget.password||searchTarget.port&&searchTarget.port!=="443")throw new Error("Поиск сформировал недопустимую ссылку.");
        target=searchTarget.href;
      }
      const result=await fetchLimited(target,MAX_FEED_BYTES,"application/atom+xml, application/xml, text/xml");
      const parsed=parseFeed(new TextDecoder("utf-8").decode(result.bytes));
      return send(res,200,parsed);
    }
    if(typeof body.url!=="string")return send(res,400,{error:"В записи каталога нет ссылки на файл."});
    const url=new URL(body.url);
    if(url.hostname!==CATALOG_HOST||url.protocol!=="https:"||!/^\/file\/\d+\.fb2\.zip$/.test(url.pathname)||url.search||url.hash||url.username||url.password||url.port&&url.port!=="443")throw new Error("Разрешена только прямая ссылка на FB2.ZIP, опубликованная в OPDS-записи.");
    const start=Number.isSafeInteger(body.start)&&body.start>=0?body.start:0;
    const end=Number.isSafeInteger(body.end)&&body.end>=start?Math.min(body.end,start+2*1024*1024-1):start+2*1024*1024-1;
    const result=await fetchLimited(url.href,2*1024*1024,"application/fb2+zip, application/zip, application/octet-stream","bytes="+start+"-"+end);
    if(!/zip|octet-stream|fb2/i.test(result.type))throw new Error("Источник не вернул архив FB2.ZIP.");
    let total=null,actualStart=start,actualEnd=start+result.bytes.length-1;
    if(result.contentRange){
      const match=result.contentRange.match(/^bytes ([0-9]+)-([0-9]+)[/]([0-9]+)$/i);
      if(!match)throw new Error("Источник вернул некорректный диапазон файла.");
      actualStart=Number(match[1]);actualEnd=Number(match[2]);total=Number(match[3]);
      if(actualStart!==start||actualEnd-actualStart+1!==result.bytes.length)throw new Error("Получен неполный фрагмент архива.");
    }else if(result.status===200){
      total=result.bytes.length;
      if(start!==0)throw new Error("Источник не поддерживает продолжение загрузки частями.");
    }
    res.statusCode=result.status===206?206:200;
    res.setHeader("Content-Type","application/octet-stream");
    res.setHeader("Content-Length",String(result.bytes.length));
    res.setHeader("X-File-Start",String(actualStart));
    res.setHeader("X-File-End",String(actualEnd));
    if(total!==null)res.setHeader("X-File-Size",String(total));
    res.setHeader("X-File-Done",String(total!==null&&actualEnd+1>=total));
    res.setHeader("Cache-Control","no-store");
    res.end(Buffer.from(result.bytes));
  }catch(error){send(res,422,{error:error?.name==="TimeoutError"?"Litlib не ответил вовремя. Попробуйте позже.":error.message||"Не удалось получить данные каталога."})}
};
