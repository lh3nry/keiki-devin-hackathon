/**
 * OpenAPI spec for importing the fund tools into Keiki ("import an API spec").
 * Only read-only tools are listed while the Keiki request format is being verified.
 */
export function buildOpenApiSpec(publicBaseUrl: string) {
  return {
    openapi: "3.1.0",
    info: {
      title: "Group Fund tools",
      version: "0.1.0",
      description:
        "Tools for the group investment fund. Testnet only: mock USDC on Sepolia, simulated APYs.",
    },
    servers: [{ url: publicBaseUrl }],
    security: [{ keikiSecret: [] }],
    components: {
      securitySchemes: {
        keikiSecret: { type: "apiKey", in: "header", name: "x-keiki-secret" },
      },
    },
    paths: {
      "/tools/get_vault_state": {
        post: {
          operationId: "get_vault_state",
          summary: "Read the fund's vault positions, simulated APRs and weights",
          description:
            "Returns the FundVault total value and, per Yearn vault (USDC, USDT, USDS), its weight, value and simulated APR. Takes no arguments. APRs are simulated.",
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: { type: "object", properties: {}, additionalProperties: false },
              },
            },
          },
          responses: {
            "200": {
              description: "Vault state",
              content: { "application/json": { schema: { type: "object" } } },
            },
          },
        },
      },
    },
  };
}
