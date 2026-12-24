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

The internal cases cover occupied rooms 301 and 204, the bigger-bed request, Ines and Hugo's floor constraints, delayed assignment readback, and an analogue of the 16:40 notice under competing workload. The 16:40 case is inferred from the outcome supplied by the user. Scenario counts are separate from the official 53/100 and 63/100 practice results.
