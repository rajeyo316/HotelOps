# HotelOps project context

Rajeyo Haldar's HotelOps operates the Azzurro Hotels assessment hotel through its documented REST API. Continue from `main` in [rajeyo316/HotelOps](https://github.com/rajeyo316/HotelOps). The pre-development baseline is `e7ee9ea48b57a7a44d70066496c07af5f0d95587`. The subsequent `codex/windows-dashboard` checkpoints are recorded in [PR #1](https://github.com/rajeyo316/HotelOps/pull/1).

Express and the CLI use the same operations engine and rate-limited API client. React consumes snapshots and server-sent events. Shared rules cover room capacity, availability, mandatory booking constraints, deadlines, message classifications, and escalation. Gemini runs on the server with deterministic fallbacks. The notice scheduler retains obligations and verifies room conditions as the engine observes new state.

The project owner reported 98/100 on Practice 3, including 17.8/20 for messages and repairs. The published pre-hardening checkout is preserved at tag `hotelops-practice-3-baseline` (`7648ccf3a84d7e13e287971319bef9efce5621fa`). The official attempt was not independently tied to a commit by an execution log.

The next official practice total was also reported as 98/100. The published checkout at the start of that follow-up is preserved at `hotelops-practice-4-baseline` (`5a8ced4fce90e0c1510a597411cb52329a931e7b`). The latest two reports were available as totals only, plus the previously supplied Practice 3 breakdown. Any cause attributed to a specific official reply or repair needs the missing per-action evidence.

## CBIT assessment requirements

This is the assessment brief supplied by the project owner. The portal remains authoritative for session timing and official scoring.

- Operate the company's simulated hotel autonomously through its API. Support bookings, cancellations, arrivals, checkout, guest messages, maintenance and mid-day incidents. Runtime AI and manual intervention are permitted.
- Run locally. Submission requires a GitHub repository and a short video explaining the project, technology stack and business problem.
- Practice sessions last about 12 real minutes and can be repeated. The final takes about 30 real minutes, is available once and must start within six hours of opening the assessment. Never start either session as part of automated verification.
- The hotel operates 06:00–22:00 hotel time. There are 20 rooms across four floors, numbered 101–105, 201–205, 301–305 and 401–405. Endings 01 and 02 are single, 03 and 04 are double, and 05 is family. Larger upgrades are permitted. Downgrades are forbidden. Guests flagged `step_free` require floor 1.
- **Room allocation (30 points).** Assign each arriving guest within 30 hotel minutes. Confirm the room is vacant, clean, free of conflicting work or restrictions, and suitable for size, accessibility and mandatory comments. Verify occupancy after assigning. Move a staying guest only for a valid operational reason.
- **Guest comments (15 points).** Process comments and changes, including multilingual, combined and negated requirements. Preserve floor bounds, exact/allowed/excluded floors, minimum room size and accessibility. Gemini is optional and its output must pass the same deterministic validation.
- **Cleaning (10 points).** Clean rooms within four hotel hours of checkout. Two cleaners can run concurrently. Each job takes 30 hotel minutes. Never clean an occupied room or dispatch the same job twice.
- **Messages and repairs (20 points).** Reply once per message, within two hotel hours normally and 30 hotel minutes for safety concerns. Use every applicable documented topic. Escalate only refund requests or risk of injury. Never promise refunds or claim an unconfirmed completion. Dispatch repairs within two hotel hours. One technician handles 45-minute jobs.
- **Unexpected notice (25 points).** Interpret the plain-English notice and deadline. The final notice differs from practice. Identify affected rooms and bookings, reserve rooms as required, plan vacancy, cleaning, repair and justified relocations around staff capacity, and verify resulting conditions by the deadline. Surface ambiguous or infeasible obligations to the operator.

## Official hotel API contract

Base URL: `https://ai-interview.azzurrohotels.com/api/hotel/v1`. Send `Authorization: Bearer <server-side hotel key>`. Requests and responses are JSON. Responses carry `hotel_time`; use hotel time for operational deadlines. The service allows at most five requests per second across automatic and manual calls. The shared client caps requests at four per second.

| Method and path | Contract |
| --- | --- |
| `GET /status` | Reports whether the hotel day has finished. |
| `GET /rooms` | Returns `room`, `floor`, `type`, `occupied_by`, `clean` and `cleaner_inside`. Use for current availability and assignment readback. |
| `GET /bookings` | Booking report refreshes once per hotel hour and can be stale. Fields include `booking_id`, `guest`, `room_type`, `children`, `step_free`, `nights`, `status`, `room`, `comment`, and `arrival_time` or `checkout_due`. |
| `GET /events?after=0` | Fetches up to 50 events. Send the returned `next` value as the following `after` cursor. Each event contains `event_id`, `type`, `occurred_at` and `data`. |
| `POST /assign` | Body: `booking_id`, `room`. Can assign or move a guest. The API does not validate room suitability. |
| `POST /clean` | Body: `room`. Dispatches a cleaner. |
| `POST /repair` | Body: `room`. Dispatches a technician. |
| `POST /reply` | Body: `message_id`, `text`, `topics`, `escalate`. Only one reply per message. |

Event types: `booking.created`, `booking.changed`, `booking.cancelled`, `guest.arrived`, `guest.checked_out`, `message.received`, `cleaning.finished`, `repair.finished`, and `notice`.

Message topics: `room_problem`, `noise`, `late_arrival`, `early_checkin`, `refund`, `lost_property`, `safety`, and `question`.

Stop writes when the day ends, including HTTP 410. Continue read-only checks and clear prior cursor, room locks, pending work and metrics only when a new session is confirmed. Use GET retries for transient failures and reconcile uncertain writes before retrying. The official API has no dedicated notice-resolution endpoint.
