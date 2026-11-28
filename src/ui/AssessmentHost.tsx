import {browserZone,clinicZone} from "../timezone.ts";
import { useEffect, useRef, useState } from "react";
import { AppointmentCalendar } from "./AppointmentCalendar.tsx";

export function AssessmentHost({calendar=false}:{calendar?:boolean}) {
  const [zone,setZone]=useState(browserZone);
  const zones=Array.from(new Set([zone,clinicZone,"UTC",...(Intl as typeof Intl & {supportedValuesOf?:(key:string)=>string[]}).supportedValuesOf?.("timeZone") ?? []])).sort();
  const [visible,setVisible]=useState(()=>{
    const navigation=performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming|undefined;
    return calendar && navigation?.type!=="reload" &&
      (location.hash==="#availability" || new URLSearchParams(location.search).has("operator"));
  });
  const region=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if(!calendar)return;
    function reveal(){setVisible(true);}
    function visit(){
      reveal();
      requestAnimationFrame(()=>{region.current?.focus({preventScroll:true});region.current?.scrollIntoView({block:"start"});});
    }
    function navigate(){if(location.hash==="#availability")visit();}
    window.addEventListener("loopp:booking-start",reveal);
    window.addEventListener("loopp:show-calendar",visit);
    window.addEventListener("hashchange",navigate);
    return ()=>{
      window.removeEventListener("loopp:booking-start",reveal);
      window.removeEventListener("loopp:show-calendar",visit);
      window.removeEventListener("hashchange",navigate);
    };
  },[calendar]);
  const showCalendar=()=>window.dispatchEvent(new Event("loopp:show-calendar"));
  return <div className={"assessment-host"+(calendar?" calendar-host":"")}>
    <header><a className="assessment-name" href="#overview">Demo Dental Clinic</a><nav aria-label="Clinic navigation"><a onClick={calendar?showCalendar:undefined} href={calendar?"#availability":"#appointments"}>{calendar?"Availability":"Appointments"}</a></nav></header>
    <main id="overview">
      <h1>{calendar?"Book your next routine cleaning.":<>Book your next<br/>routine cleaning.</>}</h1>
      <p className="assessment-intro">Open the assistant to check available times, ask about your scheduling plan, or book a cleaning by chat or voice.</p>
      <p className="assessment-disclosure">Fictional clinic and patient records. This demo creates simulated appointments.</p>
      <label className="booking-timezone">Your time zone <select aria-label="Your time zone" value={zone} onChange={event=>{
        const next=event.target.value;
        localStorage.setItem("loopp-timezone",next);
        setZone(next);
        window.dispatchEvent(new Event("loopp:timezone"));
      }}>{zones.map(value=><option key={value} value={value}>{value.replaceAll("_"," ")}</option>)}</select></label>
      {calendar&&<>
        <div className="booking-actions">
          <button type="button" onClick={()=>window.dispatchEvent(new Event("loopp:start-booking"))}>Book a cleaning</button>
          <button type="button" onClick={showCalendar} aria-expanded={visible} aria-controls="booking-calendar">Check availability</button>
        </div>
        <div id="booking-calendar" ref={region} tabIndex={-1} hidden={!visible}>{visible&&<AppointmentCalendar key={zone} zone={zone}/>}</div>
      </>}
      <section id="appointments"><h2>About your appointment</h2><div className="assessment-topics">
        <article><h3>Who can book</h3><p>Existing adult patients with routine-cleaning eligibility on their clinic record.</p></article>
        <article><h3>Choosing a time</h3><p>The assistant checks your plan and the clinic schedule. Ask for a time in your selected time zone. The New York clinic is open 9 AM–noon and 1–5 PM Eastern on clinic days. The calendar shows those openings in your selected time zone.</p></article>
        <article><h3>Confirming your visit</h3><p>Review the date, time and hygienist before confirming. You can change your preference while choosing.</p></article>
        <article><h3>What reception handles</h3><p>Contact reception for treatment, insurance, payments, another patient's care, or changing or cancelling a saved appointment.</p></article>
      </div></section>
    </main>
  </div>;
}
