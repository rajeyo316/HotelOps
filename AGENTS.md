# HotelOps contributor instructions

Continue from the existing implementation. Read PROJECT_CONTEXT.md, DEVELOPMENT_STATUS.md, and EVALS.md before changing operational logic.

- Use the shared API client and hotel clock. Validate room suitability and verify occupancy from the rooms endpoint after assignments.
- Preserve the dashboard and the existing read-only startup. Perform live writes only during an explicitly authorized practice session. Never start the final assessment automatically.
- Keep credentials in local environment variables. Use isolated fixtures for automated checks.
- Run `npm test`, `npm run eval`, `npm run lint`, and `npm run build` before handing off changes. Report simulator results and official scores separately.
