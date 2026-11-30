import crypto from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import express from "express";

import {
  Store,
  createDual402,
  dualDiscovery,
  paidRoute,
} from "../dist/express.js";

const VALID_CONFIG = {
  mpp: {
    store: Store.memory(),
    currency: "0x20c0000000000000000000000000000000000000",
    recipient: "0x000000000000000000000000000000000000dEaD",
    secretKey: "a".repeat(64),
    testnet: true,
  },
  x402: {
    payTo: "0x000000000000000000000000000000000000dEaD",
    network: "eip155:84532",
    facilitatorUrl: "https://x402.org/facilitator",
  },
};

function makePaymentSignature({
  amount = "20000",
  payTo = VALID_CONFIG.x402.payTo,
  network = VALID_CONFIG.x402.network,
  asset = "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  includeAmount = true,
  includePayee = true,
} = {}) {
  const authorization = {
    from: "0x1111111111111111111111111111111111111111",
    nonce: "0x1234",
    validAfter: "1",
    validBefore: "9999999999",
  };
  if (includePayee) authorization.to = payTo;
  if (includeAmount) authorization.value = amount;

  return Buffer.from(
    JSON.stringify({
      x402Version: 2,
      accepted: {
        scheme: "exact",
        network,
        amount,
        asset,
        payTo,
        maxTimeoutSeconds: 300,
        extra: { name: network === "eip155:84532" ? "USDC" : "USD Coin", version: "2" },
      },
      payload: {
        authorization,
        signature: "0xdeadbeef",
      },
    }),
  ).toString("base64");
}

function makeApp() {
  return {
    routes: new Map(),
    get(path, handler) {
      this.routes.set(path, handler);
      return this;
    },
  };
}

function makeRes() {
  const headers = {};
  return {
    headers,
    headersSent: false,
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(name, value) {
      headers[name] = value;
    },
    getHeader(name) {
      return headers[name];
    },
    set(name, value) {
      this.setHeader(name, value);
      return this;
    },
    header(name, value) {
      this.setHeader(name, value);
      return this;
    },
    append(name, value) {
      this.setHeader(name, value);
      return this;
    },
    json(body) {
      this.body = body;
      this.headersSent = true;
      return this;
    },
    send(body) {
      this.body = body;
      this.headersSent = true;
      return this;
    },
    end(body) {
      this.body = body;
      this.headersSent = true;
      return this;
    },
  };
}

function makeReq({
  method = "GET",
  path = "/demo",
  originalUrl = path,
  headers = {},
  host = "internal.test",
  protocol = "https",
} = {}) {
  return {
    method,
    path,
    url: originalUrl,
    originalUrl,
    headers,
    protocol,
    get(name) {
      return name.toLowerCase() === "host" ? host : undefined;
    },
  };
}

async function runHandler(handler, req, res) {
  let nextCalled = false;
  let nextArg;
  await Promise.race([
    Promise.resolve(
      handler(req, res, (arg) => {
        nextCalled = true;
        nextArg = arg;
      }),
    ),
    new Promise((resolve) => setTimeout(resolve, 30)),
  ]);
  await new Promise((resolve) => setImmediate(resolve));
  return { nextCalled, nextArg };
}

function headerValue(headers, name) {
  const lower = name.toLowerCase();
  const match = Object.entries(headers).find(([key]) => key.toLowerCase() === lower);
  return match?.[1];
}

function decodeBase64Json(value) {
  return JSON.parse(Buffer.from(value, "base64").toString("utf-8"));
}

function assertBazaarExtensionMatchesSchema(extension) {
  assert.ok(extension?.info, "Bazaar extension must include info");
  assert.ok(extension?.schema, "Bazaar extension must include schema");
  assert.equal(
    extension.schema.$schema,
    "https://json-schema.org/draft/2020-12/schema",
  );
  const errors = validateAgainstSchema(extension.info, extension.schema);
  assert.deepEqual(errors, [], `Bazaar extension did not match emitted schema: ${errors.join("; ")}`);
}

function validateAgainstSchema(value, schema, path = "$") {
  if (!schema || typeof schema !== "object") return [];
  const errors = [];

  if ("const" in schema && !Object.is(value, schema.const)) {
    errors.push(`${path} must equal ${JSON.stringify(schema.const)}`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => Object.is(item, value))) {
    errors.push(`${path} must be one of ${JSON.stringify(schema.enum)}`);
  }
  if (schema.type && !matchesJsonSchemaType(value, schema.type)) {
    errors.push(`${path} must be ${JSON.stringify(schema.type)}`);
  }

  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if ((type === "object" || schema.properties) && value && typeof value === "object" && !Array.isArray(value)) {
    const properties = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
    for (const key of schema.required ?? []) {
      if (!(key in value)) errors.push(`${path}.${key} is required`);
    }
    for (const [key, childSchema] of Object.entries(properties)) {
      if (key in value) {
        errors.push(...validateAgainstSchema(value[key], childSchema, `${path}.${key}`));
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in properties)) errors.push(`${path}.${key} is not allowed`);
      }
    }
  }

  if (Array.isArray(value) && schema.items) {
    value.forEach((item, index) => {
      errors.push(...validateAgainstSchema(item, schema.items, `${path}[${index}]`));
    });
  }

  return errors;
}

