import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { Viewport } from "./presentation.ts";
let modalLocks=0,previousOverflow="",previousPriority="";
function acquireModalScroll(){const style=document.documentElement.style;if(modalLocks++===0){previousOverflow=style.getPropertyValue("overflow");previousPriority=style.getPropertyPriority("overflow");style.setProperty("overflow","hidden",previousPriority);}return()=>{if(--modalLocks===0&&style.getPropertyValue("overflow")==="hidden"&&style.getPropertyPriority("overflow")===previousPriority){if(previousOverflow)style.setProperty("overflow",previousOverflow,previousPriority);else style.removeProperty("overflow");}};}
export function useViewport(): Viewport {
  // Match CSS media-query width. clientWidth excludes a host scrollbar and can
  // otherwise oscillate at the breakpoint when a mobile modal locks scrolling.
  const read=()=>{
    const visible=window.visualViewport;
    return {width:window.innerWidth, visibleWidth:visible?.width??document.documentElement.clientWidth,
      height:visible?.height??window.innerHeight, left:visible?.offsetLeft??0, top:visible?.offsetTop??0};
  };
  const [value,set]=useState(read);
  useEffect(()=>{let frame=0;const resize=()=>{cancelAnimationFrame(frame);frame=requestAnimationFrame(()=>set(old=>{const v=read();return old.width===v.width&&old.height===v.height&&old.top===v.top&&old.left===v.left&&old.visibleWidth===v.visibleWidth?old:v;}));};
    window.addEventListener("resize",resize);window.visualViewport?.addEventListener("resize",resize);window.visualViewport?.addEventListener("scroll",resize);
    return()=>{cancelAnimationFrame(frame);window.removeEventListener("resize",resize);window.visualViewport?.removeEventListener("resize",resize);window.visualViewport?.removeEventListener("scroll",resize);};},[]);
  return value;
}
// Native dialogs provide modal focus containment/inert semantics. Desktop
// support and desktop detail panels use show(), so the host remains usable.
function dialogRoot(dialog: HTMLDialogElement) {
  return dialog.getRootNode() as Document | ShadowRoot;
}

export function useManagedDialog(ref:RefObject<HTMLDialogElement|null>,open:boolean,modal:boolean,onOpen?:()=>void,onClose?:()=>void) {
  const previous=useRef<Element|null>(null), wasOpen=useRef(false), lastModal=useRef(modal);
  useLayoutEffect(()=>{const d=ref.current;if(!d)return;
    if(open){
      if(!wasOpen.current)previous.current=dialogRoot(d).activeElement??d.ownerDocument.activeElement;
      if(d.open&&lastModal.current!==modal)d.close();
      if(!d.open){if(modal)d.showModal();else d.show();if(!wasOpen.current)onOpen?.();}
    }else if(d.open){
      d.close();
      if(previous.current instanceof HTMLElement&&previous.current.isConnected)previous.current.focus();
      onClose?.();
    }
    wasOpen.current=open;lastModal.current=modal;
  },[ref,open,modal,onOpen,onClose]);
  useEffect(()=>open&&modal?acquireModalScroll():undefined,[open,modal]);
  useEffect(()=>{
    const d=ref.current;if(!d||!open||!modal)return;
    // Embedded browsers can move native-dialog tab traversal into browser chrome.
    // Wrap only the top modal; desktop nonmodal panels retain host navigation.
    const keydown=(event:KeyboardEvent)=>{
      const root=dialogRoot(d);
      if(event.key!=="Tab"||[...root.querySelectorAll("dialog:modal")].at(-1)!==d)return;
      const items=[...d.querySelectorAll<HTMLElement>('button:not(:disabled),a[href],input:not(:disabled),textarea:not(:disabled),select:not(:disabled),details>summary:first-of-type,[tabindex]:not([tabindex="-1"])')].filter(x=>x.getClientRects().length>0&&x.closest("dialog")===d&&!x.hidden&&(x.tabIndex>=0||x.tagName==="SUMMARY"&&!x.hasAttribute("tabindex")));
      const first=items[0],last=items.at(-1),current=root.activeElement;
      if(!first){event.preventDefault();d.focus();return;}
      if(event.shiftKey&&(current===first||!d.contains(current))){event.preventDefault();event.stopPropagation();last!.focus();}
      else if(!event.shiftKey&&(current===last||!d.contains(current))){event.preventDefault();event.stopPropagation();first.focus();}
    };
    d.addEventListener("keydown",keydown);return()=>d.removeEventListener("keydown",keydown);
  },[ref,open,modal]);
}
