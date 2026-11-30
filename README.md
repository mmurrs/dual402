# dual402

dual402 is one Express integration for paid APIs that accepts both
[x402](https://x402.org) and [MPP](https://mpp.dev) payments. Add a price and
schema once, and the same middleware handles payment challenges, verification,
and discovery metadata for scanners, agent markets, and agent clients.

- One integration: support x402 and MPP clients without implementing both
  protocols yourself.
- Monetization: charge pay-per-request USDC without building a billing system.
- Discoverability: publish OpenAPI and `/.well-known/x402` from the same route
  definition.
- Express ergonomics: validate first, charge, then run the handler.

## Install

```bash
npm i dual402
```

Node 22 or newer is required. `express@^5` is a peer dependency; install it
separately when you are starting from an empty project.

## Quickstart: Monetize + Discover

The key helper is `paidRoute()`: it creates the payment middleware and the
discovery metadata together.

```js
import express from "express";
import { createDual402, dualDiscovery, paidRoute } from "dual402";

const app = express();
app.use(express.json());

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required env var: ${name}`);
  return value;
}

const facilitatorUrl = requiredEnv("X402_FACILITATOR_URL");
const cdpAuth =
  new URL(facilitatorUrl).host === "api.cdp.coinbase.com"
    ? {
        apiKeyId: requiredEnv("CDP_API_KEY_ID"),
        apiKeySecret: requiredEnv("CDP_API_KEY_SECRET"),
      }
    : undefined;

const dual = createDual402({
  mpp: {
    currency: requiredEnv("USDC_TEMPO"),
    recipient: requiredEnv("MPP_RECIPIENT"),
    secretKey: requiredEnv("MPP_SECRET_KEY"),
    // For deployment, also configure the shared replay store described below.
    testnet: process.env.MPP_TESTNET === "true",
  },
  x402: {
    payTo: requiredEnv("X402_PAYEE_ADDRESS"),
    network: requiredEnv("X402_NETWORK"),
    facilitatorUrl,
    ...(process.env.X402_ASSET && { asset: process.env.X402_ASSET }),
    ...(cdpAuth && { cdpAuth }),
  },
});

const quote = paidRoute(dual, {
  method: "get",
  path: "/quote",
  amount: "0.02",
  operationId: "getQuote",
  summary: "Get a quote",
  parameters: [
    { name: "symbol", in: "query", required: true, schema: { type: "string" } },
  ],
  responseSchema: {
    type: "object",
    properties: {
      symbol: { type: "string" },
      price: { type: "number" },
    },
    required: ["symbol", "price"],
  },
});

function validateQuote(req, res, next) {
  const symbol = String(req.query.symbol ?? "").trim();
  if (!symbol) return res.status(400).json({ error: "symbol is required" });
  req.symbol = symbol.toUpperCase();
  return next();
}

app.get(quote.path, validateQuote, quote.handler, (req, res) => {
  res.json({ symbol: req.symbol, price: 42 });
});

dualDiscovery(app, dual, {
  info: { title: "Quote API", description: "", version: "1.0.0" },
  serviceName: "Quote API",
  tags: ["finance", "quotes"],
  routes: [quote],
});
```

That is the collapsed flow: `/quote` is monetized, discoverable, and still just
an Express route. Invalid requests stay free, valid unpaid requests receive x402
and MPP payment options, and paid retries continue to the protected handler.

## Example

```bash
cp .env.example .env
npm run build
node --env-file=.env examples/minimal-api.js
```

```bash
curl -i "http://localhost:8080/quote?symbol=ETH"
curl    "http://localhost:8080/openapi.json"
curl    "http://localhost:8080/.well-known/x402"
```

## Config

Start from [.env.example](.env.example). The required values are:

- MPP: `MPP_SECRET_KEY`, `USDC_TEMPO`, `MPP_RECIPIENT`, `MPP_TESTNET`
- x402: `X402_PAYEE_ADDRESS`, `X402_NETWORK`, `X402_FACILITATOR_URL`
- recommended behind proxies: `BASE_URL`

For Base mainnet, use Coinbase's CDP facilitator and credentials:

```env
X402_NETWORK=eip155:8453
X402_FACILITATOR_URL=https://api.cdp.coinbase.com/platform/v2/x402
CDP_API_KEY_ID=...
CDP_API_KEY_SECRET=...
```

`createDual402()` fails fast for common money-routing mistakes, including Base
mainnet with the public Sepolia facilitator and CDP facilitator usage without
CDP credentials.

### Upgrading the MPP integration

This revision uses `mppx@0.22.2`. The local quickstart uses a process-local
replay store. In production and on hosted runtimes detected by mppx, configure
`mpp.store` before upgrading. Every replica must share the same atomic store
so a payment accepted by one instance is remembered by the others.

For a service using PostgreSQL, install `pg` in the host app and add the store
to its existing MPP configuration:

```js
import { Pool } from "pg";
import { Store } from "dual402";

