import { clinicZone } from "../timezone.ts";
import { useEffect, useState } from "react";
import type { CalendarSeat, CalendarSnapshot } from "./calendar-types.ts";

type View = "Week" | "Month" | "Day";
const weekday = dateLabel({weekday:"short"});
const dayLabel = dateLabel({weekday:"long",month:"short",day:"numeric"});
const monthLabel = dateLabel({month:"long",year:"numeric"});
const shortDate = dateLabel({month:"short",day:"numeric"});
const keys = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
const seatLabels: Record<CalendarSeat,string> = {available:"Open",booked:"Booked",blocked:"Staff unavailable",yours:"Your booking"};

function dateLabel(options: Intl.DateTimeFormatOptions) {
    const formatter = new Intl.DateTimeFormat("en-US",{...options,timeZone:"UTC"});
    return (date:string)=>formatter.format(new Date(date+"T12:00:00Z"));
}
function add(date:string,days:number) {
    return new Date(Date.parse(date+"T00:00:00Z")+days*86_400_000).toISOString().slice(0,10);
}
function weekOf(date:string) {
    return add(date,-new Date(date+"T12:00:00Z").getUTCDay());
}
function monthShift(date:string, offset:number) {
    const value=new Date(date.slice(0,7)+"-01T12:00:00Z");
    value.setUTCMonth(value.getUTCMonth()+offset);
    return value.toISOString().slice(0,10);
}
function mins(time:string) { return Number(time.slice(0,2))*60+Number(time.slice(3,5)); }
function clock(minutes:number) {
    const hour=Math.floor(minutes/60);
    return (hour%12||12)+":"+String(minutes%60).padStart(2,"0")+(hour<12?" AM":" PM");
}
const byDay=(first:string,length:number)=>Array.from({length},(_,i)=>add(first,i));
const countOpen=(seats:Record<string,CalendarSeat>)=>Object.values(seats).filter(state=>state==="available").length;
const startsOpen=(snapshot:CalendarSnapshot,date:string)=>Object.values(snapshot.days[date]??{}).filter(seats=>countOpen(seats)>0).length;
const inRange=(data:CalendarSnapshot,day:string)=>day>=data.today&&day<=data.last;
function viewerRange(start:string,end:string,zone:string) {
    const formatter=new Intl.DateTimeFormat("en-US",{timeZone:zone,weekday:"short",month:"short",day:"numeric",hour:"numeric",minute:"2-digit",timeZoneName:"short"});
    return formatter.formatRange(new Date(start),new Date(end));
}
const bookingTime=(stamp:string)=>clock(mins(stamp.slice(11,16)));

