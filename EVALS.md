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

| Category | Practice 1 | Practice 2 |
| --- | ---: | ---: |
| Room allocation | 3.3/30 | 26.7/30 |
| Guest comments | 0/15 | 7.5/15 |
| Cleaning | 7.7/10 | 10/10 |
| Messages and repairs | 16.8/20 | 18.3/20 |
| Unexpected notice | 25/25 | 0/25 |
| **Reported total** | **53/100** | **63/100** |

Known failures included repeated assignments to occupied rooms 301 and 204; guests leaving after 30 hotel minutes; a guest receiving a single room after requesting a bigger bed because their sister was joining; Ines Singh receiving room 203 despite requiring floor 3 or higher; Hugo Hughes receiving room 302 despite requiring floor 2 or below; and the two required rooms failing to be ready by the 16:40 notice deadline.

The regression suite exercises those failure classes, readback and delayed confirmation, and constrained arrivals. The two-room 16:40 case is an analogue. The original notice, room IDs, staff state, API responses and execution logs are unavailable. Internal pass counts are separate from official scores. No new official session was started during this handoff.