function matchesJsonSchemaType(value, type) {
  if (Array.isArray(type)) return type.some((entry) => matchesJsonSchemaType(value, entry));
  if (type === "null") return value === null;
  if (type === "array") return Array.isArray(value);
  if (type === "object") return !!value && typeof value === "object" && !Array.isArray(value);
  if (type === "integer") return Number.isInteger(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  return typeof value === type;
}

function fakeFetchResponse({ ok, status = ok ? 200 : 500, json, text = "", headers = {} }) {
  return {
    ok,
    status,
    headers: new Headers(headers),
    async json() {
      return json;
    },
    async text() {
      return text;
    },
  };
}

function listen(app) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", (error) => {
      if (error) reject(error);
      else resolve(server);
    });
    server.on("error", reject);
  });
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    try {
      server.close((error) => {
        if (error?.code === "ERR_SERVER_NOT_RUNNING") resolve();
        else if (error) reject(error);
        else resolve();
      });
    } catch (error) {
      if (error?.code === "ERR_SERVER_NOT_RUNNING") resolve();
      else reject(error);
    }
  });
}

test("createDual402 validates required config", () => {
  assert.throws(
    () => createDual402({ mpp: {}, x402: {} }),
    /missing required config/,
  );
  assert.throws(
    () =>
      createDual402({
        ...VALID_CONFIG,
        x402: { ...VALID_CONFIG.x402, facilitatorUrl: "not-a-url" },
      }),
    /facilitatorUrl must be an absolute http\(s\) URL/,
  );
  assert.throws(
    () =>
      createDual402({
        ...VALID_CONFIG,
        mpp: { ...VALID_CONFIG.mpp, secretKey: "short" },
      }),
    /secretKey must be at least 32 characters/,
  );
  assert.throws(
    () =>
      createDual402({
        ...VALID_CONFIG,
        x402: { ...VALID_CONFIG.x402, payTo: "not-an-address" },
      }),
    /x402\.payTo must be an EVM address/,
  );
  assert.throws(
    () =>
      createDual402({
        ...VALID_CONFIG,
        x402: {
          ...VALID_CONFIG.x402,
          facilitatorUrl: "https://api.cdp.coinbase.com/platform/v2/x402",
          network: "eip155:8453",
        },
      }),
    /cdpAuth is required/,
  );
  assert.throws(
    () =>
      createDual402({
        ...VALID_CONFIG,
        x402: {
          ...VALID_CONFIG.x402,
          network: "eip155:8453",
          facilitatorUrl: "https://x402.org/facilitator",
        },
      }),
    /Base mainnet.*CDP/,
  );
});

test("charge validates header-safe descriptions", () => {
  const dual = createDual402(VALID_CONFIG);

  assert.throws(
    () => dual.charge({ amount: "0.02", description: "Bad — dash" }),
    /printable ASCII only/,
  );
  assert.throws(
    () => dual.charge({ amount: "0.02", description: "bad\r\nHeader: value" }),
    /printable ASCII only/,
  );
});

test("dualDiscovery keeps route metadata isolated when one handler is reused", async () => {
  const app = makeApp();
  const dual = createDual402(VALID_CONFIG);
  const sharedCharge = dual.charge({ amount: "0.02", description: "Shared route" });

  dualDiscovery(app, dual, {
    info: { title: "Test", description: "Test", version: "1.0.0" },
    tags: ["shared"],
    routes: [
      {
        method: "get",
        path: "/one",
        handler: sharedCharge,
        operationId: "routeOne",
        summary: "Route one",
        tags: ["one"],
        parameters: [
          { name: "foo", in: "query", required: true, schema: { type: "string" } },
        ],
      },
      {
        method: "get",
        path: "/two",
        handler: sharedCharge,
        operationId: "routeTwo",
        summary: "Route two",
        tags: ["two"],
        parameters: [
          { name: "bar", in: "query", required: true, schema: { type: "number" } },
        ],
      },
    ],
  });

  const openapiRes = makeRes();
  await app.routes.get("/openapi.json")(makeReq(), openapiRes);
  assert.ok(openapiRes.body.paths["/one"].get);

  const previousBaseUrl = process.env.BASE_URL;
  process.env.BASE_URL = "https://public.example";
  try {
    const resOne = makeRes();
    await runHandler(
      sharedCharge,
      makeReq({ path: "/one", originalUrl: "/one?foo=abc" }),
      resOne,
    );
    assert.equal(resOne.statusCode, 402);
    const paymentRequiredOne = decodeBase64Json(
      headerValue(resOne.headers, "payment-required"),
    );
    assert.equal(paymentRequiredOne.accepts[0].resource, "https://public.example/one");
    assert.deepEqual(paymentRequiredOne.resource.tags, ["shared", "one"]);
    assert.ok(
      paymentRequiredOne.extensions.bazaar.schema.properties.input.properties.queryParams.properties.foo,
    );
    assert.equal(
      paymentRequiredOne.extensions.bazaar.schema.properties.input.properties.queryParams.properties.bar,
      undefined,
    );

    const resTwo = makeRes();
    await runHandler(
      sharedCharge,
      makeReq({ path: "/two", originalUrl: "/two?bar=2" }),
      resTwo,
    );
    assert.equal(resTwo.statusCode, 402);
    const paymentRequiredTwo = decodeBase64Json(
      headerValue(resTwo.headers, "payment-required"),
    );
    assert.equal(paymentRequiredTwo.accepts[0].resource, "https://public.example/two");
    assert.deepEqual(paymentRequiredTwo.resource.tags, ["shared", "two"]);
    assert.ok(
      paymentRequiredTwo.extensions.bazaar.schema.properties.input.properties.queryParams.properties.bar,
    );
    assert.equal(
      paymentRequiredTwo.extensions.bazaar.schema.properties.input.properties.queryParams.properties.foo,
      undefined,
    );
  } finally {
    if (previousBaseUrl === undefined) delete process.env.BASE_URL;
    else process.env.BASE_URL = previousBaseUrl;
  }
});

