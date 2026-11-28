import { useRef, useState, type CSSProperties, type PointerEvent, type MouseEvent } from "react";

type Kind = "launcher" | "panel";
type Point = {x:number;y:number};
const fraction=(value:number,range:number)=>Math.min(1,Math.max(0,value/Math.max(1,range)));
const margin=8;

export function useFloatingPosition(enabled:boolean,width:number,height:number) {
    const [position,setPosition]=useState<Point|null>(null);
    const gesture=useRef<{id:number;start:Point;left:number;top:number;width:number;height:number;moved:boolean}|null>(null);
    const suppressClick=useRef(false);
    function handle(kind:Kind) {
        if (!enabled) return {};
        return {
            onPointerDown(event:PointerEvent<HTMLElement>) {
                if (!event.isPrimary || event.button!==0 || (kind==="panel" && (event.target as Element).closest("button"))) return;
                const target=kind==="panel"?event.currentTarget.closest("dialog"):event.currentTarget;
                if (!target) return;
                const rect=target.getBoundingClientRect();
                gesture.current={id:event.pointerId,start:{x:event.clientX,y:event.clientY},left:rect.left,top:rect.top,width:rect.width,height:rect.height,moved:false};
                suppressClick.current=false;
                event.currentTarget.setPointerCapture(event.pointerId);
            },
            onPointerMove(event:PointerEvent<HTMLElement>) {
                const g=gesture.current;
                if (!g || g.id!==event.pointerId) return;
                const dx=event.clientX-g.start.x,dy=event.clientY-g.start.y;
                if (!g.moved && Math.hypot(dx,dy)<5) return;
                g.moved=true;
                const viewport=window.visualViewport;
                setPosition({x:fraction(g.left+dx-margin-(viewport?.offsetLeft??0),width-g.width-2*margin),
                    y:fraction(g.top+dy-margin-(viewport?.offsetTop??0),height-g.height-2*margin)});
            },
            onLostPointerCapture() {
                suppressClick.current=!!gesture.current?.moved;
                gesture.current=null;
            },
            onClickCapture(event:MouseEvent<HTMLElement>) {
                if (suppressClick.current && event.detail) {event.preventDefault();event.stopPropagation();}
                suppressClick.current=false;
            }
        };
    }
    function style(kind:Kind):CSSProperties|undefined {
        if (!enabled || !position) return;
        const {x,y}=position;
        return {position:"fixed",inset:"auto",
            left:"calc(var(--ls-left) + "+(margin*(1-2*x))+"px + var(--ls-vw) * "+x+")",
            top:"calc(var(--ls-top) + "+(margin*(1-2*y))+"px + var(--ls-vh) * "+y+")",
            translate:(-100*x)+"% "+(-100*y)+"%",
            ...(kind==="panel"?{maxWidth:"calc(var(--ls-vw) - 16px)",maxHeight:"calc(var(--ls-vh) - 16px)"}:{})};
    }
    return {handle,style};
}
