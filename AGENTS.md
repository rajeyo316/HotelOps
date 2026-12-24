# HotelOps contributor instructions

Continue from the existing implementation. Fetch `origin`, start from the published `main` branch, and create a feature branch for new work. [PR #1](https://github.com/rajeyo316/HotelOps/pull/1) records the Windows dashboard and assessment handoff checkpoints. Read PROJECT_CONTEXT.md, DEVELOPMENT_STATUS.md, and EVALS.md before changing operational logic.

- Use the shared API client and hotel clock. Validate room suitability and verify occupancy from the rooms endpoint after assignments.
- Preserve the dashboard and the existing read-only startup. Perform live writes only during an explicitly authorized practice session. Never start the final assessment automatically.
- Keep credentials in server environment variables or an ignored local `.env`. Leave key fields empty in `.env.example` and exclude sensitive logs. Scan tracked changes before committing.
- Run `npm test`, `npm run eval`, `npm run lint`, `npm run build`, and `npm run test:dashboard` before handing off changes. The dashboard smoke tests require a production build. Use isolated fixtures and report simulator results separately from official scores.
- Update DEVELOPMENT_STATUS.md and EVALS.md with the verification results and remaining work. Commit and push each meaningful verified checkpoint, then confirm the remote branch and pull request point to it.
- Preserve the `hotelops-practice-3-baseline` tag. Use `npm run preflight` for read-only hotel checks and never enter the final session on the operator's behalf.
- Preserve `hotelops-practice-4-baseline` and the ignored mutation journal across same-session restarts. Never mark an uncertain write successful without evidence. Use the isolated restart test and both timing profiles for changes to dispatch and recovery.