test("dualDiscovery normalizes uppercase OpenAPI method keys", async () => {
  const app = makeApp();
  const dual = createDual402(VALID_CONFIG);
  const charge = dual.charge({ amount: "0.02" });

  dualDiscovery(app, dual, {
    routes: [
      {
        method: "GET",
        path: "/caps",
        handler: charge,
        operationId: "routeCaps",
        summary: "Route caps",
      },
    ],
  });

  const res = makeRes();
  await app.routes.get("/openapi.json")(makeReq(), res);
  assert.ok(res.body.paths["/caps"].get);
  assert.equal(res.body.paths["/caps"].GET, undefined);
});

test("paidRoute defines payment middleware and discovery metadata together", async () => {
  const app = makeApp();
  const dual = createDual402(VALID_CONFIG);
  const route = paidRoute(dual, {
    method: "GET",
    path: "/quote",
    amount: "0.02",
    paymentDescription: "Quote lookup",
    operationId: "getQuote",
    summary: "Get quote",
    parameters: [
      { name: "symbol", in: "query", required: true, schema: { type: "string" } },
    ],
    responseSchema: {
      type: "object",
      properties: { price: { type: "number" } },
      required: ["price"],
    },
  });

  assert.equal(route.handler._dualAmount, "0.02");
  assert.equal(route.handler._dualDescription, "Quote lookup");

  dualDiscovery(app, dual, { routes: [route] });

  const openapiRes = makeRes();
  await app.routes.get("/openapi.json")(makeReq(), openapiRes);
  const operation = openapiRes.body.paths["/quote"].get;
  assert.equal(operation.operationId, "getQuote");
  assert.deepEqual(operation["x-payment-info"].offers, [
    {
      amount: "20000",
      currency: VALID_CONFIG.mpp.currency,
      description: "Quote lookup",
      intent: "charge",
      method: "tempo",
    },
    {
      amount: "20000",
      currency: dual._x402Asset,
      description: "Quote lookup",
      intent: "charge",
      method: "x402",
      network: VALID_CONFIG.x402.network,
      payTo: VALID_CONFIG.x402.payTo,
      scheme: "exact",
    },
  ]);
  assert.equal(operation.parameters[0].name, "symbol");
});

