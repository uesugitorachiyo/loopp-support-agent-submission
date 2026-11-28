---
policy_id: POL-BOOKING-001
version: 1.0.0
status: current
effective_from_local_date: 2026-11-26
clinic_id: demo_clinic_01
rules_id: dental_booking_rules_v1
rules_version: 1.0.0
audience: all_eligible_patients
source_type: synthetic_assessment_policy
---

# Booking rules

This is a fictional policy for Demo Dental Clinic. It is not a policy of Loopp or an actual dental practice.

## Eligible service

The assistant can arrange one routine adult cleaning for an existing registered adult patient whose clinic record already contains the required service eligibility. It cannot determine clinical suitability from symptoms or membership. One request creates at most one appointment. The assistant can also read the authenticated patient's own appointments.

## Duration, calendar and resources

The appointment occupies 60 minutes, including preparation and turnover in this demonstration. Appointments begin on the hour or half-hour. Clinic time is America/Los_Angeles. Normal opening intervals are Monday through Friday, 09:00–12:00 and 13:00–17:00. Only explicitly configured closures apply to the fictional calendar.

The entire appointment must fit inside one open interval. A start at 11:30 crosses the lunch closure and is unavailable. A start at 16:30 extends after closing and is unavailable. An appointment ending at a time does not overlap another starting at that exact time.

The clinic has three fixed hygienist–chair pairs. An appointment requires an available hygienist, their paired chair and the patient's own time. Staff absence, a blocked chair or an overlapping appointment can reduce capacity below three. The current schedule, rather than this policy document, determines actual availability.

## Booking dates and applicable plan

The earliest permissible booking date is the next clinic-local calendar date, subject to opening hours and availability. Same-day booking is outside this demonstration. The latest permissible date is calculated from today's clinic-local date using the patient's effective plan: 14 calendar days for the general plan and 30 calendar days for an active care member. The final date is included. These are calendar-date rules, not a fixed number of UTC hours.

An expired membership uses the general plan; it does not itself make the patient clinically ineligible. Missing or contradictory contract information requires staff review before a personalized booking can proceed. The applicable plan and its current supporting policy must be checked again at booking time. Membership is a scheduling benefit in this demonstration, not insurance.

## Published rules and agreement compatibility

The fictional membership agreement follows the clinic's current published scheduling rules when the clinic has explicitly declared them compatible with that accepted agreement. The recorded agreement version remains part of the account history. A newly published rule is not automatically compatible merely because its version number looks similar. An unresolved or incompatible change requires staff review before booking.

## Availability, proposals and confirmation

Available choices and prepared proposals are snapshots. They do not hold a slot. Before booking, the assistant presents a concrete patient, service, local date/time/timezone and assigned hygienist and requests confirmation. A correction changes the proposal and requires a new confirmation. An interim voice transcript is not confirmation.

The system checks the current account, policy, confirmation and schedule again when committing. Only a persisted appointment with an appointment reference is a successful booking. If another booking takes the resource, the assistant offers fresh alternatives. If the result is uncertain because a response was lost, the assistant checks the original operation before attempting another booking.

## Changes after booking

The assistant supports corrections before confirmation. Cancellation or rescheduling after a booking is confirmed requires staff assistance in this version. Interrupting speech does not cancel a saved appointment.
