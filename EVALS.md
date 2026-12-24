# Evaluation framework

Run `npm install` then `npm run eval` from the repository root. Run `npm test` for the separate Node regression suite. The evaluation runner uses an isolated API simulator injected through fetch and does not reach hotel or Gemini services.

The runner prints the expected and observed result for each scenario and exits with a failing status if any scenario fails. It evaluates assignments, deadlines, replies and notice conditions from simulator state. The full-day profiles map 06:00–22:00 onto virtual 12-minute and 30-minute runs. They model request spacing and retry cooldowns. They do not measure production network latency or official portal behavior.

| Internal category | Baseline | After fixes |
| --- | ---: | ---: |
| Room allocation | 1/4 | 4/4 |
| Guest comments | 7/9 | 9/9 |
| Cleaning | 0/1 | 1/1 |
| Messages and repairs | 2/2 | 2/2 |
| Unexpected notice | 3/7 | 7/7 |
| Platform and resilience | 1/4 | 4/4 |
| **Total** | **14/27** | **27/27** |

The updated checkout also passed 37/37 Node regression tests, TypeScript checking, and the frontend and server production builds.

## Windows dashboard smoke checks

Run `npm run build` followed by `npm run test:dashboard`. Both cases passed on Windows using Node 24.14.0. The suite starts the development and production entry points on temporary loopback ports, supplies an isolated HTTP hotel fixture, and verifies HTML, JavaScript, read-only health, room state and an SSE update after Sync. It fails if the dashboard sends any mutation to the hotel fixture.

Browser checks also verified all eight dashboard sections, the Vite hot-reload connection on the development port and navigation in the compiled build. No official hotel or Gemini calls were made.

## Official practice results supplied by the project owner

| Category | Practice 1 | Practice 2 | Practice 3 |
| --- | ---: | ---: | ---: |
| Room allocation | 3.3/30 | 26.7/30 | 30/30 |
| Guest comments | 0/15 | 7.5/15 | 15/15 |
| Cleaning | 7.7/10 | 10/10 | 10/10 |
| Messages and repairs | 16.8/20 | 18.3/20 | 17.8/20 |
| Unexpected notice | 25/25 | 0/25 | 25/25 |
| **Reported total** | **53/100** | **63/100** | **98/100** |

Known failures included repeated assignments to occupied rooms 301 and 204; guests leaving after 30 hotel minutes; a guest receiving a single room after requesting a bigger bed because their sister was joining; Ines Singh receiving room 203 despite requiring floor 3 or higher; Hugo Hughes receiving room 302 despite requiring floor 2 or below; and the two required rooms failing to be ready by the 16:40 notice deadline.

The regression suite exercises those failure classes, readback and delayed confirmation, and constrained arrivals. The two-room 16:40 case is an analogue. The original notice, room IDs, staff state, API responses and execution logs are unavailable. Internal pass counts are separate from official scores. No new official session was started during this handoff.

Practice 3 feedback supplied by the owner: “Nothing went wrong with rooms or guests.” The scoring detail and message, repair and API logs needed to attribute the 2.2-point loss were unavailable.

Practice 4 was also reported at **98/100**. Its category breakdown and operation logs were unavailable. Identical totals alone do not establish an identical point loss.

## Practice 4 follow-up

| Local verification | Baseline | Candidate |
| --- | ---: | ---: |
| Eight fixed guest-message cases | 3/8 exact | 8/8 exact |
| Unit and regression tests | 42/42 | 45/45 |
| Scenario Evals | 29/29 | 30/30 |
| Seeded virtual hotel days | 24/24 | 24/24 |
| Independent allocation oracle | 128/128 | 128/128 |
| Dashboard smoke tests | 2/2 | 2/2 |

The candidate passed type checking and the production build. Its original 29 Evals also passed. The new message fixtures exposed false equipment dispatches, a missed room problem on a safety complaint, and missed French and curly-apostrophe repair phrasing. These are independent local defects. The official data does not identify which of them, if any, cost practice points.

The automated scenario suite now uses the same persistent journal as production. Enabling it initially regressed I2, where an assignment returned HTTP 200 without appearing in room inventory. The journal treated the HTTP acknowledgement as final. The fix keeps verified occupancy authoritative and only reopens an unverified acknowledgement when room inventory still proves vacancy on a later readback. With the journal enabled, I2 passed with two attempts, the guest in room 203 and zero violations. All 30 journaled Evals passed, including all 24 seeded days with zero violations in the worst day and a peak of four requests per second.

The restart test uses a real loopback HTTP fixture and kills a worker after receiving each kind of POST. Inspected states cover responses lost after application, a clean request interrupted before application, saved acknowledgements, authentic assignment readback, too-early versus valid repair completion, and a new session reusing the same message ID. None of the ambiguous operations was repeated or claimed complete on restart. A request interrupted before application remains visibly unconfirmed because the API cannot prove a safe retry in every case.

### Full wall-clock comparison

Executed `npm run eval -- --realtime-final` to completion on both the rollback checkout and the journal-enabled candidate, with the isolated hotel clock paced from 06:00 to 22:00 over 30 real minutes per run. Both passed with zero recorded violations, 2/2 timely arrivals, and 1/1 notice. Peak observed requests per second were four on the baseline and five on the candidate. Five was within the hotel limit, but exceeded the intended internal budget.

The limiter measured from before the synchronous journal operation and could also dispatch after a timer woke early. It now rechecks a monotonic deadline and measures from immediately before HTTP dispatch, with a one-millisecond margin. The final timing change is verified separately by the simulated early-wake test, a real-clock burst with 25 journaled writes, and the full accelerated suite. A second 30-minute run after this narrow fix was not completed during this release.

## Final-readiness additions

Final checkpoint on Windows: **42/42** unit and regression tests, **29/29** Evals, **2/2** dashboard smoke tests, TypeScript check and production build passed. No official session or credentialed probe was run. The preflight command correctly rejected missing credentials and the combination of `--preflight` and `--auto`.

- **Seeded hotel days:** E3 runs seeds 1–24 across both virtual timing profiles with simultaneous constrained arrivals, multi-room inspections, safety and refund messages, staff contention, duplicate events, temporary HTTP 429, and a lost reply response after commit. Initial seeded run passed 8/24, with one avoidable arrival failure on the worst day. Confirmed bookings with a single suitable room now influence preference scoring without reserving it. The same 24 seeds then passed, with zero recorded violations and a peak of four requests per second.
- **Allocation oracle:** E4 compares 128 seeded small batches against independent exhaustive matching and verifies room eligibility and uniqueness.
- **Additional regressions:** mixed-topic Gemini output, invalid structured replies, explicit negation, refund and completion guardrails, concurrent staff actions, uncertain repair dispatch, and HTTP 410 while another write is queued.
- **Wall-clock mode:** `npm run eval -- --realtime-final` runs only the isolated final-day fixture paced over 30 real minutes. Delivery verification used the accelerated profiles. The full wall-clock run was not completed for this handoff.