test("dualDiscovery publishes Bazaar-style x402 resource metadata", async () => {
  const app = makeApp();
  const dual = createDual402(VALID_CONFIG);
  const route = paidRoute(dual, {
    method: "GET",
    path: "/quote",
    amount: "0.02",
    paymentDescription: "Quote lookup",
    operationId: "getQuote",
    summary: "Get quote",
    description: "Fetch a paid market quote.",
    tags: ["quotes"],
    parameters: [
      {
        name: "symbol",
        in: "query",
        required: true,
        schema: { type: "string" },
        description: "Ticker symbol",
      },
    ],
    responseSchema: {
      type: "object",
      properties: { price: { type: "number" } },
      required: ["price"],
    },
  });

  dualDiscovery(app, dual, {
    info: {
      title: "Quote API",
      description: "Paid quote endpoints",
      version: "1.0.0",
    },
    serviceName: "Quote API",
    tags: ["finance", "quotes"],
    iconUrl: "https://api.example/icon.png",
    routes: [route],
  });

  const discoveryRes = makeRes();
  await app.routes.get("/.well-known/x402")(
    makeReq({ host: "api.example", protocol: "https" }),
    discoveryRes,
  );

  assert.equal(discoveryRes.body.x402Version, 2);
  assert.equal(discoveryRes.body.payTo, VALID_CONFIG.x402.payTo);
  assert.deepEqual(discoveryRes.body.pagination, { limit: 1, offset: 0, total: 1 });

  const [resource] = discoveryRes.body.resources;
  assert.equal(resource.resource, "https://api.example/quote");
  assert.equal(resource.description, "Fetch a paid market quote.");
  assert.equal(resource.type, "http");
  assert.equal(resource.x402Version, 2);
  assert.equal(resource.serviceName, "Quote API");
  assert.deepEqual(resource.tags, ["finance", "quotes"]);
  assert.equal(resource.iconUrl, "https://api.example/icon.png");
  assert.match(resource.lastUpdated, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(resource.accepts, [
    {
      scheme: "exact",
      network: VALID_CONFIG.x402.network,
      amount: "20000",
      asset: dual._x402Asset,
      payTo: VALID_CONFIG.x402.payTo,
      maxTimeoutSeconds: 300,
      extra: { name: "USDC", version: "2" },
      resource: "https://api.example/quote",
      description: "Fetch a paid market quote.",
    },
  ]);
  assert.equal(resource.extensions.bazaar.info.input.method, "GET");
  assert.deepEqual(resource.extensions.bazaar.schema.properties.input.required, [
    "type",
    "method",
  ]);
  assert.deepEqual(
    resource.extensions.bazaar.schema.properties.input.properties.method.enum,
    ["GET"],
  );
  assert.deepEqual(resource.extensions.bazaar.info.input.queryParams, {
    symbol: "x",
  });
  assert.deepEqual(resource.extensions.bazaar.info.output.example, {
    price: 0,
  });
  assertBazaarExtensionMatchesSchema(resource.extensions.bazaar);
  assert.ok(
    resource.extensions.bazaar.schema.properties.input.properties.queryParams.properties.symbol,
  );

  const openapiRes = makeRes();
  await app.routes.get("/openapi.json")(
    makeReq({ host: "api.example", protocol: "https" }),
    openapiRes,
  );
  assert.deepEqual(openapiRes.body["x-service-info"], {
    serviceName: "Quote API",
    tags: ["finance", "quotes"],
    iconUrl: "https://api.example/icon.png",
  });

  const challengeRes = makeRes();
  await runHandler(
    route.handler,
    makeReq({ path: "/quote", originalUrl: "/quote?symbol=ETH", host: "api.example" }),
    challengeRes,
  );
  const paymentRequired = decodeBase64Json(
    headerValue(challengeRes.headers, "payment-required"),
  );
  assert.equal(paymentRequired.resource.serviceName, "Quote API");
  assert.deepEqual(paymentRequired.resource.tags, ["finance", "quotes"]);
  assert.equal(paymentRequired.resource.iconUrl, "https://api.example/icon.png");
  assertBazaarExtensionMatchesSchema(paymentRequired.extensions.bazaar);
});

test("Bazaar metadata includes canonical POST examples and sanitized service fields", async () => {
  const app = makeApp();
  const dual = createDual402(VALID_CONFIG);
  const route = paidRoute(dual, {
    method: "POST",
    path: "/lookup",
    amount: "0.02",
    operationId: "lookupTransit",
    summary: "Lookup transit",
    requestBodySchema: {
      type: "object",
      properties: {
        lat: { type: "number", minimum: -90 },
        lng: { type: "number", minimum: -180 },
      },
      required: ["lat", "lng"],
      additionalProperties: false,
    },
    responseSchema: {
      type: "object",
      properties: {
        results: { type: "array", items: { type: "object" } },
      },
      required: ["results"],
    },
    bazaar: {
      inputExample: { lat: 40.758, lng: -73.9855 },
      outputExample: { results: [] },
      bodyType: "json",
    },
  });

  dualDiscovery(app, dual, {
    serviceName: "Transit API",
    tags: ["nyc", "NYC", "transit", "mta", "bus", "bike", "bad tag"],
    iconUrl: "http://localhost/icon.svg",
    routes: [route],
  });

  const res = makeRes();
  await runHandler(
    route.handler,
    makeReq({ method: "GET", path: "/lookup", originalUrl: "/lookup?probe=1" }),
    res,
  );

  const paymentRequired = decodeBase64Json(
    headerValue(res.headers, "payment-required"),
  );
  const extension = paymentRequired.extensions.bazaar;

  assert.equal(extension.info.input.method, "POST");
  assert.equal(extension.info.input.bodyType, "json");
  assert.deepEqual(extension.info.input.body, { lat: 40.758, lng: -73.9855 });
  assert.equal(extension.info.input.queryParams, undefined);
  assert.deepEqual(extension.info.output.example, { results: [] });
  assert.deepEqual(extension.schema.properties.input.required, [
    "type",
    "method",
    "bodyType",
    "body",
  ]);
  assert.deepEqual(extension.schema.properties.input.properties.method.enum, ["POST"]);
  assertBazaarExtensionMatchesSchema(extension);

  assert.equal(paymentRequired.resource.serviceName, "Transit API");
  assert.deepEqual(paymentRequired.resource.tags, [
    "nyc",
    "transit",
    "mta",
    "bus",
    "bike",
  ]);
  assert.equal(paymentRequired.resource.iconUrl, undefined);

  const discoveryRes = makeRes();
  await app.routes.get("/.well-known/x402")(
    makeReq({ host: "api.example", protocol: "https" }),
    discoveryRes,
  );
  const [resource] = discoveryRes.body.resources;
  assert.equal(resource.resource, "https://api.example/lookup");
  assert.deepEqual(resource.tags, ["nyc", "transit", "mta", "bus", "bike"]);
  assert.equal(resource.iconUrl, undefined);
  assertBazaarExtensionMatchesSchema(resource.extensions.bazaar);
});

test("dualDiscovery rejects discovery metadata that would be ambiguous", () => {
  const app = makeApp();
  const dual = createDual402(VALID_CONFIG);
  const charge = dual.charge({ amount: "0.02" });
  const baseRoute = {
    method: "get",
    path: "/quote",
    handler: charge,
    operationId: "getQuote",
    summary: "Get quote",
  };

  assert.throws(
    () => dualDiscovery(app, dual, { routes: [{ ...baseRoute, path: "quote" }] }),
    /absolute path/,
  );
  assert.throws(
    () => dualDiscovery(app, dual, { routes: [{ ...baseRoute, method: "bad method" }] }),
    /invalid HTTP method/,
  );
  assert.throws(
    () => dualDiscovery(app, dual, { routes: [{ ...baseRoute, method: "OPTIONS" }] }),
    /invalid HTTP method/,
  );
  assert.throws(
    () => dualDiscovery(app, dual, { routes: [{ ...baseRoute, operationId: "" }] }),
    /operationId/,
  );
  assert.throws(
    () => dualDiscovery(app, dual, { routes: [{ ...baseRoute, summary: "" }] }),
    /summary/,
  );
  assert.throws(
    () => dualDiscovery(app, dual, { routes: [baseRoute, { ...baseRoute }] }),
    /duplicate route GET \/quote/,
  );
  assert.throws(
    () =>
      dualDiscovery(app, dual, {
        routes: [baseRoute, { ...baseRoute, path: "/other" }],
      }),
    /duplicate operationId "getQuote"/,
  );
});

test("verified x402 requests use CDP body shape without implicit Bazaar discovery", async () => {
  const { privateKey } = crypto.generateKeyPairSync("ed25519");
  const apiKeySecret = privateKey
    .export({ format: "pem", type: "pkcs8" })
    .toString();

  const dual = createDual402({
    ...VALID_CONFIG,
    x402: {
      ...VALID_CONFIG.x402,
      network: "eip155:8453",
      facilitatorUrl: "https://api.cdp.coinbase.com/platform/v2/x402",
      cdpAuth: {
        apiKeyId: "test-key-id",
        apiKeySecret,
      },
    },
  });

  const handler = dual.charge({
    amount: "0.02",
    description: "Paid route",
    waitForSettle: true,
  });

  const paymentSignature = Buffer.from(
    JSON.stringify({
      x402Version: 2,
      accepted: {
        scheme: "exact",
        network: "eip155:8453",
        amount: "20000",
        asset: dual._x402Asset,
        payTo: VALID_CONFIG.x402.payTo,
        maxTimeoutSeconds: 300,
        extra: { name: "USD Coin", version: "2" },
      },
      payload: {
        authorization: {
          from: "0x1111111111111111111111111111111111111111",
          to: VALID_CONFIG.x402.payTo,
          value: "20000",
          nonce: "0x1234",
          validAfter: "1",
          validBefore: "9999999999",
        },
        signature: "0xdeadbeef",
      },
      resource: {
        url: "https://attacker.example/not-paid",
        description: "attacker controlled",
        mimeType: "text/plain",
        serviceName: "Wrong Service",
        tags: ["wrong"],
        iconUrl: "https://attacker.example/icon.svg",
      },
      extensions: {
        bazaar: {
          info: {
            input: { type: "http", method: "GET", queryParams: { fake: "yes" } },
          },
          schema: { type: "object" },
        },
      },
    }),
  ).toString("base64");

  const calls = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    calls.push({
      url,
      headers: init?.headers,
      body: init?.body ? JSON.parse(init.body) : undefined,
    });

    if (String(url).endsWith("/verify")) {
      return fakeFetchResponse({
        ok: true,
        json: { isValid: true },
      });
    }

    return fakeFetchResponse({
      ok: true,
      json: {
        success: true,
        transaction: `0x${"a".repeat(64)}`,
      },
    });
  };

  try {
    const res = makeRes();
    const outcome = await runHandler(
      handler,
      makeReq({
        path: "/paid",
        originalUrl: "/paid",
        headers: { "payment-signature": paymentSignature },
        host: "public.example",
      }),
      res,
    );

    assert.equal(outcome.nextCalled, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, "https://api.cdp.coinbase.com/platform/v2/x402/verify");
    assert.equal(calls[1].url, "https://api.cdp.coinbase.com/platform/v2/x402/settle");
    assert.ok(String(calls[0].headers.Authorization).startsWith("Bearer "));

    assert.equal(calls[0].body.x402Version, 2);
    assert.equal(calls[0].body.paymentRequirements.amount, "20000");
    assert.equal(calls[0].body.paymentRequirements.extra.name, "USD Coin");
    assert.deepEqual(calls[0].body.paymentPayload.resource, {
      url: "https://public.example/paid",
      description: "Paid route",
      mimeType: "application/json",
    });
    assert.equal(calls[0].body.paymentPayload.extensions, undefined);
    assert.deepEqual(calls[1].body.paymentPayload.resource, {
      url: "https://public.example/paid",
      description: "Paid route",
      mimeType: "application/json",
    });
    assert.equal(calls[1].body.paymentPayload.extensions, undefined);
    assert.equal(calls[0].body.paymentRequirements.resource, undefined);
    assert.equal(calls[0].body.paymentPayload.accepted.resource, undefined);

    const receipt = decodeBase64Json(headerValue(res.headers, "payment-response"));
    assert.equal(receipt.success, true);
    assert.equal(receipt.network, "eip155:8453");
    assert.equal(receipt.txHash, `0x${"a".repeat(64)}`);
    assert.equal(receipt.transaction, receipt.txHash);
  } finally {
    global.fetch = originalFetch;
  }
});

