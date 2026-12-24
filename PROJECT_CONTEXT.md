# HotelOps project context

Rajeyo Haldar's HotelOps operates the Azzurro Hotels assessment hotel through its documented REST API. The baseline is GitHub `rajeyo316/HotelOps`, branch `main`, commit `e7ee9ea48b57a7a44d70066496c07af5f0d95587`.

Express and the CLI use the same operations engine and rate-limited API client. React consumes snapshots and server-sent events. Shared rules cover room capacity, availability, mandatory booking constraints, deadlines, message classifications, and escalation. Gemini runs on the server with deterministic fallbacks. The notice scheduler retains obligations and verifies room conditions as the engine observes new state.

User-reported official practice scores were 53/100 and 63/100. The first run lost points for occupied assignments, arrivals and comments. The second run scored 10/10 for cleaning but 0/25 for the notice. Only the supplied account of the two-room 16:40 deadline is available. The original notice, affected room IDs, API responses, staff state and execution logs are missing.
