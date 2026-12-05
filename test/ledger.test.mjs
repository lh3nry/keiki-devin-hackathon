import assert from "node:assert/strict";
import test from "node:test";
import { MockLedger } from "../agent/lib/ledger.ts";
import recordContributionTool from "../agent/tools/record_contribution.ts";
import requestPaymentTool from "../agent/tools/request_payment.ts";
import sendPayoutTool from "../agent/tools/send_payout.ts";
import purchaseGiftTool from "../agent/tools/purchase_gift.ts";
import getBalancesTool from "../agent/tools/get_balances.ts";
import drawSecretSantaTool from "../agent/tools/draw_secret_santa.ts";

const eveContext = import.meta.resolve("eve/context");
const { ContextContainer, contextStorage } = await import(new URL("../../context/container.js", eveContext));
const { deserializeContext, serializeContext } = await import(new URL("../../context/serialize.js", eveContext));
const sessions = new Map();

function inSession(tool) {
  return {
    execute(input, ctx) {
      if (!sessions.has(ctx.session.id)) sessions.set(ctx.session.id, new ContextContainer());
      return contextStorage.run(sessions.get(ctx.session.id), () => tool.execute(input, ctx));
    },
  };
}

const recordContribution = inSession(recordContributionTool);
const requestPayment = inSession(requestPaymentTool);
const sendPayout = inSession(sendPayoutTool);
const purchaseGift = inSession(purchaseGiftTool);
const getBalances = inSession(getBalancesTool);
const drawSecretSanta = inSession(drawSecretSantaTool);

function context(id, turn, reply, role = "user") {
  return { session: { id, turn: { id: turn } }, messages: [{ role, content: reply }] };
}

test("a payment tool requires a preview and a new human reply for the exact action", () => {
  const input = { person: "Alex", amountCents: 3000, pool: "fund", confirmed: true };
  const first = context("fund", "1", "CONFIRM");
  const second = context("fund", "2", "[Message; message_id=abc]\n\nCONFIRM");
  assert.throws(() => recordContribution.execute(input, first), /preview/);
  assert.equal(recordContribution.execute({ ...input, confirmed: false }, first).status, "confirmation_required");
  assert.equal(getBalances.execute({}, first).balanceCents.fund, 0);
  assert.throws(() => recordContribution.execute(input, first), /separate confirmation/);
  assert.throws(() => recordContribution.execute(input, context("fund", "2", "CONFIRM", "assistant")), /confirmation/);
  assert.throws(() => recordContribution.execute({ ...input, amountCents: 9000 }, second), /exact action/);
  assert.throws(() => recordContribution.execute(input, context("another thread", "2", "CONFIRM")), /preview/);
  assert.equal(recordContribution.execute(input, second).status, "recorded");
  assert.throws(() => recordContribution.execute(input, second), /preview/);
  assert.equal(getBalances.execute({}, second).balanceCents.fund, 3000);

  const payout = { person: "Jordan", amountCents: 1000, confirmed: true };
  assert.equal(sendPayout.execute({ ...payout, confirmed: false }, second).status, "confirmation_required");
  assert.equal(getBalances.execute({}, second).balanceCents.fund, 3000);
  assert.equal(sendPayout.execute(payout, context("fund", "3", "Yes.")).status, "recorded");
  assert.equal(getBalances.execute({}, second).balanceCents.fund, 2000);
});

