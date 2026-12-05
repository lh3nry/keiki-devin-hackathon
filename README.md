# Group Payments

One Eve agent for simulating group funds, trip expenses, and Secret Santa. No money
moves, no payment requests go out, and no orders are placed. Each conversation has
its own mock ledger stored in Eve's workflow session state. Use only made-up names
and amounts.

## Run locally

Use Node.js 24 (`nvm use` if installed). For model-backed turns, copy
`.env.example` to `.env` and set `AI_GATEWAY_API_KEY` in that untracked file.
Eve uses Vercel AI Gateway with its default model, `openai/gpt-6-luna-fast`.

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run dev -- --no-ui --port 8787
```

For the local text REPL, run `npm run dev` instead. The Keiki integration is
in `agent/extensions/keiki.ts`. Keiki must be able to reach
`https://<eve-host>/keiki/v1/dispatch` for test chat and Eval Studio. The route
requires a Keiki signature; set `KEIKI_SIGNING_SECRET` only if a per-agent secret
is configured.

To link or refresh CLI settings for the existing agent in Henry's Organization,
use `npx @onkeiki/cli init --framework eve --agent f24e7c1d-88e6-4eb8-892a-107644f72d01`
after signing in to the right organization. Do not add a production channel.

## Mock conversations

Try each scenario in a separate test thread. When the agent previews a payment
action, reply `CONFIRM` only after checking the amount and recipient.

- **Group fund:** “Set up our demo fund for Alex, Jordan, and Sam. Record a $30
  contribution from Alex.” Confirm, then ask for the balance and request a $10
  payout to Jordan. Check that the balance stays $30 until that payout is confirmed.
- **Group trip:** “Alex, Jordan, and Sam are splitting an Airbnb that Alex
  paid $100 for. Split it equally and tell us who owes whom.” The shares add
  up to $100 and no payment action occurs.
- **Secret Santa:** “Draw Secret Santa for Alex, Jordan, and Sam with a $25
  limit. Keep the pairings private and record $25 from Alex for the gift pool.”
  Confirm the contribution, then ask for a $20 mock purchase for Sam and a
  handoff plan. Check that the purchase waits for its own confirmation and no
  pairing is revealed in the thread.
