# Keiki-hosted mock group payments

- Agent prompts and tool sets live in `agent/`. Keiki runs the agent loop.
- Mock tool routes, validation, and the SQLite ledger live in `backend/`.
- Use Node.js 24. Run `npm run typecheck`, `npm test`, and `npm run build`.
- Keep the mock backend separate from the investment proposal in the README.
  Do not add real payments, orders, contacts, or production channels to this prototype.
