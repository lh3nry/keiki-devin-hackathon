import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agents, hostedConfig } from "../agent/hosted.ts";
import { createToolServer } from "../backend/server.ts";
import { localScenarioTools } from "../backend/tools.ts";

test("hosted agents enable mention-only group chats and attach just their scenario tools", () => {
  const subsets = {
    fund: ["get_group", "get_balances", "get_fund_state", "create_contribution_link", "request_payment", "send_payout"],
    trip: ["get_group", "split_expense", "get_balances", "request_payment"],
    santa: ["get_group", "draw_secret_santa", "request_payment", "purchase_gift", "get_balances"],
  };
  for (const [scenario, names] of Object.entries(subsets)) {
    const config = hostedConfig(scenario, "https://tools.example.com");
    assert.equal(config.harness, "flue");
    assert.deepEqual(config.features, {
      groupChats: true,
      groupReplyMode: "mention",
      ...(scenario === "trip" ? { subagentMaxSteps: 12 } : {}),
    });
    assert.equal(config.maxSteps, scenario === "trip" ? 20 : undefined);
    assert.deepEqual(config.tools.map(({ name }) => name), names);
    assert.ok(config.tools.every((tool) => tool.webhookUrl === `https://tools.example.com/tools/${tool.name}`));
    assert.match(config.systemPrompt, /later message in the same\s+private chat/);
  }
});

test("the hosted scenario prompts name their assigned tools, not other scenarios' tools", () => {
  const knownTools = new Set([...Object.values(agents).flatMap(({ tools }) => tools), "record_contribution"]);
  for (const scenario of Object.keys(agents)) {
    const { name, tools } = agents[scenario];
    const { systemPrompt } = hostedConfig(scenario, "https://tools.example.com");
    const scenarioPrompt = systemPrompt.split(`# ${name}\n`)[1];
    for (const tool of knownTools) {
      assert.equal(new RegExp(`\\b${tool}\\b`).test(scenarioPrompt), tools.includes(tool), `${scenario}: ${tool}`);
    }
  }
});

test("hosted tools expose the PR #6 argument names and optional confirmation flags", () => {
  const contracts = {
    create_contribution_link: [["amount_cents"], []],
    request_payment: [["person", "amountCents"], ["pool", "collect", "confirmed"]],
    send_payout: [["person", "amount_cents"], ["confirmed"]],
    split_expense: [["description", "paidBy", "amountCents", "participants"], []],
    draw_secret_santa: [["budgetCents"], []],
    purchase_gift: [["person", "item", "amountCents"], ["confirmed"]],
  };
  for (const scenario of Object.keys(agents)) {
    for (const { name, inputSchema } of hostedConfig(scenario, "https://tools.example.com").tools) {
      if (!(name in contracts)) continue;
      const [required, optional] = contracts[name];
      assert.deepEqual(Object.keys(inputSchema.properties).sort(), [...required, ...optional].sort(), name);
      assert.deepEqual([...inputSchema.required].sort(), [...required].sort(), name);
    }
  }
});

test("checkout link creation waits for a private preview and does not record a payment", () => {
  const { systemPrompt } = hostedConfig("fund", "https://tools.example.com");
  assert.match(systemPrompt, /private 1:1, preview the exact USD\s+amount, the member as payer and the fund as recipient in text, then wait for\s+CONFIRM in a later message in that chat\. Only then call create_contribution_link\s+with the previewed amount_cents/);
  assert.match(systemPrompt, /no confirmed argument; do not call\s+it for a preview\. It returns a mock checkout link, not a recorded payment/);
});

test("hosted payment tools require private preview and identical arguments after confirmation", () => {
  for (const scenario of Object.keys(agents)) {
    const { systemPrompt } = hostedConfig(scenario, "https://tools.example.com");
    assert.match(systemPrompt, /call with confirmed: false and wait for a successful preview\. Show the\s+exact USD amount, payer, recipient/);
    assert.match(systemPrompt, /later message in the same\s+private chat can authorize re-calling the same tool with the same arguments except\s+for confirmed: true\. Do not preview again on the confirmation turn/);
  }
});

test("the hosted fund prompt confirms a pending payout without previewing it again", () => {
  const { systemPrompt } = hostedConfig("fund", "https://tools.example.com");
  assert.match(systemPrompt, /CONFIRM or YES for a pending\s+payout preview[^.]+send_payout[^.]+confirmed: true\. Do not preview again\./);
  assert.match(systemPrompt, /For a new payout[\s\S]+send_payout with confirmed: false/);
});