test("Express app performs full unpaid challenge then x402 paid retry flow", async (t) => {
  const app = express();
  const dual = createDual402(VALID_CONFIG);
  const charge = dual.charge({ amount: "0.02", description: "Protected data" });

  dualDiscovery(app, dual, {
    info: { title: "E2E Test API", description: "Integration coverage", version: "1.0.0" },
    serviceName: "E2E Test API",
    tags: ["integration"],
    iconUrl: "https://example.com/icon.png",
    routes: [
      {
        method: "GET",
        path: "/protected",
        handler: charge,
        operationId: "getProtected",
        summary: "Get protected data",
        parameters: [
          {
            name: "id",
            in: "query",
            required: true,
            schema: { type: "string" },
          },
        ],
        responseSchema: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            data: { type: "string" },
          },
          required: ["ok", "data"],
        },
      },
    ],
  });
  app.get("/protected", charge, (_req, res) => {
    res.json({ ok: true, data: "paid" });
  });

  const originalFetch = global.fetch;
  const server = await listen(app).catch((error) => {
    if (error?.code === "EPERM") {
      t.skip("localhost listen is not permitted in this sandbox");
      return null;
    }
    throw error;
  });
  if (!server) return;

  const facilitatorCalls = [];
  const extensionResponses = Buffer.from(
    JSON.stringify({ bazaar: { status: "processing" } }),
  ).toString("base64");
  global.fetch = async (url, init) => {
    const target = String(url);
    if (target.startsWith(VALID_CONFIG.x402.facilitatorUrl)) {
      facilitatorCalls.push({
        url: target,
        body: init?.body ? JSON.parse(init.body) : undefined,
      });

      if (target.endsWith("/verify")) {
        return fakeFetchResponse({
          ok: true,
          json: { isValid: true },
          headers: { "extension-responses": extensionResponses },
        });
      }
      return fakeFetchResponse({
        ok: true,
        json: {
          success: true,
          transaction: `0x${"d".repeat(64)}`,
          network: VALID_CONFIG.x402.network,
          payer: "0x1111111111111111111111111111111111111111",
          amount: "20000",
          extensions: { example: { id: "buyer-visible" } },
        },
        headers: { "extension-responses": extensionResponses },
      });
    }
    return originalFetch(url, init);
  };

  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const discovery = await originalFetch(`${baseUrl}/openapi.json`);
    assert.equal(discovery.status, 200);
    const spec = await discovery.json();
    assert.equal(spec.paths["/protected"].get.operationId, "getProtected");
    assert.equal(spec.servers[0].url, baseUrl);

    const challenge = await originalFetch(`${baseUrl}/protected?id=abc`);
    assert.equal(challenge.status, 402);
    const paymentRequired = decodeBase64Json(challenge.headers.get("payment-required"));
    assert.equal(paymentRequired.accepts[0].amount, "20000");
    assert.equal(paymentRequired.accepts[0].payTo, VALID_CONFIG.x402.payTo);
    assert.equal(paymentRequired.accepts[0].resource, `${baseUrl}/protected`);
    assert.equal(paymentRequired.resource.serviceName, "E2E Test API");
    assert.deepEqual(paymentRequired.resource.tags, ["integration"]);
    assert.equal(paymentRequired.resource.iconUrl, "https://example.com/icon.png");
    assert.ok(challenge.headers.get("www-authenticate"));

    const paid = await originalFetch(`${baseUrl}/protected?id=abc`, {
      headers: { "Payment-Signature": makePaymentSignature() },
    });
    assert.equal(paid.status, 200);
    assert.deepEqual(await paid.json(), { ok: true, data: "paid" });
    assert.deepEqual(
      facilitatorCalls.map((call) => call.url),
      [
        `${VALID_CONFIG.x402.facilitatorUrl}/verify`,
        `${VALID_CONFIG.x402.facilitatorUrl}/settle`,
      ],
    );
    assert.equal(facilitatorCalls[0].body.paymentRequirements.amount, "20000");
    assert.deepEqual(facilitatorCalls[0].body.paymentPayload.resource, {
      url: `${baseUrl}/protected`,
      description: "Protected data",
      mimeType: "application/json",
      serviceName: "E2E Test API",
      tags: ["integration"],
      iconUrl: "https://example.com/icon.png",
    });
    assert.ok(facilitatorCalls[0].body.paymentPayload.extensions.bazaar);
    assertBazaarExtensionMatchesSchema(
      facilitatorCalls[0].body.paymentPayload.extensions.bazaar,
    );
    assert.deepEqual(facilitatorCalls[1].body.paymentPayload.resource, {
      url: `${baseUrl}/protected`,
      description: "Protected data",
      mimeType: "application/json",
      serviceName: "E2E Test API",
      tags: ["integration"],
      iconUrl: "https://example.com/icon.png",
    });
    assert.ok(facilitatorCalls[1].body.paymentPayload.extensions.bazaar);
    assertBazaarExtensionMatchesSchema(
      facilitatorCalls[1].body.paymentPayload.extensions.bazaar,
    );
    assert.equal(facilitatorCalls[1].body.paymentRequirements.payTo, VALID_CONFIG.x402.payTo);

    const receipt = decodeBase64Json(paid.headers.get("payment-response"));
    assert.equal(receipt.success, true);
    assert.equal(receipt.network, VALID_CONFIG.x402.network);
    assert.equal(receipt.txHash, `0x${"d".repeat(64)}`);
    assert.equal(receipt.transaction, receipt.txHash);
    assert.equal(receipt.amount, "20000");
    assert.equal(receipt.payer, "0x1111111111111111111111111111111111111111");
    assert.deepEqual(receipt.extensions, { example: { id: "buyer-visible" } });
    assert.equal(receipt.extensionResponses, undefined);
  } finally {
    global.fetch = originalFetch;
    await closeServer(server);
  }
});

