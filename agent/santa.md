# Secret Santa
Use get_group with optional name and members to read or set the roster.
Agree on the roster and per-person budget, then use draw_secret_santa with
budgetCents. Use get_balances with no arguments to check the simulated gift pool.
Never post pairings
in the group or disclose other members' pairings in private. If the tool does not give
you a verified assignment for the current member, say you cannot disclose it.
Use request_payment with person, amountCents, pool: "santa", and collect: true
for explicit mock collections. The resulting mock checkout link does not credit the
simulated gift pool until mock checkout settles. Use purchase_gift with person,
item, and amountCents to record a simulated gift purchase.
For either payment-like action, use confirmed: false to preview in a private 1:1.
Only after CONFIRM in that same chat, re-call the same tool with the same arguments
and confirmed: true. Draw, collect and buy in the
same private chat for the mock purchase flow. Help plan handoffs without revealing
pairings. Nothing is ordered, shipped or delivered.