const pool = new Pool({ connectionString: requiredEnv("DATABASE_URL") });
const mpp = { ...existingMppConfig, store: Store.postgres(pool) };
const dual = createDual402({ mpp, x402: existingX402Config });
```

The pool and `dual` instance live for the lifetime of the app. The configured
Tempo token is the one the client is offered. The environment example uses
pathUSD on Moderato testnet. [mppx storage adapters](https://github.com/wevm/mppx/blob/mppx%400.22.2/src/Store.ts)

### Reading an x402 receipt

The built-in USDC signing domain is `USDC` on Base Sepolia and `USD Coin`
on Base and Ethereum mainnet, each at version `2`. If your Sepolia app
explicitly set `extra.name` to `USD Coin`, remove that override for the built-in
asset. [Reference token domains](https://github.com/x402-foundation/x402/blob/315864c8cd84fe6a717b8ad062a941843a1c328a/typescript/packages/mechanisms/evm/src/defaultAssets.ts#L40-L67)

By default, the paid handler runs after settlement succeeds. Decode the
base64 JSON in `PAYMENT-RESPONSE` and read `success`, `transaction`, and
`network`. `txHash` remains an alias when a hash is present. A declined
settlement returns HTTP 402 with a failure receipt. For `settlement_pending`,
reconcile the returned transaction on its network before retrying. An
unusable facilitator response returns HTTP 502. With `waitForSettle: false`,
the handler proceeds after verification and the response carries no
settlement receipt. [x402 HTTP transport](https://github.com/x402-foundation/x402/blob/315864c8cd84fe6a717b8ad062a941843a1c328a/specs/transports-v2/http.md#settlement-response-delivery)

### Retry a paid lookup after a server error

If an x402 payment settles and your lookup then returns `5xx`, dual402 can let
the client run that lookup once more using the original payment. Opt in per
route with `retryOnFailure` and keep `waitForSettle: true` (the default).
Use it only for repeatable reads such as a bodyless `GET` or a JSON `POST`
parsed with `express.json()`. A retried handler runs again, so leave mutations
out.

```js
const quote = paidRoute(dual, {
  method: "get", path: "/quote", amount: "0.02",
  operationId: "getQuote", summary: "Public quote lookup",
  retryOnFailure: () => "public",
});
```

Use `"public"` only when everyone gets the same representation. For private
lookups, authenticate before the payment middleware and return a stable scope
from `retryOnFailure(req)` that identifies the caller, tenant, and any request
settings that change the response. All replicas must use the same
`mpp.secretKey` and share an explicitly configured atomic `mpp.store`. Use
a durable store in production so spent tokens stay spent after a restart. Configure
`BASE_URL` for the public origin when proxies use different backend hostnames.

`Payment-Retry-Token` is a dual402 extension. When a paid `5xx` carries this
header, the client can explicitly retry once within five minutes. Send the
original `Payment-Signature` together with the `PAYMENT-RESPONSE` receipt and
`Payment-Retry-Token` from the failed response. Use the same
origin, path, query, method, and scope. For a `POST`, preserve `Content-Type`
and the parsed JSON body, including key order.
Redemption works once across all replicas and returns the original
`PAYMENT-RESPONSE` receipt without settling again.

MPP requests, successful responses, `4xx` responses, and unknown settlement
outcomes do not receive tokens. An invalid, expired, or redeemed token cannot
start a new charge. Clients should never fall back to making a fresh payment
automatically.

For cross-origin browser clients, expose the token and receipt in CORS and
allow all three request headers on preflight. Each redemption writes one
expiring replay marker. If your database retains expired markers, prune them
as part of your existing replay-store maintenance.

## API

- `createDual402(config)` validates shared x402 and MPP configuration.
- `paidRoute(dual, options)` creates route middleware and discovery metadata.
  Set `bazaar.inputExample`, `bazaar.outputExample`, or `bazaar.bodyType` when
  you want Bazaar marketplace metadata to use real examples. dual402 can
  synthesize best-effort examples from simple request/response JSON Schemas, but
  marketplace-facing routes should pass explicit examples for complex schemas.
- `dualDiscovery(app, dual, config)` mounts `GET /openapi.json` and
  `GET /.well-known/x402`. Set `serviceName`, `tags`, and `iconUrl` to surface
  Bazaar-style identity metadata in the x402 `resource` object and discovery
  manifest. These fields are sanitized to the Bazaar service-metadata limits
  before they are sent to the x402 facilitator. Standard settlement `extensions`
  are included in the buyer receipt. Facilitator-only `EXTENSION-RESPONSES`
  diagnostics stay out of that receipt.
- `dual.charge({ amount, description?, waitForSettle?, retryOnFailure? })` is the lower-level
  middleware factory when you do not need discovery metadata.

For production integration details, hand the packaged agent guide to your
coding agent:

```text
Install dual402, read node_modules/dual402/AGENTS.md, and make my Express API
accept paid requests through both x402 and MPP with one middleware.
```

## Testing

```bash
npm test
```

## License

MIT