test("x402 settlement is blocking by default", async () => {
  const dual = createDual402(VALID_CONFIG);
  const handler = dual.charge({ amount: "0.02", description: "Default settle" });

  let releaseSettle;
  let settleStarted;
  const settleStartedPromise = new Promise((resolve) => {
    settleStarted = resolve;
  });
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).endsWith("/verify")) {
      return fakeFetchResponse({ ok: true, json: { isValid: true } });
    }
    settleStarted();
    return new Promise((resolve) => {
      releaseSettle = () =>
        resolve(
          fakeFetchResponse({
            ok: true,
            json: { success: true, transaction: `0x${"b".repeat(64)}` },
          }),
        );
    });
  };

  try {
    const res = makeRes();
    let nextCalled = false;
    const promise = handler(
      makeReq({ headers: { "payment-signature": makePaymentSignature() } }),
      res,
      () => {
        nextCalled = true;
      },
    );

    await settleStartedPromise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(nextCalled, false, "next() must wait for settlement by default");

    releaseSettle();
    await promise;
    assert.equal(nextCalled, true);
    const receipt = decodeBase64Json(headerValue(res.headers, "payment-response"));
    assert.equal(receipt.txHash, `0x${"b".repeat(64)}`);
  } finally {
    global.fetch = originalFetch;
  }
});

