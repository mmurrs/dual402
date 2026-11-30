import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { Challenge, Credential, Receipt } from "mppx";
import { Attribution } from "mppx/tempo";
import { encodeAbiParameters, encodeEventTopics } from "viem";
import { Abis } from "viem/tempo";

import { Store, createDual402 } from "../dist/express.js";

const pathUSD = "0x20c0000000000000000000000000000000000000";
const usdce = "0x20c000000000000000000000b9537d11c60e8b50";
const merchant = "0x2222222222222222222222222222222222222222";
const payer = "0x1111111111111111111111111111111111111111";
const realm = "api.example.test";
const txHash = `0x${"ab".repeat(32)}`;

function config(mpp) {
  return {
    mpp: { recipient: merchant, realm, secretKey: "a".repeat(64), currency: pathUSD, ...mpp },
    x402: { payTo: merchant, network: "eip155:84532", facilitatorUrl: "https://example.test" },
  };
}

async function serve(t, mpp) {
  const app = express();
  const dual = createDual402(config(mpp));
  app.get("/quote", dual.charge({ amount: "0.02", description: "One quote" }), (_req, res) => {
    res.json({ paid: true });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  return `http://127.0.0.1:${server.address().port}/quote`;
}

test("production requires an explicit Tempo replay store", () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    assert.throws(() => createDual402(config({})), /no `store` configured/);
    const { update, ...nonAtomicStore } = Store.memory();
    assert.throws(() => createDual402(config({ store: nonAtomicStore })), /atomic update/);
    assert.doesNotThrow(() => createDual402(config({ store: Store.memory() })));
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
});

test("Express advertises only the configured Tempo token on each network", async (t) => {
  for (const [currency, testnet, chainId] of [[usdce, undefined, 4217], [pathUSD, true, 42431]]) {
    const url = await serve(t, { currency, testnet, store: Store.memory() });
    const unpaid = await fetch(url);
    assert.equal(unpaid.status, 402);
    assert.ok(unpaid.headers.get("Payment-Required"));
    const offers = Challenge.fromResponseList(unpaid);
    assert.equal(offers.length, 1);
    const [offer] = offers;
    assert.equal(offer.method, "tempo");
    assert.equal(offer.intent, "charge");
    assert.equal(offer.realm, realm);
    assert.equal(offer.description, "One quote");
    assert.equal(offer.request.amount, "20000");
    assert.equal(offer.request.currency.toLowerCase(), currency);
    assert.equal(offer.request.recipient, merchant);
    assert.equal(offer.request.methodDetails.chainId, chainId);
  }
});

test("MPP returns a receipt for a confirmed transfer and rejects reuse across instances", async (t) => {
  const appFetch = globalThis.fetch;
  const mpp = { testnet: true, store: Store.memory() };
  const first = await serve(t, mpp);
  const second = await serve(t, mpp);
  const challenge = Challenge.fromResponse(await appFetch(first));
  const memo = Attribution.encode({ challengeId: challenge.id, serverId: realm });
  const authorization = Credential.serialize({ challenge, payload: { type: "hash", hash: txHash } });

  // Only receipt and transaction reads exist in this fixture. All RPC calls stay in-process.
  const rpcMethods = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(new URL(url).hostname, "rpc.moderato.tempo.xyz");
    const { id, method, params } = JSON.parse(options.body);
    rpcMethods.push(method);
    assert.deepEqual(params, [txHash]);
    let result = null;
    if (method === "eth_getTransactionReceipt") {
      result = {
        status: "0x1", transactionHash: txHash, from: payer, to: pathUSD,
        logs: [{
          address: pathUSD,
          data: encodeAbiParameters([{ type: "uint256" }], [20000n]),
          topics: encodeEventTopics({
            abi: Abis.tip20, eventName: "TransferWithMemo", args: { from: payer, to: merchant, memo },
          }),
          logIndex: "0x0",
        }],
      };
    } else {
      assert.equal(method, "eth_getTransactionByHash");
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });

  const paid = await appFetch(first, { headers: { authorization } });
  assert.equal(paid.status, 200);
  assert.deepEqual(await paid.json(), { paid: true });
  const receipt = Receipt.fromResponse(paid);
  assert.equal(receipt.status, "success");
  assert.equal(receipt.method, "tempo");
  assert.equal(receipt.reference, txHash);

  const replay = await appFetch(second, { headers: { authorization } });
  assert.equal(replay.status, 402);
  assert.equal(replay.headers.get("Payment-Receipt"), null);
  assert.ok(rpcMethods.includes("eth_getTransactionReceipt"));
});
