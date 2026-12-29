// Multi-source book discovery. Only explicitly public full-text files are marked downloadable.
const TIMEOUT_MS = 10000;
function json(res,status,data){res.statusCode=status;res.setHeader("Content-Type","application/json; charset=utf-8");res.setHeader("Cache-Control","no-store");res.end(JSON.stringify(data))}
async function get(url){
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),TIMEOUT_MS);
  try{
    const r=await fetch(url,{signal:controller.signal,headers:{"Accept":"application/json"}});
    if(!r.ok)throw new Error("HTTP "+r.status);
    return await r.json();
  }finally{clearTimeout(timer)}
}
function safeUrl(value,hosts){
  try{const u=new URL(value);return u.protocol==="https:"&&hosts.includes(u.hostname)&&!u.username&&!u.password&&(!u.port||u.port==="443")?u.href:null}catch(e){return null}
}
function safeGutenbergDownload(value){
  const url=safeUrl(value,["www.gutenberg.org","aleph.gutenberg.org"]);
  if(!url)return null;
  const u=new URL(url);
  return /^\\/cache\\/epub\\/\\d+\\/[^/]+\\.(?:epub|txt|html?)$/i.test(u.pathname)||
    /^\\/ebooks\\/\\d+\\.(?:epub(?:\\.images|\\.noimages)?|txt(?:\\.utf-8)?|html(?:\\.images)?)$/i.test(u.pathname)?url:null;
}
function clean(v){return String(v||"").replace(/<[^>]*>/g," ").replace(/\\s+/g," ").trim().slice(0,600)}
async function openLibrary(author,title){
  const p=new URLSearchParams({limit:"10",fields:"key,title,author_name,first_publish_year,edition_count,has_fulltext,ia,cover_i"});
  if(title)p.set("title",title);if(author)p.set("author",author);
  if(!title&&!author)throw new Error("Введите автора или название");
  const d=await get("https://openlibrary.org/search.json?"+p);
  return (d.docs||[]).map(x=>{
    const work=safeUrl("https://openlibrary.org"+(x.key||""),["openlibrary.org"]);
    const ia=Array.isArray(x.ia)?x.ia[0]:null;
    const read=ia?safeUrl("https://archive.org/details/"+encodeURIComponent(ia),["archive.org"]):work;
    return {id:"ol:"+x.key,title:clean(x.title)||"Без названия",author:(x.author_name||[]).join(", "),year:x.first_publish_year||null,source:"Open Library",description:x.edition_count?("Изданий в каталоге: "+x.edition_count):"",downloadUrl:null,readUrl:read,recordUrl:work,kind:x.has_fulltext?"read":"catalog",accessNote:x.has_fulltext?"Есть цифровая копия; условия чтения и выдачи зависят от экземпляра.":"В каталоге есть описание, полный текст не подтверждён."};
  });
}
async function googleBooks(author,title){
  const terms=[title&&"intitle:"+title,author&&"inauthor:"+author].filter(Boolean).join(" ");
  if(!terms)return [];
  const p=new URLSearchParams({q:terms,maxResults:"10",printType:"books",country:"UA"});
  const d=await get("https://www.googleapis.com/books/v1/volumes?"+p);
  return (d.items||[]).map(x=>{
    const v=x.volumeInfo||{},a=x.accessInfo||{},sale=x.saleInfo||{};
    const full=a.viewability==="ALL_PAGES"||a.accessViewStatus==="FULL_PUBLIC_DOMAIN";
    const epub=full&&a.epub?.isAvailable?safeUrl(a.epub.downloadLink,["books.google.com"]):null;
    const pdf=full&&a.pdf?.isAvailable?safeUrl(a.pdf.downloadLink,["books.google.com"]):null;
    return {id:"gb:"+x.id,title:clean(v.title)||"Без названия",author:(v.authors||[]).join(", "),year:(v.publishedDate||"").slice(0,4)||null,source:"Google Книги",description:clean(v.description),downloadUrl:null,downloadFormat:null,readUrl:safeUrl(a.webReaderLink,["books.google.com"]),recordUrl:safeUrl(v.infoLink,["books.google.com"])||"https://books.google.com/",kind:full?"full":a.viewability==="PARTIAL"?"preview":sale.saleability==="FOR_SALE"?"purchase":"catalog",accessNote:full?"Полный просмотр разрешён; загрузка доступна только если Google опубликовал файл.":a.viewability==="PARTIAL"?"Доступен только ознакомительный просмотр.":sale.saleability==="FOR_SALE"?"Доступно для покупки.":"Полный просмотр не подтверждён."};
  });
}
async function gutenberg(author,title){
  const q=[author,title].filter(Boolean).join(" ");
  if(!q)return [];
  const d=await get("https://gutendex.com/books?"+new URLSearchParams({search:q}));
  return (d.results||[]).map(x=>{
    const f=x.formats||{};
    const epub=safeGutenbergDownload(f["application/epub+zip"]);
    const txt=safeGutenbergDownload(f["text/plain; charset=utf-8"]||f["text/plain; charset=us-ascii"]||f["text/plain"]);
    const html=safeGutenbergDownload(f["text/html; charset=utf-8"]||f["text/html"]);
    const dl=epub||txt||html;
    return {id:"pg:"+x.id,title:clean(x.title)||"Без названия",author:(x.authors||[]).map(a=>a.name).join(", "),year:null,source:"Project Gutenberg",description:(x.languages||[]).join(", ")+" · скачиваний: "+(x.download_count||0),downloadUrl:dl,downloadFormat:epub?"EPUB":txt?"TXT":html?"HTML":null,readUrl:html||safeUrl("https://www.gutenberg.org/ebooks/"+x.id,["www.gutenberg.org"]),recordUrl:safeUrl("https://www.gutenberg.org/ebooks/"+x.id,["www.gutenberg.org"]),kind:"full",accessNote:"Полный текст из открытого каталога Project Gutenberg."};
  });
}
async function wikisource(author,title){
  const q=[title,author].filter(Boolean).join(" ");
  if(!q)return [];
  const params=new URLSearchParams({action:"query",generator:"search",gsrsearch:q,gsrlimit:"8",prop:"extracts|info",exintro:"1",explaintext:"1",inprop:"url",format:"json",formatversion:"2"});
  const d=await get("https://ru.wikisource.org/w/api.php?"+params.toString());
  return ((d.query&&d.query.pages)||[]).map(p=>{
    const read=safeUrl(p.fullurl,["ru.wikisource.org"]);
    return {id:"ws:"+p.pageid,title:clean(p.title)||"Без названия",author:"",year:null,source:"Викитека",description:clean(p.extract),downloadUrl:null,downloadFormat:null,readUrl:read,recordUrl:read,kind:"read",accessNote:"Текст размещён в Викитеке; полноту произведения проверь на странице."};
  }).filter(x=>x.title&&x.readUrl);
}
async function downloadFile(req,res){
  const raw=String(req.body?.url||"");
  let u;try{u=new URL(raw)}catch(e){return json(res,400,{error:"Некорректная ссылка на файл."})}
  if(!safeGutenbergDownload(u.href))return json(res,403,{error:"Разрешены только опубликованные файлы Project Gutenberg."});
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),15000);
  try{
    let response=await fetch(u.href,{redirect:"manual",signal:controller.signal});
    for(let i=0;i<4&&[301,302,303,307,308].includes(response.status);i++){
      const location=response.headers.get("location");if(!location)throw new Error("Источник вернул пустое перенаправление.");
      u=new URL(location,u);
      if(!safeGutenbergDownload(u.href))throw new Error("Источник перенаправил на адрес вне разрешённых файлов Gutenberg.");
      response=await fetch(u.href,{redirect:"manual",signal:controller.signal});
    }
    if(!response.ok)throw new Error("Источник вернул HTTP "+response.status+".");
    const declared=Number(response.headers.get("content-length")||0);
    if(declared>4*1024*1024)throw new Error("Файл больше допустимого размера 4 МБ.");
    const bytes=new Uint8Array(await response.arrayBuffer());
    if(!bytes.length||bytes.length>4*1024*1024)throw new Error("Файл пустой или превышает лимит 12 МБ.");
    const type=response.headers.get("content-type")||"application/octet-stream";
    res.statusCode=200;res.setHeader("Content-Type",type);res.setHeader("Content-Length",String(bytes.length));
    res.setHeader("Content-Disposition",'attachment; filename="book-download"');res.setHeader("Cache-Control","no-store");res.end(Buffer.from(bytes));
  }catch(e){json(res,502,{error:String(e.message||"Не удалось получить файл.")})}
  finally{clearTimeout(timer)}
}
export default async function handler(req,res){
  if(req.method!=="POST"){res.setHeader("Allow","POST");return json(res,405,{error:"Method not allowed"})}
  if(req.body?.action==="download")return downloadFile(req,res);
  const author=clean(req.body?.author),title=clean(req.body?.title);
  if(!author&&!title)return json(res,400,{error:"Укажите автора или название книги."});
  if(author.length>180||title.length>240)return json(res,400,{error:"Слишком длинный запрос."});
  const tasks=[["Open Library",()=>openLibrary(author,title)],["Google Books",()=>googleBooks(author,title)],["Project Gutenberg",()=>gutenberg(author,title)],["Викитека",()=>wikisource(author,title)]];
  const settled=await Promise.allSettled(tasks.map(t=>t[1]()));
  const results=[],sources=[];
  settled.forEach((s,i)=>{
    if(s.status==="fulfilled"){results.push(...s.value);sources.push({name:tasks[i][0],ok:true,count:s.value.length})}
    else sources.push({name:tasks[i][0],ok:false,error:String(s.reason?.message||"Источник временно недоступен").slice(0,160)});
  });
  const seen=new Set(),unique=results.filter(x=>{const k=(x.source+"|"+x.title+"|"+x.author).toLocaleLowerCase();if(seen.has(k))return false;seen.add(k);return true});
  unique.sort((a,b)=>(a.downloadUrl?0:1)-(b.downloadUrl?0:1)||(a.kind==="full"?0:1)-(b.kind==="full"?0:1));
  return json(res,200,{results:unique.slice(0,30),sources,query:{author,title}});
}