test("x402 blocks declined, pending and unconfirmed settlements", async (t) => {
  const network = VALID_CONFIG.x402.network;
  const pendingTx = `0x${"d".repeat(64)}`;
  const declined = { success: false, errorReason: "insufficient_funds", transaction: "", network };
  const pending = { success: false, errorReason: "settlement_pending", transaction: pendingTx, network };
  const cases = [
    { name: "HTTP 200 with a declined settlement", status: 200, body: declined, expected: 402 },
    { name: "HTTP 400 with a pending settlement", status: 400, body: pending, expected: 402 },
    { name: "HTTP 200 with malformed JSON", status: 200, expected: 502 },
    { name: "HTTP 200 missing the settlement outcome", status: 200, body: { transaction: pendingTx }, expected: 502 },
    { name: "HTTP 200 with a success for a different network", status: 200, body: { success: true, transaction: pendingTx, network: "eip155:1" }, expected: 502 },
    { name: "unstructured facilitator error", status: 503, expected: 502 },
  ];
  for (const entry of cases) {
    await t.test(entry.name, async (t) => {
      const handler = createDual402(VALID_CONFIG).charge({ amount: "0.02" });
      t.mock.method(globalThis, "fetch", async (url) => {
        if (String(url).endsWith("/verify")) return Response.json({ isValid: true });
        return new Response(entry.body ? JSON.stringify(entry.body) : "unexpected response", { status: entry.status });
      });
      const res = makeRes();
      await handler(makeReq({ headers: { "payment-signature": makePaymentSignature() } }), res,
        () => assert.fail("protected handler must wait for confirmed settlement"));
      assert.equal(res.statusCode, entry.expected);
      const receipt = headerValue(res.headers, "payment-response");
      assert.equal(headerValue(res.headers, "payment-required"), undefined);
      if (entry.expected === 402) {
        const result = decodeBase64Json(receipt);
        assert.equal(result.success, false);
        assert.equal(result.errorReason, entry.body.errorReason);
        assert.equal(result.transaction, entry.body.transaction);
        assert.equal(result.network, network);
      } else {
        assert.equal(receipt, undefined);
      }
    });
  }
});

test("nonblocking x402 sends no settlement receipt from verification", async (t) => {
  const handler = createDual402(VALID_CONFIG).charge({ amount: "0.02", waitForSettle: false });
  const network = VALID_CONFIG.x402.network;
  const hash = `0x${"e".repeat(64)}`;
  const settlement = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async (url) => String(url).endsWith("/verify")
    ? Response.json({ isValid: true, txHash: hash })
    : settlement.promise);
  const res = makeRes();
  let served = false;
  try {
    await handler(makeReq({ headers: { "payment-signature": makePaymentSignature() } }), res,
      () => { served = true; });
    assert.equal(served, true);
    assert.equal(headerValue(res.headers, "payment-response"), undefined);
  } finally {
    settlement.resolve(Response.json({ success: true, transaction: hash, network }));
    await new Promise((resolve) => setImmediate(resolve));
  }
});