test("the hosted trip prompt reconciles transfers and requires a successful preview", () => {
  const { systemPrompt } = hostedConfig("trip", "https://tools.example.com");
  for (const name of [
    "search_flight", "trivago_accommodation_search", "trivago_accommodation_radius_search",
    "trivago_destination_price_trends", "search_experiences", "get_experience_details",
    "web_search", "scrape_page",
  ]) {
    assert.match(systemPrompt, new RegExp(`\\b${name}\\b`));
  }
  assert.match(systemPrompt, /Share provider links so members can book for themselves\.\s+Never book, reserve, buy tickets, or pay\./);
  assert.match(systemPrompt, /split_expense only\s+for an expense a member already paid/);
  assert.match(systemPrompt, /payer's total outgoing amount matches\s+what they owe and each recipient's total incoming amount matches what they're owed/);
  assert.match(systemPrompt, /ask for CONFIRM only after request_payment with confirmed: false\s+successfully returns a preview/);
  assert.match(systemPrompt, /If the tool is unavailable or the call fails, say\s+that the request was not recorded and do not ask for CONFIRM/);
});

test("the hosted trip prompt requires tool-backed writes and authoritative net balances", () => {
  const { systemPrompt } = hostedConfig("trip", "https://tools.example.com");
  assert.match(systemPrompt, /Before split_expense, if the roster is unknown or differs from\s+the requested roster, call get_group with the group name and members\. Proceed\s+only if the returned roster matches/);
  assert.match(systemPrompt, /Never say you recorded, split, requested, or paid anything unless the corresponding\s+tool call succeeded in this turn and its result confirms that action/);
  assert.match(systemPrompt, /If a needed\s+tool has not been called, call it first\. A preview is not a completed action/);
  assert.match(systemPrompt, /Report net balances only from the latest get_balances output:\s+use trip_net with amount_cents or tripNet with amountCents, whichever it returns/);
  assert.match(systemPrompt, /Convert each amount to USD by dividing by 100; a positive amount\s+means the person is owed, a negative amount means they owe, and zero means settled/);
  assert.match(systemPrompt, /Never recompute net balances by hand/);
});

test("the hosted trip prompt sends the exact expense in cents and leaves remainders to the backend", () => {
  const { systemPrompt } = hostedConfig("trip", "https://tools.example.com");
  assert.match(systemPrompt, /Set amountCents to the exact expense amount the user stated, converted to integer\s+cents \(\$1,140 becomes 114000\)/);
  assert.match(systemPrompt, /Never adjust the total to make the shares even;\s+the backend distributes any leftover cents/);
});

test("the hosted trip prompt requires USD quotes, matching hotel occupancy, and plain text", () => {
  const { systemPrompt } = hostedConfig("trip", "https://tools.example.com");
  assert.match(systemPrompt, /Pass currency: "USD" to\s+Kiwi's search_flight and Trivago's hotel searches/);
  assert.match(systemPrompt, /label it with that currency[\s\S]+never relabel it as USD/);
  assert.match(systemPrompt, /two guests per room, rounding up[\s\S]+matching room count[\s\S]+total for all rooms and nights/);
  assert.match(systemPrompt, /single-room or\s+nightly rate[\s\S]+full total is unverified/);
  assert.match(systemPrompt, /plain text only: no emojis or Markdown/);
});

test("the hosted trip prompt batches searches and preserves caveats in its reply", () => {
  const { systemPrompt } = hostedConfig("trip", "https://tools.example.com");
  assert.match(systemPrompt, /bundle the requested searches into one delegated\s+task/);
  assert.match(systemPrompt, /Carry every tool or worker caveat[\s\S]+including\s+unverified totals, currency and availability/);
  assert.match(systemPrompt, /Never present an unconfirmed price\s+as a firm total/);
  assert.match(systemPrompt, /A search for two rooms is not proof that a price covers both/);
});

test("the hosted trip prompt uses Kiwi's round-trip dates and quotes one exact itinerary", () => {
  const { systemPrompt } = hostedConfig("trip", "https://tools.example.com");
  assert.match(systemPrompt, /For round trips, pass both departureDate and returnDate to Kiwi's search_flight/);
  assert.match(systemPrompt, /Quote the round-trip fare only if the itinerary includes both legs/);
  assert.match(systemPrompt, /the round-trip fare is unverified and label any one-way fare as such/);
  assert.match(systemPrompt, /Take the price, currency, stops and bookingUrl from the same itinerary/);
  assert.match(systemPrompt, /Never\s+pair a fare with a different itinerary's link/);
});

test("the hosted trip prompt gives the worker valid Kiwi and Trivago argument shapes", () => {
  const { systemPrompt } = hostedConfig("trip", "https://tools.example.com");
  assert.match(systemPrompt, /Include the exact flight and hotel search arguments[\s\S]+in the worker request/);
  assert.match(systemPrompt, /full adult count as the integer adults/);
  assert.match(systemPrompt, /search_flight\(\{flyFrom: "BOS", flyTo: "ORD", departureDate: "05\/03\/2027",\s+returnDate: "08\/03\/2027", adults: 4, currency: "USD"\}\)/);
  assert.match(systemPrompt, /trivago_accommodation_search\(\{query: "Palmer House Hilton",\s+arrival: "2027-03-05", departure: "2027-03-08", adults: 4, rooms: 2, currency: "USD"\}\)/);
});

test("signed webhook payment needs verified private context and survives a backend restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mock-ledger-"));
  const secret = "local-test-secret";
  let server;
  async function stop() {
    if (server?.listening) {
      const closed = once(server, "close");
      server.close();
      await closed;
    }
  }
  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true });
  });
  async function start() {
    server = createToolServer(join(dir, "fund.sqlite"), { signingSecret: secret }, localScenarioTools.fund);
    await once(server.listen(0, "127.0.0.1"), "listening");
  }
  const payment = { person: "Alex", amountCents: 3000, pool: "fund" };
  const preview = { ...payment, confirmed: false };
  const confirm = { ...payment, confirmed: true };
  const first = { isDirect: true, messageId: "one", inboundText: "Record $30" };
  const second = { isDirect: true, messageId: "two", inboundText: "CONFIRM" };
  async function call(name, input, channel, { signed = true, phone = "test:dm", age = 0 } = {}) {
    const body = JSON.stringify({ input, context: { phone, channel } });
    const timestamp = String(Math.floor(Date.now() / 1000) - age);
    const digest = createHmac("sha256", secret).update(timestamp + "." + body).digest("hex");
    const response = await fetch(`http://127.0.0.1:${server.address().port}/tools/${name}`, {
      method: "POST", body,
      headers: signed ? { "X-Keiki-Timestamp": timestamp, "X-Keiki-Signature": `sha256=${digest}` } : {},
    });
    return [response.status, await response.json()];
  }

  await start();
  assert.equal((await call("record_contribution", preview, first, { signed: false }))[0], 401);
  assert.equal((await call("record_contribution", preview, first, { age: 301 }))[0], 401);
  assert.equal((await call("split_expense", {}, first))[0], 404);
  assert.equal((await call("get_group", {}, "slack"))[0], 200);
  for (const channel of [{ ...first, isDirect: false }, { ...first, isDirect: undefined }, "slack"]) {
    assert.match((await call("record_contribution", preview, channel))[1].error, /private 1:1/);
  }
  assert.equal((await call("record_contribution", preview, first))[1].status, "confirmation_required");
  await stop();
  await start();
  assert.match((await call("record_contribution", confirm, { ...second, isDirect: false }))[1].error, /private 1:1/);
  assert.match((await call("record_contribution", confirm, second, { phone: "test:other" }))[1].error, /preview/);
  assert.equal((await call("record_contribution", confirm, second))[1].status, "recorded");
  assert.match((await call("record_contribution", confirm, second))[1].error, /preview/);
  assert.equal((await call("record_contribution", preview, first))[1].status, "confirmation_required");
  assert.match((await call("record_contribution", confirm, second))[1].error, /preview/);
  assert.equal((await call("get_balances", {}, second))[1].balanceCents.fund, 3000);
});

