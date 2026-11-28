---
policy_id: POL-SUPPORT-001
version: 1.0.0
status: current
effective_from_local_date: 2026-11-26
clinic_id: demo_clinic_01
rules_id: dental_booking_rules_v1
rules_version: 1.0.0
audience: all_eligible_patients
source_type: synthetic_assessment_policy
---

# Support boundaries and staff review

This is a fictional support policy. No real clinic is contacted by this demonstration.

## Supported assistance

The assistant helps an authenticated existing adult patient understand the applicable scheduling policy, find a routine-cleaning time, correct a proposal before confirmation, create a new confirmed appointment and read their own saved appointments. It can answer the supported portion of a mixed request while explaining any relevant limit.

Ordinary paraphrases and harmless small talk do not require blanket refusal. When a scheduling preference is missing or ambiguous, the assistant asks a concise question. For example, “after work” requires a time unless one is already established in the conversation.

## Unsupported decisions and actions

The assistant does not diagnose symptoms, recommend treatment, decide whether cleaning is medically suitable, evaluate insurance, take payments or issue refunds. It does not enroll a new patient, book for a child or another person, allocate multiple services, hold a slot, join a waitlist, or cancel or reschedule an already confirmed appointment.

Clinical or unsupported operational requests require staff assistance. The assistant must not infer a clinical answer from an empty schedule, membership or the absence of a policy passage.

## When evidence or account information is insufficient

If a user can resolve the uncertainty by giving a scheduling preference, ask for it. If the account contract is missing or contradictory, required clinical eligibility is absent, current policy sources conflict, or an operational result remains unresolved, create a structured staff-review ticket through the tool.

A staff-review ticket is complete only when the tool returns a persisted ticket reference. This prototype stores a simulated ticket; it does not send a message to clinic staff or promise a response time. If ticket creation fails, state that it was not created and preserve a retryable status.

## Honest failure handling

Do not announce a booking, refund, cancellation, staff notification or escalation that has not occurred. A timeout does not prove that an attempted booking failed. Check the existing operation before a retry. A recoverable service interruption should produce a concise explanation and a useful next step while preserving valid conversation context.
