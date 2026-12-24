# Development status

## After the 96/100 practice

- Messages and repairs fell to 16.3/20, with the other categories reported at 80/80. Both prior runs totaled 98/100. The rollback tag `hotelops-practice-4-baseline` is preserved. No official message IDs, accepted reply payloads, hotel-time repair records or API errors were supplied, so these changes address independently verified defects only.
- Roomless repair reports now resolve through a unique live occupancy match. Reports retain the original hotel-time deadline, and a reply retry cannot recreate a completed maintenance job. A stale repair completion cannot clear a later dispatch early.
- Ordinary repairs use earliest dispatch deadline, then safety urgency on ties. Notice precedence and the shared four-request-per-second limiter are unchanged. Clearly identified safety replies near their cutoff use the deterministic path without waiting on Gemini. Targeted fixtures cover indirect hazards, charge reversal, passive refund promises and negation.

## After the repeated 98/100 practice

- The previous published implementation is tagged `hotelops-practice-4-baseline`. Both latest totals were confirmed as 98/100. No new message/repair breakdown, API traces or execution logs were supplied, so a recurring official defect could not be attributed.
- Targeted local cases caught false repair dispatch from a bare equipment mention and missed dispatch from a French leak report or curly apostrophe in “won’t flush.” The deterministic classifier now separates equipment from fault evidence while retaining valid secondary topics and safety/refund rules.
- The API client writes a local mutation journal before its HTTP call. A restart can restore durable acknowledgements, suppress potentially duplicate POSTs and reconcile pending room assignments and staff work from authoritative evidence. The journal does not store keys or message bodies. Timing leases keep uncertain staff slots counted across restarts.
- Production-journal Evals caught a dropped-write regression: a bare HTTP 200 could suppress safe reassignment even though inventory stayed vacant. I2 now passes with readback-based recovery. Verified occupancy is never reopened by that recovery path. The complete journaled regression cycle passed 43/43 tests, 30/30 Evals, 2/2 dashboard smoke tests, TypeScript and the production build.
- Both complete 30-minute mock days passed. The candidate reached a five-request peak, within the hotel contract but beyond the internal budget. The client now enforces monotonic spacing at actual HTTP dispatch. The focused real-clock regression verifies the stricter four-request rate with a journal enabled, and the accelerated suite covers the final code.
- Remaining protocol limit: an ambiguous write that never reached the hotel can remain pending. Reply delivery cannot be reconciled locally without confirmation from the assessment UI or a supported API readback. Unknown or reused session identifiers can require manual journal review between sessions. The restart guard is local to the same server directory, and a rollback during an active session loses that guard.

## Final-assessment hardening

- The published pre-change checkout is preserved by `hotelops-practice-3-baseline`. Practice 3 is owner-reported at 98/100. Original message and repair logs were unavailable, so the 17.8/20 outcome cannot be attributed to specific operations.
- Verified defects addressed: Gemini could omit deterministic secondary topics or supply malformed fields, refund and repair drafts could imply unverified outcomes, a blocked repair at the front of the queue could stall another repair, and manual and automatic staff operations evaluated capacity separately. Repair requests now attach when the room becomes known even if reply delivery is uncertain. Timed-out repairs temporarily reserve technician capacity and are not blindly retried.
- A write returning HTTP 410 now gates queued API writes before they reach the hotel. Background booking interpretation runs independently of the polling cycle, with stale results discarded. A single suitable room for a confirmed guest influences assignment tiebreaks and remains available if the current arrival has no viable alternative.
- Live practice, end-to-end 30-minute wall-clock soak, and interruption/restart with in-flight writes remain unverified. The API has no documented reply readback or idempotency key. A lost reply response remains explicitly unconfirmed for operator review, and a process restart cannot recover its in-memory guard.
- Release verification passed 42/42 tests, 29/29 Evals, 2/2 dashboard smoke tests, TypeScript and production build. The 24 seeded full days had zero recorded violations in the worst seed, with four requests per second at peak. All 128 small allocation batches matched the independent oracle.

The published starting point for Codex and AI Studio is `main`. The Windows dashboard and evaluation checkpoints were developed on `codex/windows-dashboard` and tracked in [PR #1](https://github.com/rajeyo316/HotelOps/pull/1). Publishing to the default branch keeps the complete development history visible in the repository's default view.

`npm run dev` serves React, Express, SSE, and Vite hot reload at [http://localhost:3000](http://localhost:3000). `npm start` explicitly serves compiled assets. Windows checks verified both launch modes started in read-only mode, the expected HTML was served, TypeScript passed, and both production bundles built. The dashboard's eight sections rendered and navigated in the browser.

The regression cycle passed 37/37 tests, 27/27 operation evaluations and 2/2 dashboard smoke tests. The browser connected to Vite hot reload on port 3000, and the production dashboard rendered and navigated at port 3100 during verification. The smoke suite verified the application served JavaScript, loaded hotel data, and delivered a second SSE snapshot after Sync in both launch modes. The fixture recorded zero hotel mutations.

To resume, check out the latest `main`, run `npm install`, `npm run build` and `npm run test:dashboard`, then start with `npm run dev`. The remaining external verification is a real hotel connection and an authorized practice session.

The handoff records both official practice scorecards and known failures in EVALS.md and the supplied assessment and API contract in PROJECT_CONTEXT.md. The committed environment template leaves both credentials blank and specifies a 1,000 ms poll interval and a four-request-per-second budget. Configure fresh keys separately in the local server's ignored `.env` or the hosted server's secrets store. No official assessment session is required to build or test the checkout.

The evaluation runner initially passed 14/27. It advanced the simulator while the engine was in an in-flight startup cycle, and its Gemini double returned values that did not match the service contract. The runner now awaits every explicitly stepped cycle and uses production fallback behavior through a test interaction override. The client limiter and simulator share the virtual wall clock.

Assignments now require the candidate to appear in fresh live inventory and require occupancy readback before reporting success. Uncertain automatic writes reconcile against room occupancy instead of stale booking reports. Pending notice reservations apply to manual room assignment. Notice feasibility considers existing staff commitments, repair state survives room responses without repair fields, and an ambiguous notice remains open. Manual and automatic replies share the same duplicate guard.

No authorized active practice session or official execution log was available. The local checks support starting a practice validation. They cannot establish an official score or final-run readiness. Mixed or ambiguous notice instructions and real API or Gemini latency remain risks.
