type JsonSchema = Record<string, unknown>;

interface ToolSpec {
  name: string;
  summary: string;
  description: string;
  /** Tool-specific input properties. */
  properties?: Record<string, JsonSchema>;
  required?: string[];
  /** Whether the tool acts for the person speaking, making `sender_id` required. */
  needsSender: boolean;
}

const SENDER_ID: JsonSchema = {
  type: "string",
  description:
    "Who is speaking right now: their phone number or handle if you can see it, otherwise their name exactly as shown in the chat. Use the same value for the same person every time. Never another member's.",
};

const TOOLS: ToolSpec[] = [
  {
    name: "create_contribution_link",
    summary: "Create a Stripe test-mode payment link for a contribution",
    description:
      "Returns `url`, a short payment link on the fund's own domain that opens Stripe test-mode Checkout for `amount_cents` (whole USD, at least $1). Usually the backend delivers the link to the payer's private chat itself and returns `sent_privately: true` with no url: then just say in the group that you sent it privately. If `url` is returned instead, send it exactly as returned by direct message to the payer only (send_direct_message), never in the group.",
    properties: {
      amount_cents: { type: "integer", minimum: 100, description: "Amount in US cents, e.g. 2000 for $20." },
    },
    required: ["amount_cents"],
    needsSender: true,
  },
  {
    name: "update_payment_method",
    summary: "Get a Stripe Customer Portal link to change the sender's card",
    description: "Returns a Stripe Customer Portal URL for the sender. Send it only by direct message.",
    needsSender: true,
  },
  {
    name: "list_pending_payments",
    summary: "List settled payments not yet invested",
    description: "Payments that have settled in Stripe but have not been minted and deposited into the vault yet.",
    needsSender: false,
  },
  {
    name: "allocate_pending_payments",
    summary: "Invest all settled payments",
    description:
      "Mints mock USDC 1:1 for every settled payment and deposits it into the FundVault, then returns the tx hash, explorer link, pool total and each member's balance.",
    needsSender: false,
  },
  {
    name: "get_fund_state",
    summary: "Pool size, members, weights and the sender's share",
    description:
      "Returns the pool total, every member's principal, yield, swap cost and weight, and the asking member's own entry. Set `harvest` to true before answering how much someone has earned.",
    properties: {
      harvest: { type: "boolean", description: "Book pending yield onchain first. Use true for earnings questions." },
    },
    needsSender: false,
  },
  {
    name: "harvest_yield",
    summary: "Book pending yield onchain",
    description: "Calls FundVault.harvest() and credits the yield to members. Returns the tx hash and the yield booked.",
    needsSender: false,
  },
  {
    name: "get_vault_state",
    summary: "Read the fund's vault positions, simulated APRs and weights",
    description:
      "Returns the FundVault total value and, per Yearn vault (USDC, USDT, USDS), its weight, value and simulated APR. APRs are simulated.",
    needsSender: false,
  },
  {
    name: "propose_reallocation",
    summary: "Propose new target weights for a group vote",
    description:
      "Creates a proposal to move the fund to new weights. `targets` maps USDC, USDT and USDS to basis points summing to 10000; the shift is capped per proposal. Only one proposal can be open at a time.",
    properties: {
      targets: {
        type: "object",
        description: "Target weight per token in basis points, summing to 10000, e.g. {\"USDC\":2000,\"USDT\":3000,\"USDS\":5000}.",
        properties: {
          USDC: { type: "integer", minimum: 0, maximum: 10000 },
          USDT: { type: "integer", minimum: 0, maximum: 10000 },
          USDS: { type: "integer", minimum: 0, maximum: 10000 },
        },
        required: ["USDC", "USDT", "USDS"],
        additionalProperties: false,
      },
      rationale: { type: "string", minLength: 3, description: "One sentence on why." },
      deadline_hours: { type: "number", exclusiveMinimum: 0, maximum: 168, description: "Voting window; defaults to 24." },
    },
    required: ["targets", "rationale"],
    needsSender: true,
  },
  {
    name: "record_vote",
    summary: "Record the sender's own vote on a proposal",
    description:
      "Records a yes/no vote for the member speaking, weighted by their balance. A member can only vote for themselves.",
    properties: {
      proposal_id: { type: "string", description: "Proposal id from propose_reallocation." },
      support: { type: "boolean", description: "true for yes, false for no." },
    },
    required: ["proposal_id", "support"],
    needsSender: true,
  },
  {
    name: "execute_reallocation",
    summary: "Apply a passed proposal onchain",
    description:
      "Sets the new weights and rebalances the FundVault. Only works for a proposal whose vote has passed. Requires approval.",
    properties: {
      proposal_id: { type: "string", description: "Id of the passed proposal." },
    },
    required: ["proposal_id"],
    needsSender: false,
  },
];

function operation(tool: ToolSpec) {
  const properties: Record<string, JsonSchema> = {
    ...(tool.properties ?? {}),
    sender_id: SENDER_ID,
  };
  const required = [...(tool.required ?? []), ...(tool.needsSender ? ["sender_id"] : [])];
  return {
    post: {
      operationId: tool.name,
      summary: tool.summary,
      description: tool.description,
      requestBody: {
        required: required.length > 0,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties,
              ...(required.length > 0 ? { required } : {}),
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": { description: "Result", content: { "application/json": { schema: { type: "object" } } } },
        "4XX": { description: "Rejected; the body's `error` says why", content: { "application/json": { schema: { type: "object" } } } },
      },
    },
  };
}

/** OpenAPI spec for importing the fund tools into Keiki ("import an API spec"). */
export function buildOpenApiSpec(publicBaseUrl: string) {
  return {
    openapi: "3.1.0",
    info: {
      title: "Group Fund tools",
      version: "0.2.0",
      description: "Tools for the group investment fund. Testnet only: mock USDC on Sepolia, simulated APYs.",
    },
    servers: [{ url: publicBaseUrl }],
    security: [{ keikiSecret: [] }],
    components: {
      securitySchemes: {
        keikiSecret: { type: "apiKey", in: "header", name: "x-keiki-secret" },
      },
    },
    paths: Object.fromEntries(TOOLS.map((t) => [`/tools/${t.name}`, operation(t)])),
  };
}
