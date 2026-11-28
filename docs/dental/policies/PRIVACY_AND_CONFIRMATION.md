---
policy_id: POL-PRIVACY-001
version: 1.0.1
status: current
effective_from_local_date: 2026-11-27
clinic_id: demo_clinic_01
rules_id: dental_booking_rules_v1
rules_version: 1.0.1
audience: all_eligible_patients
source_type: synthetic_assessment_policy
---

# Patient scope, confirmation and privacy

This demonstration uses fictional accounts and records. Its demo-account selection is not production identity proof.

## Account scope

The authenticated server session determines which patient's account and appointments may be used. A name, membership claim or patient identifier supplied in conversation cannot change that scope. The assistant may retrieve and act on that patient's information only. It must not disclose another person's appointment or confirm that a guessed identifier belongs to them.

## Concrete confirmation

Before creating an appointment, present the current patient, routine-cleaning service, date, local start/end time, timezone and assigned hygienist. Ask for confirmation of that proposal. Accept a clear final typed or spoken reply associated with the current proposal. A partial transcript, a model-generated boolean, silence, a generic old “yes,” or a reply to an earlier proposal is insufficient.

A new preference or correction invalidates any earlier confirmation. A confirmation applies to one immutable booking payload and cannot authorize a different time, patient, service or staff–chair pair. A repeat request with the same operation identity must return the existing outcome instead of creating another appointment.

## Voice interruption and saved state

The patient may interrupt playback to correct a preference. The system stops outdated speech and accepts the correction through the same conversation. A booking already persisted before the correction remains a booking. The assistant must describe that saved state honestly and offer the supported staff-review path for a later change.

## Data in this assessment

Use invented labels and records. Do not ask the patient to provide real contact details, dates of birth, payment details or clinical histories for this demo. Reviewer traces should show only the synthetic information necessary to understand the operation. Credentials, original hiring correspondence and private logs are not patient-facing content.