test("payment requests and gift purchases wait for confirmation and use the Santa pool", () => {
  const start = context("santa", "1", "Draw and request the money");
  const confirmRequest = context("santa", "2", "CONFIRM");
  const confirmContribution = context("santa", "3", "CONFIRM");
  const confirmGift = context("santa", "4", "CONFIRM");
  const contribution = { person: "Alex", amountCents: 2500, pool: "santa" };
  const gift = { person: "Sam", amountCents: 2000, item: "mug" };
  drawSecretSanta.execute({ budgetCents: 2500 }, start);
  assert.equal(requestPayment.execute({ ...contribution, confirmed: false }, start).status, "confirmation_required");
  assert.equal(requestPayment.execute({ ...contribution, confirmed: true }, confirmRequest).status, "recorded");
  assert.equal(getBalances.execute({}, start).balanceCents.santa, 0);
  assert.equal(recordContribution.execute({ ...contribution, confirmed: false }, confirmRequest).status, "confirmation_required");
  assert.equal(recordContribution.execute({ ...contribution, confirmed: true }, confirmContribution).status, "recorded");
  assert.equal(purchaseGift.execute({ ...gift, confirmed: false }, confirmContribution).status, "confirmation_required");
  assert.equal(getBalances.execute({}, start).balanceCents.santa, 2500);
  assert.throws(() => purchaseGift.execute({ ...gift, item: "book", confirmed: true }, confirmGift), /exact action/);
  assert.equal(purchaseGift.execute({ ...gift, confirmed: true }, confirmGift).status, "recorded");
  assert.deepEqual(getBalances.execute({}, start).balanceCents, { fund: 0, santa: 500 });
  assert.throws(() => purchaseGift.execute({ ...gift, confirmed: false }, confirmGift), /budget/);
});

test("a pending payment can be confirmed after Eve restores the session checkpoint", async () => {
  const session = "checkpointed";
  const payment = { person: "Alex", amountCents: 3000, pool: "fund" };
  const first = context(session, "1", "Record $30");
  const second = context(session, "2", "CONFIRM");
  assert.equal(recordContribution.execute({ ...payment, confirmed: false }, first).status, "confirmation_required");

  const checkpoint = JSON.stringify(serializeContext(sessions.get(session)));
  sessions.set(session, await deserializeContext(JSON.parse(checkpoint)));

  assert.equal(recordContribution.execute({ ...payment, confirmed: true }, second).status, "recorded");
  assert.equal(getBalances.execute({}, second).balanceCents.fund, 3000);
});

test("a roster supplied after checking the demo group replaces only an unused roster", () => {
  const ledger = new MockLedger();
  assert.equal(ledger.getGroup().name, "Demo Group");
  ledger.getBalances();
  assert.deepEqual(ledger.getGroup("Trip", ["Mina", "Ivo"]).members, ["Mina", "Ivo"]);
  const split = ledger.splitExpense("Cabin", "Mina", 1200, ["Mina", "Ivo"]);
  assert.deepEqual(split.shares.map(({ person }) => person), ["Mina", "Ivo"]);
  assert.deepEqual(ledger.getGroup("Other", ["Alex", "Sam"]).members, ["Mina", "Ivo"]);

  const usedDemo = new MockLedger();
  usedDemo.splitExpense("Cabin", "Alex", 1200, ["Alex", "Sam"]);
  assert.deepEqual(usedDemo.getGroup("Trip", ["Mina", "Ivo"]).members, ["Alex", "Jordan", "Sam", "Taylor"]);
});

test("trip splits preserve the total in cents and compute net balances without moving cash", () => {
  const ledger = new MockLedger();
  ledger.getGroup("Trip", ["Alex", "Jordan", "Sam"]);
  const split = ledger.splitExpense("Cabin", "Alex", 10000, ["Alex", "Jordan", "Sam"]);
  assert.deepEqual(split.shares.map(({ amountCents }) => amountCents), [3334, 3333, 3333]);
  assert.deepEqual(ledger.getBalances().tripNet.map(({ amountCents }) => amountCents), [6666, -3333, -3333]);
  assert.deepEqual(ledger.getBalances().balanceCents, { fund: 0, santa: 0 });
  assert.throws(() => ledger.splitExpense("Cabin", "Alex", 2, ["Sam", "sam"]), /distinct/);
});

test("Secret Santa assigns every person exactly once with no self-assignment", () => {
  const ledger = new MockLedger();
  const { members } = ledger.getGroup();
  const draw = ledger.drawSecretSanta(2000);
  assert.deepEqual(draw.assignments.map(({ giver }) => giver), members);
  assert.deepEqual(draw.assignments.map(({ recipient }) => recipient).sort(), members);
  assert.ok(draw.assignments.every(({ giver, recipient }) => giver !== recipient));
  assert.deepEqual(ledger.drawSecretSanta(2000), draw);
  assert.throws(() => ledger.drawSecretSanta(2200), /already has a draw/);
});
