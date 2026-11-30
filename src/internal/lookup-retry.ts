import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import { Store } from "mppx";
import onHeaders from "on-headers";
import type { MppReplayStore } from "../store.js";
import type { ChargeOptions } from "../types.js";
import type { SettlementReceipt } from "./x402.js";

export const retryHeader = "Payment-Retry-Token";
const retryWindowMs = 5 * 60 * 1000;

export function createLookupRetry(
  options: ChargeOptions,
  store: MppReplayStore | undefined,
  secret: string,
  terms: readonly string[],
) {
  const scopeFor = options.retryOnFailure;
  if (scopeFor === undefined) return;
  if (typeof scopeFor !== "function" || !store || options.waitForSettle === false) {
    throw new Error("retryOnFailure requires a scope function, an explicit mpp.store and waitForSettle enabled");
  }
  const signingKey = createHmac("sha256", secret).update("dual402/x402/lookup-retry/v1").digest();

  function sign(binding: string, ticket: string, receipt: string): string {
    return createHmac("sha256", signingKey)
      .update(`${binding}.${ticket}.`).update(receipt).digest("base64url");
  }

  return {
    bind(req: Request, origin: string, signature: string): string | undefined {
      if (!signature) return;
      if (req.method === "GET") {
        if (req.get("transfer-encoding") || Number(req.get("content-length") ?? 0) !== 0) return;
      } else if (
        req.method !== "POST" ||
        !req.is(["application/json", "application/*+json"]) ||
        req.body === undefined
      ) {
        return;
      }
      const scope = scopeFor(req);
      if (typeof scope !== "string" || !scope.trim()) return;
      const request = [
        terms, origin, req.method, req.originalUrl, scope, signature,
        req.method === "POST" ? [req.get("content-type"), req.body] : null,
      ];
      return createHash("sha256").update(JSON.stringify(request)).digest("hex");
    },

    offer(res: Response, binding: string, receipt: string): void {
      onHeaders(res, () => {
        if (res.statusCode < 500 || res.statusCode > 599) return;
        const ticket = `v1.${Date.now() + retryWindowMs}`;
        res.setHeader("PAYMENT-RESPONSE", receipt);
        res.setHeader(retryHeader, `${ticket}.${sign(binding, ticket, receipt)}`);
        res.setHeader("Cache-Control", "no-store");
      });
    },

    async redeem(binding: string, token: string, receipt: string): Promise<boolean> {
      const match = /^v1\.(\d{13})\.([A-Za-z0-9_-]{43})$/.exec(token);
      if (!match) return false;
      const [, deadline, mac] = match;
      const expires = Number(deadline);
      if (expires <= Date.now()) return false;
      const expected = sign(binding, `v1.${deadline}`, receipt);
      if (!timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return false;

      // The MAC authenticates the exact receipt issued by this server before it is read or claimed.
      const { network, transaction }: SettlementReceipt = JSON.parse(
        Buffer.from(receipt, "base64").toString("utf8"),
      );
      const id = createHash("sha256").update(JSON.stringify([network, transaction])).digest("hex");
      return Store.tryClaim(store, `dual402:x402:lookup-retry:${id}`, expires);
    },
  };
}