export function AppointmentCalendar({zone=clinicZone}:{zone?:string}={}) {
    const [snapshot,setSnapshot]=useState<CalendarSnapshot>();
    const [view,setView]=useState<View>("Week");
    const [selected,setSelected]=useState("");
    const [error,setError]=useState("");
    const [resetting,setResetting]=useState(false);
    const [confirmReset,setConfirmReset]=useState(false);
    const [operatorCode,setOperatorCode]=useState("");

    useEffect(()=>{
        let controller: AbortController|undefined;
        const refresh=async()=>{
            controller?.abort();
            const active=controller=new AbortController();
            try {
                const result=await fetch("/api/calendar-preview?zone="+encodeURIComponent(zone),{signal:active.signal,cache:"no-store"});
                if(!result.ok)throw Error("Calendar preview could not be loaded.");
                const data: CalendarSnapshot=await result.json();
                if(active.signal.aborted)return;
                setSnapshot(data);
                setSelected(previous=>previous || Object.keys(data.days).sort()[0] || data.first);
                setError("");
            } catch {
                if(!active.signal.aborted)setError("Availability could not be refreshed. Try again.");
            }
        };
        void refresh();
        window.addEventListener("loopp:calendar-change",refresh);
        window.addEventListener("focus",refresh);
        const interval=setInterval(refresh,20_000);
        return ()=>{
            controller?.abort();
            clearInterval(interval);
            window.removeEventListener("loopp:calendar-change",refresh);
            window.removeEventListener("focus",refresh);
        };
    },[zone]);

    const reset=async()=>{
        setResetting(true);
        setError("");
        try {
            const result=await fetch("/api/calendar-preview/reset",{method:"POST",body:snapshot?.resetRequiresCode?operatorCode:undefined});
            if(result.status===403 && snapshot?.resetRequiresCode) {
                setError("The operator code was not accepted.");
                setResetting(false);
                return;
            }
            if(!result.ok)throw Error("Reset failed.");
            if(snapshot?.resetRequiresCode) {
                const next=new URL(window.location.href);
                next.searchParams.delete("operator");
                next.searchParams.delete("support");
                next.hash="availability";
                if(next.search===window.location.search) window.location.reload();
                else window.location.replace(next.toString());
            } else window.location.reload();
        } catch {
            setError("The demo could not be reset. Refresh before trying again.");
            setResetting(false);
        }
    };
    if(!snapshot || !selected)return <section className="availability" id="availability" aria-busy={!error}>
        <h2>Appointment availability</h2>
        <p role="status">{error||"Loading the demo schedule…"}</p>
        {error&&<button onClick={()=>window.dispatchEvent(new Event("loopp:calendar-change"))}>Retry</button>}
    </section>;

    const chooseDay=(day:string)=>{setSelected(day);setView("Day");};
    const weekStart=weekOf(selected), weekEnd=add(weekStart,6);
    const visibleWeek=byDay(weekStart,7);
    const monthFirst=monthShift(selected,0), monthLast=add(monthShift(selected,1),-1);
    const gridStart=weekOf(monthFirst);
    const monthCells=byDay(gridStart,7*(Math.floor((Date.parse(monthLast)-Date.parse(gridStart))/604_800_000)+1));
    const displayedDays=view==="Day" ? [selected] : visibleWeek;
    const times=displayedDays.flatMap(day=>Object.keys(snapshot.dailySeats[day]??{}));
    const rowTimes=[...new Set(times.map(mins))].sort((a,b)=>a-b);
    const header=view==="Week" ? shortDate(weekStart)+" – "+shortDate(weekEnd)+", "+weekEnd.slice(0,4)
        : view==="Month" ? monthLabel(selected) : dayLabel(selected)+", "+selected.slice(0,4);
    const prevEnabled=view==="Week" ? weekStart>weekOf(snapshot.today) : view==="Month" ? monthFirst>snapshot.today.slice(0,7)+"-01" : selected>snapshot.today;
    const nextEnabled=view==="Week" ? weekEnd<snapshot.last : view==="Month" ? monthLast<snapshot.last : selected<snapshot.last;
    const shift=(direction:number)=>{
        const target=view==="Month" ? monthShift(selected,direction) : add(selected,direction*(view==="Week"?7:1));
        setSelected(target<snapshot.today?snapshot.today:target>snapshot.last?snapshot.last:target);
    };
    const hourKey=(minute:number)=>String(Math.floor(minute/60)).padStart(2,"0")+":"+String(minute%60).padStart(2,"0");
    const matchingBooking=(date:string,time:string)=>snapshot.bookings.some(booking=>booking.start.slice(0,16)===date+"T"+time);
    const availabilityStatus=(date:string)=>date>snapshot.last||date<snapshot.first?"Unavailable":
        snapshot.days[date] ? startsOpen(snapshot,date)+" open starts" : "Clinic closed";

    return <section id="availability" className="availability" aria-labelledby="availability-heading">
        <div className="availability-heading">
            <div><h2 id="availability-heading">Appointment availability</h2>
                <p>{view==="Day" ? snapshot.step+"-minute blocks" : snapshot.duration+"-minute cleanings"} · Shown in {zone.replaceAll("_"," ")} · New York clinic</p></div>
        </div>
        <div className="upcoming-days" aria-label="Next seven bookable dates">
            {byDay(snapshot.first,7).map(date=>{
                const open=startsOpen(snapshot,date);
                return <button key={date} className={open?"has-availability":""} aria-label={dayLabel(date)+", "+availabilityStatus(date)} onClick={()=>chooseDay(date)}>
                    <span>{weekday(date)}</span><b>{Number(date.slice(8))}</b><small>{snapshot.days[date]?open+" times":"Closed"}</small>
                </button>;
            })}
        </div>
        {error&&<p className="availability-error" role="alert">{error}</p>}
        {snapshot.isolatedDemo&&<p className="calendar-note">This browser has its own demo patient. One upcoming cleaning per patient.</p>}
        {snapshot.bookings.length>0&&<div className="calendar-bookings">
            <h3>Your bookings</h3>
            {snapshot.bookings.map(booking=><button key={booking.id} onClick={()=>chooseDay(booking.start.slice(0,10))}>
                <strong>{dayLabel(booking.start.slice(0,10))} · {bookingTime(booking.start)} – {bookingTime(booking.end)} · {zone.replaceAll("_"," ")}</strong>
                {zone!==clinicZone&&<span>At the clinic · {viewerRange(booking.start,booking.end,clinicZone)}</span>}<small>{booking.id}</small>
            </button>)}
            {(!snapshot.canReset||snapshot.resetRequiresCode)&&<p className="calendar-note">Contact reception to change or cancel a saved appointment.</p>}
        </div>}
        {snapshot.canReset&&<div>
            <button className="calendar-reset" disabled={resetting} onClick={()=>{setConfirmReset(!confirmReset);setOperatorCode("");}} aria-expanded={confirmReset} aria-controls="calendar-reset-prompt">
                {snapshot.bookings.length?"Remove demo bookings":"Reset demo conversation"}{snapshot.resetRequiresCode&&" (operator only)"}…</button>
            {confirmReset&&<div id="calendar-reset-prompt" className="reset-prompt"><p>Remove all bookings created for this demo patient and start a fresh conversation? The original clinic schedule is preserved.</p>
                {snapshot.resetRequiresCode&&<label>Operator code <input type="password" autoComplete="off" value={operatorCode} onChange={event=>setOperatorCode(event.target.value)} disabled={resetting}/></label>}
                <button onClick={()=>{setConfirmReset(false);setOperatorCode("");}} disabled={resetting}>Keep bookings</button>
                <button className="reset-confirm" onClick={()=>void reset()} disabled={resetting||!!snapshot.resetRequiresCode&&!operatorCode}>{resetting?"Resetting…":"Confirm demo reset"}</button>
            </div>}
        </div>}
        <div className="calendar-toolbar">
            <div className="segmented" role="group" aria-label="Calendar view">
                {(["Month","Week","Day"] as const).map(option=><button key={option} aria-pressed={view===option} onClick={()=>setView(option)}>{option}</button>)}
            </div>
            <div className="calendar-navigation">
                <button aria-label={"Previous "+view.toLowerCase()} disabled={!prevEnabled} onClick={()=>shift(-1)}>‹</button>
                <strong aria-live="polite">{header}</strong>
                <button aria-label={"Next "+view.toLowerCase()} disabled={!nextEnabled} onClick={()=>shift(1)}>›</button>
            </div>
        </div>
        {view==="Month" ? <div className="month-grid" aria-label={header}>
            {keys.map(key=><span key={key} className="calendar-weekday">{key}</span>)}
            {monthCells.map(date=>{
                const active=date.slice(0,7)===monthFirst.slice(0,7) && inRange(snapshot,date);
                const booked=snapshot.bookings.some(booking=>booking.start.startsWith(date));
                return <button key={date} disabled={!active} className={active&&startsOpen(snapshot,date)?"has-availability":""} onClick={()=>chooseDay(date)}
                    aria-label={dayLabel(date)+", "+availabilityStatus(date)+(booked?", your booking":"")}>
                    <b>{Number(date.slice(8))}</b><small>{active?(booked?"Your booking":snapshot.days[date]?startsOpen(snapshot,date)+" open":"—"):""}</small>
                </button>;
            })}
        </div> : <div className="calendar-scroll">
            <table className={"slot-table "+(view==="Day"?"daily-table":"weekly-table")} aria-label={header}>
                <thead><tr><th scope="col">{view==="Day" ? "Time" : "Start"}</th>
                    {view==="Week" ? visibleWeek.map(date=><th scope="col" key={date}>
                        <button onClick={()=>chooseDay(date)} disabled={!inRange(snapshot,date)}><span>{weekday(date)}</span><strong>{shortDate(date)}</strong></button>
                    </th>) : snapshot.seats.map((pair,index)=><th scope="col" key={pair}>Seat {index+1}</th>)}
                </tr></thead>
                <tbody>{rowTimes.map((minute,index)=>{
                    const time=hourKey(minute);
                    const lunch=index>0&&rowTimes[index-1]+snapshot.step<minute;
                    return <CalendarRow key={time} lunch={lunch} columns={view==="Week"?visibleWeek.length:snapshot.seats.length} label={clock(minute)}>
                        {view==="Week" ? visibleWeek.map(date=>{
                            const seats=snapshot.days[date]?.[time];
                            const count=seats?countOpen(seats):null;
                            const own=matchingBooking(date,time);
                            return <td key={date}><span className={"slot-count "+(count===null?"unavailable":"count-"+count)+(own?" your-start":"")}
                                aria-label={count===null?"Unavailable":count+" available"+(own?", your booking":"")}>{count??"–"}{own&&<i aria-hidden="true"/>}</span></td>;
                        }) : snapshot.seats.map(pair=>{
                            const block=snapshot.dailySeats?.[selected]?.[time]?.[pair];
                            const start=snapshot.days[selected]?.[time]?.[pair];
                            const cannotStart=block==="available"&&start!=="available";
                            const status=cannotStart?"unavailable":block??"unavailable";
                            return <td key={pair}><span className={"seat-status "+status}
                                aria-label={cannotStart?`Unavailable for a ${snapshot.duration}-minute appointment`:undefined}>
                                {cannotStart?"Unavailable":block?seatLabels[block]:"–"}</span></td>;
                        })}
                    </CalendarRow>;
                })}</tbody>
            </table>
        </div>}
        <div className="calendar-legend" aria-label="Availability legend">
            {view==="Week"&&[3,2,1,0].map(count=><span key={count}><b className={"slot-count count-"+count}>{count}</b>{count===0?"Full":count+" available"}</span>)}
            {view!=="Month"&&<span><b className="slot-count unavailable">–</b>Unavailable</span>}
            <span><i/>Your booking</span>
        </div>
        <p className="calendar-note">Today: {shortDate(snapshot.today)} · Book up to {snapshot.horizon} days ahead, through {shortDate(snapshot.last)} · Confirm in the assistant.</p>
    </section>;
}

function CalendarRow({lunch,columns,label,children}:{lunch:boolean;columns:number;label:string;children:React.ReactNode}) {
    return <>{lunch&&<tr className="lunch-row"><th scope="row">Break</th><td colSpan={columns}>Clinic closed</td></tr>}
        <tr><th scope="row">{label}</th>{children}</tr></>;
}
