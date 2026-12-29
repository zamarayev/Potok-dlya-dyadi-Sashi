const TIMEOUT=9000,MAX_DOWNLOAD=24*1024*1024;
function send(res,status,body){res.statusCode=status;res.setHeader("Content-Type","application/json; charset=utf-8");res.setHeader("Cache-Control","no-store");res.end(JSON.stringify(body))}
function safeUrl(value,hosts){try{const u=new URL(value);return u.protocol==="https:"&&hosts.includes(u.hostname)&&!u.username&&!u.password&&(!u.port||u.port==="443")?u:null}catch(_){return null}}
function safeFile(value){const u=safeUrl(value,["www.gutenberg.org","gutenberg.org"]);return u&&/^\/cache\/epub\/\d+\/[^/]+\.(?:epub|txt)$/i.test(u.pathname)?u:null}
async function json(url){const r=await fetch(url,{signal:AbortSignal.timeout(TIMEOUT),headers:{Accept:"application/json"}});if(!r.ok)throw new Error("HTTP "+r.status);return r.json()}
function clean(v,n=500){return String(v||"").replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim().slice(0,n)}
async function gutenberg(q){
 const d=await json("https://gutendex.com/books/?search="+encodeURIComponent(q));
 return(d.results||[]).slice(0,10).map(b=>{
  const f=b.formats||{},ep=Object.entries(f).find(([k,v])=>/application\/epub\+zip/i.test(k)&&safeFile(v)),tx=Object.entries(f).find(([k,v])=>/^text\/plain/i.test(k)&&safeFile(v)),chosen=ep||tx,ht=Object.entries(f).find(([k,v])=>/^text\/html/i.test(k)&&safeUrl(v,["www.gutenberg.org","gutenberg.org"]));
  return{id:"gutendex:"+b.id,provider:"Project Gutenberg",title:clean(b.title,220),author:(b.authors||[]).map(x=>clean(x.name,120)).join(", "),year:null,language:(b.languages||[]).join(", "),description:clean((b.subjects||[]).slice(0,4).join(" · "),260),availability:chosen?"full-download":"read-online",availabilityLabel:chosen?(ep?"Полная книга · EPUB":"Полный текст · TXT"):"Страница книги",readUrl:ht?ht[1]:"https://www.gutenberg.org/ebooks/"+b.id,downloadUrl:chosen?chosen[1]:null,downloadFormat:ep?"epub":tx?"txt":null,sourceId:String(b.id)}
 })
}
async function google(title,author){
 const q=[title?"intitle:"+title:"",author?"inauthor:"+author:""].filter(Boolean).join("+"),d=await json("https://www.googleapis.com/books/v1/volumes?q="+encodeURIComponent(q)+"&maxResults=10&printType=books");
 return(d.items||[]).map(x=>{const v=x.volumeInfo||{},a=x.accessInfo||{},dl=a.epub&&a.epub.downloadLink,download=dl&&safeUrl(dl,["books.google.com","books.googleusercontent.com"])?dl:null,view=a.viewability||"NO_PAGES",read=v.previewLink&&safeUrl(v.previewLink,["books.google.com"])?v.previewLink:(v.infoLink||null);
 return{id:"google:"+x.id,provider:"Google Books",title:clean(v.title,220),author:(v.authors||[]).map(y=>clean(y,100)).join(", "),year:clean(v.publishedDate,12),language:clean(v.language,12),description:clean(v.description,320),availability:download&&view==="FULL"?"full-external":view==="FULL"||view==="ALL_PAGES"?"read-online":view==="PARTIAL"?"preview":"metadata",availabilityLabel:download&&view==="FULL"?"Полная EPUB-книга у Google":view==="FULL"||view==="ALL_PAGES"?"Полный просмотр на Google Books":view==="PARTIAL"?"Ознакомительный фрагмент":"Описание / карточка",readUrl:read,downloadUrl:download,downloadFormat:download?"epub":null,sourceId:x.id}
 }).filter(x=>x.title)
}
async function openLibrary(title,author,q){
 const p=new URLSearchParams({q,limit:"10",fields:"key,title,author_name,first_publish_year,subject"});if(title)p.set("title",title);if(author)p.set("author",author);
 const d=await json("https://openlibrary.org/search.json?"+p.toString());
 return(d.docs||[]).slice(0,10).map(b=>({id:"openlibrary:"+b.key,provider:"Open Library",title:clean(b.title,220),author:(b.author_name||[]).slice(0,3).map(x=>clean(x,100)).join(", "),year:b.first_publish_year||null,language:"",description:clean((b.subject||[]).slice(0,4).join(" · "),260),availability:"metadata",availabilityLabel:"Каталожная запись · полный текст не подтверждён",readUrl:b.key?"https://openlibrary.org"+b.key:null,downloadUrl:null,downloadFormat:null,sourceId:b.key})).filter(x=>x.title)
}
async function wikisource(q){
 const u="https://ru.wikisource.org/w/api.php?"+new URLSearchParams({action:"query",generator:"search",gsrsearch:q,gsrlimit:"8",prop:"extracts|info",exintro:"1",explaintext:"1",inprop:"url",format:"json",formatversion:"2"}).toString(),d=await json(u);
 return((d.query&&d.query.pages)||[]).map(p=>({id:"wikisource:"+p.pageid,provider:"Викитека",title:clean(p.title,220),author:"",year:null,language:"ru",description:clean(p.extract,320),availability:"read-online",availabilityLabel:"Текст на сайте (проверьте полноту)",readUrl:safeUrl(p.fullurl,["ru.wikisource.org"])?.href||"https://ru.wikisource.org/wiki/"+encodeURIComponent(p.title.replace(/ /g,"_")),downloadUrl:null,downloadFormat:null,sourceId:String(p.pageid)})).filter(x=>x.title)
}
module.exports=async function(req,res){
 if(req.method!=="POST")return send(res,405,{error:"Используйте POST."});
 let b=req.body;if(typeof b==="string"){try{b=JSON.parse(b)}catch(_){b=null}}
 if(!b||!["search","download"].includes(b.action))return send(res,400,{error:"Неизвестное действие."});
 if(b.action==="search"){
  const title=clean(b.title,180),author=clean(b.author,140);if(!title&&!author)return send(res,400,{error:"Укажите название книги или автора."});
  const q=[title,author].filter(Boolean).join(" "),jobs=[["Project Gutenberg",()=>gutenberg(q)],["Google Books",()=>google(title,author)],["Open Library",()=>openLibrary(title,author,q)],["Викитека",()=>wikisource(q)]];
  const settled=await Promise.all(jobs.map(async([name,fn])=>{try{return{name,results:await fn(),error:null}}catch(e){return{name,results:[],error:e&&e.name==="TimeoutError"?"Истекло время ожидания":e.message||"Источник временно недоступен"}}}));
  const rank={"full-download":0,"full-external":1,"read-online":2,preview:3,metadata:4},results=settled.flatMap(x=>x.results).sort((a,b)=>(rank[a.availability]??9)-(rank[b.availability]??9)).slice(0,32);
  return send(res,200,{query:q,results,sources:settled.map(x=>({name:x.name,count:x.results.length,error:x.error}))})
 }
 const url=typeof b.url==="string"?safeFile(b.url):null;if(!url)return send(res,400,{error:"Разрешены только прямые EPUB/TXT-файлы Project Gutenberg."});
 try{
  let current=url,response;
  for(let i=0;i<=3;i++){response=await fetch(current,{redirect:"manual",signal:AbortSignal.timeout(TIMEOUT),headers:{Accept:"application/epub+zip, text/plain, application/octet-stream"}});if(response.status<300||response.status>=400)break;const loc=response.headers.get("location");if(!loc)throw new Error("Источник вернул перенаправление без адреса.");const next=safeFile(new URL(loc,current).href);if(!next)throw new Error("Перенаправление за пределы Gutenberg остановлено.");current=next}
  if(!response||!response.ok)throw new Error("Project Gutenberg вернул HTTP "+(response&&response.status||"ошибка")+".");
  const reader=response.body?.getReader?.();let chunks=[],size=0;
  if(reader){while(true){const p=await reader.read();if(p.done)break;size+=p.value.byteLength;if(size>MAX_DOWNLOAD){await reader.cancel();throw new Error("Файл превышает лимит 24 МБ.")}chunks.push(p.value)}}else{const a=new Uint8Array(await response.arrayBuffer());size=a.length;if(size>MAX_DOWNLOAD)throw new Error("Файл превышает лимит 24 МБ.");chunks=[a]}
  const bytes=new Uint8Array(size);let o=0;for(const c of chunks){bytes.set(c,o);o+=c.length}
  const isEpub=/\.epub$/i.test(current.pathname);res.statusCode=200;res.setHeader("Content-Type",isEpub?"application/epub+zip":"text/plain; charset=utf-8");res.setHeader("Content-Length",String(size));res.setHeader("X-Book-Format",isEpub?"epub":"txt");res.setHeader("Cache-Control","no-store");res.end(Buffer.from(bytes))
 }catch(e){send(res,422,{error:e&&e.name==="TimeoutError"?"Загрузка не успела завершиться.":e.message||"Не удалось скачать книгу."})}
};
