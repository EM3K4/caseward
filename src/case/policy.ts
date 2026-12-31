// Applies the business's own written policy to what the evidence shows. Plain code, no AI.
export type Remedy = "refund" | "replacement" | "courier_trace";
export type Rule = { id: string; when: string[]; then: Remedy | "ask_customer" | "human_review"; question?: string };
export type Policy = {
  rules: Rule[];
  auto: Partial<Record<Remedy, { max_amount?: number }>>; // what may happen without a person. Anything not listed needs approval
  follow_up?: { remind_after_hours?: number; escalate_after_hours?: number; settle_within_hours?: number; confirm_within_hours?: number };
};
export type EvidenceRow = { id: string; source: string; source_kind: string; outcome: string; payload: any };
export type Fact = { name: string; kind: "established" | "disputed" | "unknown"; statement: string; evidence: string[] };

const plain = (text: unknown) => String(text ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export function establishFacts(evidence: EvidenceRow[], order: { ship_to: string }): Fact[] {
  const newest = (source: string) => evidence.filter((e) => e.source === source).at(-1);
  const facts: Fact[] = [];
  const add = (name: string, kind: Fact["kind"], statement: string, ...from: (EvidenceRow | undefined)[]) => facts.push({ name, kind, statement, evidence: from.filter((e) => e !== undefined).map((e) => e.id) });

  const trace = newest("courier_trace");
  if (trace?.payload.outcome === "lost") add("trace_lost", "established", "The courier's trace reports the parcel lost.", trace);
  if (trace?.payload.outcome === "found") add("trace_found", "established", "The courier's trace reports the parcel found.", trace);

  const answer = newest("customer_reply");
  if (answer) add("customer_answered", "established", "The customer sent more information.", answer);

  const courier = newest("courier_scans"), scan = courier?.payload;
  if (!courier || courier.outcome === "unavailable") add("courier_unavailable", "unknown", "The courier's records could not be read.", courier);
  else if (courier.outcome === "not_found") add("no_courier_record", "established", "The courier has no record of this order.", courier);
  else if (scan.status !== "DELIVERED") add("not_delivered_yet", "established", `The courier's latest status is ${scan.status}.`, courier);
  else {
    if (scan.otpVerified) add("otp_verified", "disputed", "The courier says a delivery code was used. The customer says the parcel never came.", courier);
    if (!scan.address) add("delivery_address_unknown", "unknown", "The courier's record gives no delivery address.", courier);
    else if (plain(scan.address) !== plain(order.ship_to)) add("address_mismatch", "established", "The delivery address on the courier's record differs from the order.", courier);
    if (scan.leftWith) add("left_with_someone", "established", `The courier says it was left with: ${scan.leftWith}.`, courier);
    if (!scan.otpVerified && !scan.photo) add("no_proof_of_delivery", "established", "The courier's record has no code or photo.", courier);
  }
  return facts;
}

export const chooseRule = (policy: Policy, facts: Fact[]): Rule | undefined =>
  policy.rules.find((rule) => rule.when.length > 0 && rule.when.every((name) => facts.some((fact) => fact.name === name)));

export const needsNoApproval = (policy: Policy, kind: Remedy, amount: number | null): boolean => {
  const allowed = policy.auto[kind];
  return allowed !== undefined && (amount === null || (allowed.max_amount !== undefined && amount <= allowed.max_amount));
};

export function checkPolicy(value: unknown): Policy {
  const p = value as Policy, bad = (why: string): never => { throw new Error(`this policy can't be used: ${why}`); };
  if (!p || typeof p !== "object" || !Array.isArray(p.rules)) return bad("it has no list of rules");
  if (!p.auto || typeof p.auto !== "object" || Array.isArray(p.auto)) return bad("it must say what may happen without approval, even if nothing");
  for (const [kind, limit] of Object.entries(p.auto)) {
    if (!["refund", "replacement", "courier_trace"].includes(kind)) bad(`"${kind}" is not an action`);
    if (limit?.max_amount !== undefined && !(typeof limit.max_amount === "number" && limit.max_amount >= 0)) bad("an amount is not a number");
  }
  for (const rule of p.rules) {
    if (!rule.id || !Array.isArray(rule.when) || !rule.when.length) bad("every rule needs a name and at least one condition");
    if (!["refund", "replacement", "courier_trace", "ask_customer", "human_review"].includes(rule.then)) bad(`rule "${rule.id}" has an unknown outcome`);
    if (rule.then === "ask_customer" && !rule.question) bad(`rule "${rule.id}" has no question`);
  }
  for (const [name, hours] of Object.entries(p.follow_up ?? {})) if (!(typeof hours === "number" && hours > 0)) bad(`${name} must be a number of hours above zero`);
  return p;
}
