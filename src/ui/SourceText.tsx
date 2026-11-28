import { createContext, Fragment, useContext } from "react";
import {responseBlocks,markdownInline} from "./markdown.ts";
import { dentalBookingAction, formatDentalReply } from "./dental-reply.ts";
export const SupportSourceOrigin = createContext("");
// React escapes every text node. No HTML injection/parser, remote links or
// guessed citations; only the existing allowlisted local source format links.
export function SourceText({text,compact=false,dentalReply=false,onCitation,booking}:{text:string;compact?:boolean;dentalReply?:boolean;onCitation?:(href:string)=>void;booking?:{disabled:boolean;submit:(text:string)=>void}}){
 const sourceOrigin=useContext(SupportSourceOrigin);
 const inline=(value:string)=>markdownInline(value).map((part,index)=>part.kind==="source"?<a key={index} className="source-link" href={sourceOrigin+part.href} target="_blank" rel="noopener" onClick={onCitation?event=>{event.preventDefault();onCitation(part.href);}:undefined}>{part.text}</a>:part.kind==="strong"?<strong key={index}>{part.text}</strong>:part.kind==="code"?<code key={index}>{part.text}</code>:<Fragment key={index}>{part.text}</Fragment>);
 const formatted = dentalReply ? formatDentalReply(text) : undefined;
 const action = booking && formatted ? dentalBookingAction(text) : undefined;
 const blocks = responseBlocks(formatted ?? text,compact).map((block,index)=>{
   if (block.kind === "heading") return <strong className={"source-heading"+(compact?" compact-context":"")} key={index}>{inline(block.text)}</strong>;
   if (block.kind === "code") return <pre className="source-code" key={index}><code>{block.text}</code></pre>;
   if (block.kind !== "list") return <div className="source-block" key={index}>{inline(block.text)}</div>;
   if (!block.ordered) return <ul key={index}>{block.items.map((item,i)=><li key={i}>{inline(item)}</li>)}</ul>;
   return <ol key={index}>{block.items.map((item,i)=><li key={i}>{inline(item)}
     {booking && action === "select" && <button type="button" className="secondary booking-option"
       disabled={booking.disabled} aria-label={"Select " + item.replaceAll("**", "")}
       onClick={()=>booking.submit("Option " + (i + 1))}>Select</button>}
   </li>)}</ol>;
 });
 return formatted ? <div className="dental-reply">{blocks}
   {booking && action === "confirm" && <button type="button" className="booking-confirm"
     disabled={booking.disabled} onClick={()=>booking.submit("Yes, please book it.")}>Confirm booking</button>}
 </div> : <>{blocks}</>;
}
