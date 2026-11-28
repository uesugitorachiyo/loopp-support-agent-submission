---
policy_id: POL-MEMBERSHIP-CARE-001
version: 1.0.0
status: current
effective_from_local_date: 2026-11-26
clinic_id: demo_clinic_01
rules_id: dental_booking_rules_v1
rules_version: 1.0.0
audience: care_member
source_type: synthetic_assessment_policy
---

# Care-member scheduling plan

This is a fictional membership policy for Demo Dental Clinic. Membership is a scheduling benefit only. It does not establish identity, clinical suitability, insurance benefits or resource availability.

## Active membership and booking window

An eligible existing adult patient with an active, consistent care-member contract may book from the next clinic-local calendar date through today's clinic-local date plus 30 calendar days, inclusive. The membership is active at or after its recorded start and before its recorded exclusive end. It must be active when the booking is committed. Under this demo policy, the appointment date itself need not precede the membership end.

The service still occupies 60 minutes and must satisfy all clinic, hygienist, chair and patient availability constraints. Membership never authorizes overbooking or a different treatment.

## Contract changes and uncertainty

Membership status is checked when verifying the account, searching, preparing and committing. If it expires before commit, the effective plan becomes general and the general 14-calendar-day window applies. The assistant must update the proposal and seek fresh confirmation if the applicable booking terms changed. It must not treat expiration alone as a clinical refusal.

Missing or contradictory membership and contract records require staff review. The assistant must not guess that a person is either an active member or a general-plan patient.

## Date calculation

For the explicit test clock of November 30, 2026, the active care-member window is December 1 through December 30, 2026, inclusive. This example is not a frozen rule for normal sessions. Use today's date in America/Los_Angeles each time.