test("legacy Keiki webhook mode requires the deployment API key", async (t) => {
  const server = createToolServer(":memory:", { apiKey: "test-key" }, localScenarioTools.fund);
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/tools/get_group`;
  const body = JSON.stringify({ input: {}, context: { phone: "test:group", channel: "slack" } });
  for (const [key, status] of [[undefined, 401], ["fake-key", 401], ["test-key", 200]]) {
    const headers = key ? { "X-Orchid-Api-Key": key } : {};
    const response = await fetch(url, { method: "POST", body, headers });
    assert.equal(response.status, status);
    await response.json();
  }
});

test("Secret Santa draw never returns the assignment list to the model", async () => {
  const { MockLedger } = await import("../backend/ledger.ts");
  const { tools } = await import("../backend/tools.ts");
  assert.deepEqual(tools.draw_secret_santa.run(new MockLedger(), { budgetCents: 4000 }, { direct: false }), {
    mock: true, budgetCents: 4000, participantCount: 4,
  });
});

test("Secret Santa's own tools can fund and purchase a mock gift after separate confirmations", async () => {
  const { MockLedger } = await import("../backend/ledger.ts");
  const { tools } = await import("../backend/tools.ts");
  const ledger = new MockLedger();
  const call = (name, input, id, reply = "CONFIRM", direct = true) => {
    assert.ok(agents.santa.tools.includes(name));
    return tools[name].run(ledger, input, { direct, id, reply });
  };
  call("draw_secret_santa", { budgetCents: 4000 }, "1");
  const collection = { person: "Alex", amountCents: 4000, pool: "santa", collect: true };
  const gift = { person: "Sam", amountCents: 4000, item: "Mug" };
  assert.equal(call("request_payment", { ...collection, confirmed: false }, "2").action.kind, "contribution");
  assert.throws(() => call("purchase_gift", { ...gift, confirmed: false }, "2"), /Not enough money/);
  assert.throws(() => call("request_payment", { ...collection, confirmed: true }, "3", "CONFIRM", false), /private 1:1/);
  assert.throws(() => call("request_payment", { ...collection, pool: "fund", confirmed: true }, "3"), /only available/);
  assert.throws(() => call("request_payment", { ...collection, collect: false, confirmed: true }, "3"), /exact action/);
  assert.equal(call("request_payment", { ...collection, confirmed: true }, "3").status, "recorded");
  assert.equal(call("purchase_gift", { ...gift, confirmed: false }, "4").status, "confirmation_required");
  assert.throws(() => call("purchase_gift", { ...gift, confirmed: true }, "4"), /separate confirmation/);
  assert.equal(call("purchase_gift", { ...gift, confirmed: true }, "5").status, "recorded");
});