test("onVerify runs only after facilitator verification and before settlement", async () => {
  const events = [];
  const dual = createDual402({
    ...VALID_CONFIG,
    onVerify() {
      events.push("hook");
    },
  });
  const handler = dual.charge({ amount: "0.02" });

  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).endsWith("/verify")) {
      events.push("verify");
      return fakeFetchResponse({ ok: true, json: { isValid: true } });
    }
    events.push("settle");
    return fakeFetchResponse({
      ok: true,
      json: { success: true, transaction: `0x${"c".repeat(64)}` },
    });
  };

  try {
    await runHandler(
      handler,
      makeReq({ headers: { "payment-signature": makePaymentSignature() } }),
      makeRes(),
    );
    assert.deepEqual(events, ["verify", "hook", "settle"]);
  } finally {
    global.fetch = originalFetch;
  }
});

test("onVerify is read from config at request time", async () => {
  const events = [];
  const config = { ...VALID_CONFIG };
  const dual = createDual402(config);
  const handler = dual.charge({ amount: "0.02" });
  config.onVerify = () => {
    events.push("late-hook");
  };

  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).endsWith("/verify")) {
      return fakeFetchResponse({ ok: true, json: { isValid: true } });
    }
    return fakeFetchResponse({
      ok: true,
      json: { success: true, transaction: `0x${"c".repeat(64)}` },
    });
  };

  try {
    await runHandler(
      handler,
      makeReq({ headers: { "payment-signature": makePaymentSignature() } }),
      makeRes(),
    );
    assert.deepEqual(events, ["late-hook"]);
  } finally {
    global.fetch = originalFetch;
  }
});

test("local missing amount or payee fails closed before calling the facilitator", async () => {
  const dual = createDual402(VALID_CONFIG);
  const handler = dual.charge({ amount: "0.02", description: "Missing field test" });

  let fetchCalls = 0;
  const originalFetch = global.fetch;
  global.fetch = async () => {
    fetchCalls++;
    throw new Error("fetch should not have been called");
  };

  try {
    for (const paymentSignature of [
      makePaymentSignature({ includeAmount: false }),
      makePaymentSignature({ includePayee: false }),
    ]) {
      const res = makeRes();
      await runHandler(
        handler,
        makeReq({
          path: "/missing",
          originalUrl: "/missing",
          headers: { "payment-signature": paymentSignature },
        }),
        res,
      );
      assert.equal(res.statusCode, 402);
    }
    assert.equal(fetchCalls, 0);
  } finally {
    global.fetch = originalFetch;
  }
});

test("local payee mismatch fails closed before calling the facilitator", async () => {
  const dual = createDual402(VALID_CONFIG);
  const handler = dual.charge({ amount: "0.02", description: "Mismatch test" });

  let fetchCalls = 0;
  const originalFetch = global.fetch;
  global.fetch = async () => {
    fetchCalls++;
    throw new Error("fetch should not have been called");
  };

  try {
    const forgedSignature = Buffer.from(
      JSON.stringify({
        payload: {
          authorization: {
            from: "0x1111111111111111111111111111111111111111",
            to: "0x2222222222222222222222222222222222222222",
            value: "20000",
            nonce: "0x1234",
          },
          signature: "0xdeadbeef",
        },
      }),
    ).toString("base64");

    const res = makeRes();
    await runHandler(
      handler,
      makeReq({
        path: "/mismatch",
        originalUrl: "/mismatch",
        headers: { "payment-signature": forgedSignature },
      }),
      res,
    );

    assert.equal(fetchCalls, 0);
    assert.equal(res.statusCode, 402);
  } finally {
    global.fetch = originalFetch;
  }
});

test("local accepted network mismatch fails closed before calling the facilitator", async () => {
  const dual = createDual402(VALID_CONFIG);
  const handler = dual.charge({ amount: "0.02", description: "Network test" });

  let fetchCalls = 0;
  const originalFetch = global.fetch;
  global.fetch = async () => {
    fetchCalls++;
    throw new Error("fetch should not have been called");
  };

  try {
    const forgedSignature = Buffer.from(
      JSON.stringify({
        x402Version: 2,
        accepted: {
          scheme: "exact",
          network: "eip155:1",
          amount: "20000",
          asset: dual._x402Asset,
          payTo: VALID_CONFIG.x402.payTo,
          maxTimeoutSeconds: 300,
          extra: { name: "USD Coin", version: "2" },
        },
        payload: {
          authorization: {
            from: "0x1111111111111111111111111111111111111111",
            to: VALID_CONFIG.x402.payTo,
            value: "20000",
            nonce: "0x1234",
          },
          signature: "0xdeadbeef",
        },
      }),
    ).toString("base64");

    const res = makeRes();
    await runHandler(
      handler,
      makeReq({
        path: "/network-mismatch",
        originalUrl: "/network-mismatch",
        headers: { "payment-signature": forgedSignature },
      }),
      res,
    );

    assert.equal(fetchCalls, 0);
    assert.equal(res.statusCode, 402);
  } finally {
    global.fetch = originalFetch;
  }
});
