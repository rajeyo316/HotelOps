# HotelOps — Autonomous Hotel Operations Agent

HotelOps is a full-stack autonomous operations agent and enterprise control center designed to operate the **Azzurro Hotels** simulated hotel (20 rooms across 4 floors, 06:00–22:00) through its official REST API.

It connects exclusively to the real API (`https://ai-interview.azzurrohotels.com/api/hotel/v1`) and runs cleanly both inside **Google AI Studio** and locally on **Windows** (with or without opening the browser).

## Resume development in Codex

Open [rajeyo316/HotelOps](https://github.com/rajeyo316/HotelOps) in Codex on `main`. The development checkpoints are recorded in [PR #1](https://github.com/rajeyo316/HotelOps/pull/1). For a new local checkout, run:

```powershell
git clone --branch main https://github.com/rajeyo316/HotelOps.git
cd HotelOps
npm install
```

Read [AGENTS.md](AGENTS.md), [PROJECT_CONTEXT.md](PROJECT_CONTEXT.md) for the assessment rules and hotel API contract, [DEVELOPMENT_STATUS.md](DEVELOPMENT_STATUS.md) for the checkpoint and outstanding work, and [EVALS.md](EVALS.md) for the official practice scores and local verification. Keep secrets in the local server environment or AI Studio Secrets. For local setup, copy `.env.example` to an ignored `.env` if one does not already exist.

In an existing clean checkout, run `git fetch origin` and `git switch main`, then `git pull --ff-only origin main` to resume from the same published source and history.

---

## Features & Scoring Priority Alignment

1. **Intelligent Room Allocation (30 pts priority)**
   - Enforces exact room numbering rules (`x01`/`x02` single, `x03`/`x04` double, `x05` family).
   - Allows upgrades to larger rooms, strictly blocks smaller rooms.
   - Enforces mandatory step-free access on **Floor 1** only.
   - Uses a deadline-aware, minimum-remaining-values (MRV) backtracking solver that preserves scarce Floor 1 and family rooms during simultaneous arrivals.
   - Revalidates availability immediately before calling `POST /assign`.

2. **Guest Booking Comments (15 pts priority)**
   - Combines deterministic rule parsing with server-side **Gemini** interpretation (`@google/genai` Interactions API) to distinguish mandatory requirements from optional preferences.
   - Never invents unsupported room attributes (flags requests like sea view or balcony as unsupported).

3. **Housekeeping Automation (10 pts priority)**
   - Tracks 2 cleaners (30 hotel minutes per job) and enforces the 4-hotel-hour dirty-room deadline.
   - Prioritizes rooms needed by waiting or upcoming arrivals, scarce Floor 1 rooms, and imminent deadlines.
   - Never cleans occupied or already-cleaning rooms.

4. **Guest Messages & Maintenance (20 pts priority)**
   - Replies once per message within SLA (30 hotel minutes for safety, 2 hotel hours for normal).
   - Classifies strictly using the 8 allowed topic strings: `room_problem`, `noise`, `late_arrival`, `early_checkin`, `refund`, `lost_property`, `safety`, `question`.
   - Sets `escalate: true` on refund requests or safety hazards; deterministically prevents refund promises or claiming unconfirmed completions.
   - Tracks the single repair technician (45 hotel minutes per job, 2-hour dispatch deadline) with duplicate prevention.

5. **Unexpected Notice Handling (25 pts priority)**
   - Flexibly interprets plain-English mid-day notices via Gemini + deterministic fallback (no hardcoded single scenario).
   - Displays the full raw notice, deadline countdown, affected rooms/bookings, and proposed action plan.
   - Auto-executes validated safe actions and pauses risky or ambiguous steps (such as relocating occupied guests) in the intervention panel for operator approval.
   - Resolves notices strictly using documented API endpoints.

---

## Beginner-Friendly Windows Setup Instructions

### Prerequisites
1. Install **Node.js 22.12 or newer** with npm from [nodejs.org](https://nodejs.org).
2. Confirm installation in **PowerShell** or **Command Prompt**:
   ```powershell
   node -v
   npm -v
   ```

### Setup Steps
1. Open PowerShell inside the project folder:
   ```powershell
   cd C:\path\to\hotelops
   ```
2. Install dependencies:
   ```powershell
   npm install
   ```
3. Create your local environment file from the template:
   ```powershell
   Copy-Item .env.example .env
   ```
4. Open `.env` in Notepad or VS Code and set your API keys:
   ```env
   HOTEL_API_KEY=your_azzurro_api_key_here
   GEMINI_API_KEY=your_gemini_api_key_here
   ```
   > `HOTEL_API_KEY` enables live hotel data and operations. With no key, the dashboard opens in read-only mode for local inspection. `GEMINI_API_KEY` is optional and enables Gemini analysis. Keep both keys server-side in `.env`.

5. Run the automated test suite (uses isolated fixtures only, never touches the live API):
   ```powershell
   npm test
   ```
6. Run the isolated scenario evaluations:
   ```powershell
   npm run eval
   npm run lint
   npm run build
   npm run test:dashboard
   ```
   See [EVALS.md](EVALS.md) for the simulator profiles, reported results and official practice evidence.

### Running the Dashboard + Autonomous Backend (Windows)
```powershell
npm run dev
```
Open [http://localhost:3000](http://localhost:3000). This one command runs the React dashboard, API, event stream, and Vite hot reload on the same port.

- Leave the PowerShell window running. Press `Ctrl+C` there to stop the application.
- If port 3000 is busy, set `PORT=3001` in `.env`, restart, and open [http://localhost:3001](http://localhost:3001).
- For a Windows run accessible only on the local machine, set `HOST=127.0.0.1` in `.env`. The published default is `0.0.0.0` for hosted compatibility. Hosted environments can provide their own `PORT`.
- On launch, HotelOps connects in **read-only mode** so you can verify connectivity, `hotel_time`, and room state safely before starting.
- When you start a practice or final run on the official assessment site, click **Start automation** in the top bar.
- The backend engine runs independently of the browser tab — refreshing or closing the tab will not interrupt automation as long as the PowerShell window stays running.

To serve the production build locally on the same default URL:

```powershell
npm run build
npm start
```

Stop the development server before using the production server on the same port.

## Final assessment preflight

1. Fetch the published branch and confirm `git status --short` is clean and `git log -1 --oneline` shows the intended version.
2. Install dependencies and run `npm run lint`, `npm test`, `npm run eval`, `npm run build`, and `npm run test:dashboard`.
3. Configure the hotel credential in an ignored `.env` or in the server environment. Gemini is optional. Use `MAX_RPS=4` and `POLL_INTERVAL_MS=1000` for the assessment profile. For Windows set `HOST=127.0.0.1`.
4. Run `npm run preflight`. It uses only the four documented GET endpoints, reports status codes without response bodies or keys, and checks for an existing automation lock. An inactive day may prevent the room and event probes from succeeding until the operator starts the session.
5. Stop competing processes. If a previous process crashed and left a lock, confirm that its PID is no longer an active HotelOps process before removing `.hotelops.lock` manually.
6. Run `npm start` and open [http://localhost:3000](http://localhost:3000). Confirm read-only mode, API health, and the rooms, queues, notices, performance and operator controls. Leave the production process running.
7. Only the operator starts the official final session, then starts HotelOps operations from the dashboard. Verify the hotel clock and first event batch. Watch the safety reply, repair, arrival and notice deadlines throughout the session.

For a local rollback, stop HotelOps and run `git switch --detach hotelops-practice-3-baseline`, then rebuild before launching. The tag preserves the published pre-hardening version. See [DEVELOPMENT_STATUS.md](DEVELOPMENT_STATUS.md) for the evidence limits.

### Restarting during a session

Keep the ignored `.hotelops-mutations.jsonl` in the same server working directory across restarts. It holds hashed write identifiers and acknowledgement times, and does not contain guest message text or credentials. A fresh process uses it to suppress repeats, restore recorded acknowledgements, and reconcile pending assignments and confirmed staff completion from hotel state. A reply with an unknown outcome stays unconfirmed because the hotel API has no reply readback or idempotency key.

If a process crashed, confirm its PID is gone before clearing a stale `.hotelops.lock` or `.hotelops-mutations.jsonl.lock`. Keep the journal itself. Start the server in read-only mode, verify the hotel session and review pending actions before rearming operations. Only retire the journal between confirmed sessions if the upstream provides no distinct session identity and an operator has reviewed any unresolved actions.

The rollback for the repeated 98/100 baseline is `hotelops-practice-4-baseline`. Use a clean checkout when rolling back. The older release does not read the write journal, so use it before a new session rather than switching during in-flight work.

### Running Headless via CLI (No Browser Required)
Read-only readiness check:
```powershell
npm run cli
```
Start full autonomous operations in the terminal:
```powershell
npm run cli -- --auto
```
Press `Ctrl + C` at any time to print an operational summary and release the lock file cleanly.

---

## Architecture Overview

- **`src/shared/`**: Pure domain types, `hotel_time` parser/arithmetic (never uses local wall-clock time for deadlines), room topology/suitability rules, deterministic comment/message parsers, and refund/safety reply guardrails.
- **`server/hotelApiClient.ts`**: Single centralized HTTP client for both autonomous and manual operations. Enforces strict rate limiting (`<= 4 req/sec`, safely under the API's 5 req/sec ceiling), request timeouts, safe retries for idempotent `GET` calls, and flags uncertain `POST` failures so state is reconciled before retrying.
- **`server/geminiService.ts`**: Server-side `@google/genai` service (`gemini-helium`, `store: false`, structured JSON schemas) for booking comments, message classification/reply drafting, and notice planning, with deterministic fallbacks on failure or timeout.
- **`server/optimizer.ts`**: Constraint-based room allocator (earliest deadline + MRV + backtracking) and deadline/demand prioritizers for housekeeping and maintenance queues.
- **`server/engine.ts`**: Autonomous event-processing loop with single-instance lock file (`.hotelops.lock`), multi-page cursor draining, deduplication, hourly booking-report reconciliation, notice validation, and end-of-day reporting.
- **`server.ts` / `server/cli.ts`**: Express API + live Server-Sent Events (`/api/stream`) backend and standalone CLI entry point.
- **`src/`**: Crisp light enterprise React + TypeScript monitoring dashboard.

---

## Security & Reliability

- `HOTEL_API_KEY` and `GEMINI_API_KEY` remain strictly server-side in `process.env` and are never exposed in frontend code, browser requests, logs, or Git.
- `.gitignore` excludes `.env*` (except `.env.example`), local lock files, and runtime artifacts.
- All mutating endpoints validate inputs against business rules and room availability immediately before dispatching upstream requests.
- Official assessment runs are never started automatically; the operator explicitly starts automation.

---

## Assumptions & Limitations

- The hotel API responses include `hotel_time` and standard documented fields; defensive normalizers adapt to common field-name variants (`room`/`room_number`, `booking_id`/`id`, `next_cursor`/`cursor`, etc.) during practice runs.
- Because the API does not provide a dedicated notice-resolution endpoint, HotelOps resolves notices using only documented actions (`POST /assign`, `/clean`, `/repair`, `/reply`) plus local room-restriction flags that prevent conflicting assignments.
- The dashboard never displays estimated official assessment scores; all metrics reflect real API data and tracked operational state.
