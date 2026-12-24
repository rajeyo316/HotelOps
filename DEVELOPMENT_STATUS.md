# Development status

The Windows development checkpoint is on `codex/windows-dashboard` in [PR #1](https://github.com/rajeyo316/HotelOps/pull/1). The branch includes the previous evaluation work and is the starting point for another Codex or AI Studio session until merged.

`npm run dev` serves React, Express, SSE, and Vite hot reload at [http://localhost:3000](http://localhost:3000). `npm start` explicitly serves compiled assets. Windows checks verified both launch modes started in read-only mode, the expected HTML was served, TypeScript passed, and both production bundles built. The dashboard's eight sections rendered and navigated in the browser.

The evaluation runner initially passed 14/27. It advanced the simulator while the engine was in an in-flight startup cycle, and its Gemini double returned values that did not match the service contract. The runner now awaits every explicitly stepped cycle and uses production fallback behavior through a test interaction override. The client limiter and simulator share the virtual wall clock.

Assignments now require the candidate to appear in fresh live inventory and require occupancy readback before reporting success. Uncertain automatic writes reconcile against room occupancy instead of stale booking reports. Pending notice reservations apply to manual room assignment. Notice feasibility considers existing staff commitments, repair state survives room responses without repair fields, and an ambiguous notice remains open. Manual and automatic replies share the same duplicate guard.

No authorized active practice session or official execution log was available. The local checks support starting a practice validation. They cannot establish an official score or final-run readiness. Mixed or ambiguous notice instructions and real API or Gemini latency remain risks.
