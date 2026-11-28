import { useEffect, useRef, useState } from "react";
import { AppointmentCalendar } from "./AppointmentCalendar.tsx";

export function AssessmentHost({calendar=false}:{calendar?:boolean}) {
  const requestedCalendar=()=>location.hash==="#availability" || new URLSearchParams(location.search).has("operator");
  const [visible,setVisible]=useState(()=>calendar&&requestedCalendar());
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
    navigate();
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
      {calendar&&<>
        <div className="booking-actions">
          <button type="button" onClick={()=>window.dispatchEvent(new Event("loopp:start-booking"))}>Book a cleaning</button>
          <button type="button" onClick={showCalendar} aria-expanded={visible} aria-controls="booking-calendar">Check availability</button>
        </div>
        <div id="booking-calendar" ref={region} tabIndex={-1} hidden={!visible}>{visible&&<AppointmentCalendar/>}</div>
      </>}
      <section id="appointments"><h2>About your appointment</h2><div className="assessment-topics">
        <article><h3>Who can book</h3><p>Existing adult patients with routine-cleaning eligibility on their clinic record.</p></article>
        <article><h3>Choosing a time</h3><p>The assistant checks your plan and the clinic schedule. All times are shown in Pacific time.</p></article>
        <article><h3>Confirming your visit</h3><p>Review the date, time and hygienist before confirming. You can change your preference while choosing.</p></article>
        <article><h3>What reception handles</h3><p>Contact reception for treatment, insurance, payments, another patient's care, or changing or cancelling a saved appointment.</p></article>
      </div></section>
    </main>
  </div>;
}
