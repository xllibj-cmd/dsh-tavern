// A plain-text, bounded reading surface. No Markdown/HTML execution or model calls.
function createMobileHistoryReaderComponent(React, call, StorageMigration) {
 const h = React.createElement;
 return function MobileHistoryReader(props) {
  const [open,setOpen]=React.useState(false), [page,setPage]=React.useState(null);
  const [query,setQuery]=React.useState(""), [search,setSearch]=React.useState(null);
  const [busy,setBusy]=React.useState(false), [error,setError]=React.useState("");
  const [notice,setNotice]=React.useState("");
  const epoch=React.useRef(0), viewport=React.useRef(null), saveTail=React.useRef(Promise.resolve()), lastAnchor=React.useRef("");
  React.useEffect(()=>{epoch.current++;setOpen(false);setBusy(false);setPage(null);setSearch(null);setQuery("");setError("");setNotice("");lastAnchor.current="";return()=>{epoch.current++;};},[props.sessionId]);
  async function action(work) {
   const ticket=++epoch.current;
   setBusy(true);setError("");
   try {await work(()=>ticket===epoch.current);}
   catch(err){if(ticket===epoch.current)setError(String(err.message||err));}
   finally {if(ticket===epoch.current)setBusy(false);}
  }
  function show(result) {setPage(result);lastAnchor.current="";if(viewport.current)viewport.current.scrollTop=0;}
  async function load(cursor,latest=false) {
   return action(async current=>{
    const result=await call("readMobileHistory",{sessionId:props.sessionId,...(cursor?{cursor}:{}),...(latest?{latest:true}:{})});
    if(current())show(result);
   });
  }
  async function start() {
   setOpen(true);setPage(null);setSearch(null);setNotice("");
   return action(async current=>{
    const saved=await call("getMobileReadingPosition",{sessionId:props.sessionId});
    if(!current())return;
    const position=saved.position;
    const result=await call("readMobileHistory",{sessionId:props.sessionId,...(position?.cursor?{cursor:position.cursor}:{latest:true})});
    if(current()){show(result);if(position?.status==="missing")setNotice("原阅读消息已变化，已定位到邻近位置。");}
   });
  }
  async function find(cursor) {
   const searched=query;
   return action(async current=>{
    const result=await call("searchMobileHistory",{sessionId:props.sessionId,query:searched,...(cursor?{cursor}:{})});
    if(current())setSearch({...result,query:searched});
   });
  }
  function remember(row,offset=row.offset) {
   if(!page||busy)return;
   const snapshot={sessionId:props.sessionId,index:row.index,messageId:row.messageId,offset,revision:page.revision};
   const key=JSON.stringify(snapshot);
   if(lastAnchor.current===key)return;
   lastAnchor.current=key;
   const ticket=epoch.current;
   // Serialize presentation writes so a slow old response cannot overwrite a
   // more recent position. Never enqueue story commands or model requests.
   saveTail.current=saveTail.current.catch(()=>{}).then(()=>call("saveMobileReadingPosition",snapshot)).catch(err=>{
    if(ticket===epoch.current)setError("阅读位置未保存："+String(err.message||err));
   });
  }
  function scrolled() {
   const root=viewport.current;if(!root||!page)return;
   const top=root.getBoundingClientRect().top;
   const node=Array.from(root.querySelectorAll("[data-history-row]")).find(node=>node.getBoundingClientRect().bottom>top+8);
   if(node){const row=page.rows.find(row=>String(row.index)+":"+String(row.offset)===node.dataset.historyRow);if(row){
    let offset=row.offset;
    const paragraph=node.querySelector("p"), doc=node.ownerDocument;
    if(paragraph && doc.caretRangeFromPoint){
     const box=paragraph.getBoundingClientRect(),caret=doc.caretRangeFromPoint(box.left+4,Math.max(top+8,box.top+4));
     if(caret && paragraph.contains(caret.startContainer)){
      const range=doc.createRange();range.selectNodeContents(paragraph);range.setEnd(caret.startContainer,caret.startOffset);
      let length=Math.min(row.text.length,range.toString().length);
      if(length>0 && /[\uD800-\uDBFF]/.test(row.text[length-1]))length--;
      offset+=length;
     }
    }
    remember(row,offset);
   }}
  }
  return h("section",{className:"dsh-local-section","aria-label":"历史阅读与搜索"},
   h("h3",null,"历史阅读与搜索"),
   h("p",null,"普通聊天仅显示最新40个消息节点；前文在此分页阅读，不会扩展聊天窗口。"),
   h("button",{className:"dsh-tavern-btn",disabled:busy&&!open,onClick:open?()=>{epoch.current++;setOpen(false);setBusy(false);}:start},open?"关闭历史阅读":"打开历史阅读"),
   open?h(React.Fragment,null,
    h("p",null,"纯文本分页阅读，不调用模型。搜索仅覆盖本局已保存正文。"),
    h("div",null,h("input",{"aria-label":"本局历史关键词",maxLength:100,value:query,disabled:busy,onChange:event=>{setQuery(event.target.value);setSearch(null);}}),
     h("button",{className:"dsh-tavern-btn",disabled:busy||!query.trim(),onClick:()=>find()},"搜索本局")),
    search?h("div",{"aria-label":"历史搜索结果"},search.matches.map(match=>h("button",{key:match.index,className:"dsh-tavern-btn",disabled:busy,onClick:()=>load(match.cursor)},"第"+match.turn+"轮 · "+match.text)),
     !search.matches.length?h("p",null,search.next?"本批未匹配，可继续搜索后续历史。":"未找到匹配正文。"):null,
     search.next?h("button",{className:"dsh-tavern-btn",disabled:busy,onClick:()=>find(search.next)},"继续搜索"):null):null,
    h("nav",{"aria-label":"历史翻页"},
     h("button",{className:"dsh-tavern-btn",disabled:busy||!page?.previous,onClick:()=>load(page.previous)},"较早内容"),
     h("button",{className:"dsh-tavern-btn",disabled:busy||!page?.next,onClick:()=>load(page.next)},"后续内容"),
     h("button",{className:"dsh-tavern-btn",disabled:busy,onClick:()=>load(null,true)},"返回最新")),
    h("div",{ref:viewport,"aria-label":"历史正文",tabIndex:0,onScroll:scrolled,style:{maxHeight:"55vh",overflowY:"auto",overflowWrap:"anywhere"}},
     (page?.rows||[]).map(row=>h("article",{key:row.index+":"+row.offset,"data-history-row":row.index+":"+row.offset,onClick:()=>remember(row)},
      h("strong",null,"第"+row.turn+"轮 · "+(row.role==="user"?"玩家":"回复")+(row.offset?"（续）":"")),
      h("p",{style:{whiteSpace:"pre-wrap"}},row.text),
      !row.complete?h("small",null,"本条尚有后续正文，请点后续内容。"):null))),
    page&&!page.rows.length?h("p",null,page.next?"本批无可见正文，请继续翻页。":page.previous?"本窗口无可见正文，请加载较早内容。":"暂无已保存正文。"):null,
    notice?h("p",{role:"status"},notice):null,
    busy?h("p",{role:"status"},"读取中…"):null,
    error?h("div",{role:"alert"},error.includes("MIGRATION_REQUIRED")?"此旧局需要先完成存储迁移；旧数据未修改。":error,
     error.includes("MIGRATION_REQUIRED") && StorageMigration ? h(StorageMigration,{key:props.sessionId,sessionId:props.sessionId,busy:props.busy}) : null,
     h("button",{className:"dsh-tavern-btn",disabled:busy,onClick:start},"刷新阅读窗口")):null
   ):null);
 };
}
