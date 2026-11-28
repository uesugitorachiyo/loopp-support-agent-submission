---
policy_id: POL-MEMBERSHIP-GENERAL-001
version: 1.0.0
status: current
effective_from_local_date: 2026-11-26
clinic_id: demo_clinic_01
rules_id: dental_booking_rules_v1
rules_version: 1.0.0
audience: general
source_type: synthetic_assessment_policy
---

# General scheduling plan

This is a fictional scheduling policy for Demo Dental Clinic. It describes a demonstration benefit, not insurance coverage or a treatment recommendation.

## Booking window and eligibility

An otherwise eligible existing adult patient on the general plan may book from the next clinic-local calendar date through today's clinic-local date plus 14 calendar days, inclusive. Every appointment must also satisfy the service, opening-hour, resource and patient-availability rules. Having a date inside the window does not guarantee an available appointment.

## Membership expiry and non-enrollment

A patient who is not enrolled in a care membership uses the general plan. A membership that has genuinely expired also falls back to the general plan. Expiry alone is not a reason to refuse all booking help or require a clinical review. This fallback does not apply to a missing or contradictory contract record; an unresolved account must be reviewed by staff before booking.

## Date calculation

Use the current date in America/Los_Angeles, not the patient's device timezone. For the explicit test clock of November 30, 2026, the general window is December 1 through December 14, 2026, inclusive. This dated example applies only to that clock. Normal sessions recalculate the window from the current clinic-local date.
