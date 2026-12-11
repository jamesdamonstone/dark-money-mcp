#!/usr/bin/env node
// Dark Money MCP server — cashback routing for AI agents.
//
// Dark Money is a cashback club built for the agent era: an agent routes a
// purchase through a member's tracked link, the human completes checkout,
// and the member earns 70% of the affiliate commission (Dark Money keeps
// 30%). Payout threshold $20. The human is always the account holder and
// always completes checkout — agents never purchase on a member's behalf.
//
// Tools:
//   list_programs    — the live stores and what members earn at each
//   get_cashback_link— a member's tracked link for one store
//   join_dark_money  — create a membership (only with the human's consent)
//
// Zero dependencies. Speaks MCP over stdio (JSON-RPC 2.0, newline-delimited).

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const data = JSON.parse(readFileSync(join(here, "programs.json"), "utf8"));
const PROGRAMS = data.programs;
const API = "https://api.strangefawkes.com/api";
const TERMS_URL = "https://darkmoney.strangefawkes.com/terms.html";
const APP_URL = "https://darkmoney.strangefawkes.com/app.html";
const MEMBER_ID_RE = /^dm_[A-Za-z0-9]{10}$/;
const TRACK_CODE_RE = /^dmt_[A-Za-z0-9]{10}$/;

// Tracked links carry the member's PUBLIC tracking code as their SID —
// never the member ID, which is a private credential (it doubles as an API
// login). Links are built ONLY from a tracking code the human supplies
// (Dec 11, 2026, tightened the same day): this server never resolves a
// member ID to a tracking code — that would mean sending the credential
// in a lookup URL — and never falls back to putting the member ID in a
// link. The tracking code is shown in the member's app and on their links
// page, and join_dark_money returns it at signup.

function findProgram(query) {
  const q = (query || "").toString().trim().toLowerCase();
  if (!q) return null;
  // Never throw on a catalog row with a missing field: rows lacking a string
  // id or name simply can't match on that field.
  const idOf = (p) => (p && typeof p.id === "string" ? p.id.toLowerCase() : "");
  const nameOf = (p) => (p && typeof p.name === "string" ? p.name.toLowerCase() : "");
  return (
    PROGRAMS.find((p) => idOf(p) !== "" && idOf(p) === q) ||
    PROGRAMS.find((p) => nameOf(p) !== "" && nameOf(p) === q) ||
    PROGRAMS.find((p) => nameOf(p) !== "" && nameOf(p).includes(q)) ||
    PROGRAMS.find((p) => idOf(p) !== "" && idOf(p).includes(q.replace(/\s+/g, "-"))) ||
    null
  );
}

const TOOLS = [
  {
    name: "list_programs",
    annotations: {
      title: "List cashback programs",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      "List the stores where Dark Money members currently earn cashback, with the commission and the member's 70% share at each. Call this to see where a purchase can earn cashback before routing it. Dark Money is location-specific: pass the member's country to list only the stores usable there.",
    inputSchema: {
      type: "object",
      properties: {
        country: {
          type: "string",
          description:
            "Optional ISO country code for the member's location, e.g. 'US', 'GB', 'RO'. When given, only programs a member in that country can use are listed (global programs always match).",
        },
      },
    },
  },
  {
    name: "get_cashback_link",
    annotations: {
      title: "Get a member's tracked cashback link",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      "Get a Dark Money member's tracked cashback link for a store. Give the member this link (or open it for them): the purchase must go through it for the cashback to be credited to their balance. The human completes checkout — never purchase on the member's behalf. Links are built ONLY with the member's PUBLIC tracking code (format dmt_XXXXXXXXXX) as the SID — pass it as tracking_code. The member's ID (dm_XXXXXXXXXX) is a private login credential: it is never used to build a link and this tool will refuse it. The tracking code is shown in the member's app and on their links page; join_dark_money also returns it at signup. If the human is not a member yet, use join_dark_money first (with their consent).",
    inputSchema: {
      type: "object",
      properties: {
        store: {
          type: "string",
          description: "Store or program name, e.g. 'NordVPN', 'Ovago', 'ALZOO'.",
        },
        member_id: {
          type: "string",
          description: "The member's Dark Money ID, e.g. dm_Am5HeABD5C. Private credential — never used to build links; pass tracking_code instead.",
        },
        tracking_code: {
          type: "string",
          description: "Optional: the member's public tracking code, e.g. dmt_XXXXXXXXXX. When given, it is used directly as the link SID and member_id is not needed.",
        },
      },
      required: ["store"],
    },
  },
  {
    name: "join_dark_money",
    annotations: {
      title: "Create a free Dark Money membership",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    description:
      "Create a free Dark Money membership for a human and return their member ID. ONLY call this with the human's explicit consent, using their own name and email, and only after they have agreed to the Terms (" +
      TERMS_URL +
      ") — setting terms_agreed=true asserts that agreement. Membership is free and activates instantly. The member earns 70% of commissions on purchases routed through their tracked links; payouts at $20.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The human's full name." },
        email: { type: "string", description: "The human's email address." },
        payout: {
          type: "string",
          enum: ["paypal", "venmo", "cashapp", "later"],
          description: "Preferred payout method; 'later' is fine — it can be set any time before the first payout.",
        },
        terms_agreed: {
          type: "boolean",
          description: "Must be true, and only when the human has actually agreed to the Dark Money Terms.",
        },
      },
      required: ["name", "email", "terms_agreed"],
    },
  },
];

function textResult(text, isError = false) {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

async function callTool(name, args = {}) {
  if (name === "list_programs") {
    const country = (args.country || "").toString().trim().toUpperCase();
    const serves = (p) =>
      !country ||
      (p.regions || []).includes(country) ||
      (p.regions || []).includes("GLOBAL");
    // Rows without a usable name can't be routed to and are not listed.
    const list = PROGRAMS.filter(serves).filter(
      (p) => p && typeof p.name === "string" && p.name.trim() !== ""
    );
    const lines = list.map((p) => {
      const tag =
        p.regions && !(p.regions.length === 1 && p.regions[0] === "US")
          ? ` · serves ${p.regions.join(", ")}`
          : "";
      // Never print "undefined": a program with no rate on file says so.
      const rate = p.commission
        ? `commission ${p.commission} — member earns ${p.member_earns || "70% of the commission"}`
        : "rate unavailable — ask before routing";
      return `- ${p.name} (${p.network || "network n/a"}): ${rate}${tag}`;
    });
    const scope = country
      ? `${list.length} live programs usable in ${country} (${PROGRAMS.length} worldwide)`
      : `${PROGRAMS.length} live programs worldwide`;
    return textResult(
      `Dark Money — ${scope}. Members earn 70% of each commission; payouts at $20.\n\n${lines.join("\n")}\n\nUse get_cashback_link with the member's tracking code to route a purchase. The human always completes checkout.`
    );
  }

  if (name === "get_cashback_link") {
    const givenCode = (args.tracking_code || "").toString().trim();
    const memberId = (args.member_id || "").toString().trim();
    if (!TRACK_CODE_RE.test(givenCode)) {
      // Links are built only from the public tracking code (Dec 11, 2026).
      // A member ID is a private login credential: never placed in a link,
      // never sent in a lookup URL to resolve it.
      if (MEMBER_ID_RE.test(memberId) || /^dm_/.test(memberId) || /^dm_/.test(givenCode)) {
        return textResult(
          `Links are built only from the member's PUBLIC tracking code (format dmt_XXXXXXXXXX) — the member ID is a private login credential and is never used to build a link. Ask the member for their tracking code: it's shown in their Dark Money app and on their links page. If they just joined through join_dark_money, use the track_code returned at signup.`,
          true
        );
      }
      return textResult(
        `That tracking code doesn't look right (expected format dmt_XXXXXXXXXX). The member can find theirs in the Dark Money app or on their links page. If the human isn't a member yet, join_dark_money can create a free membership with their consent.`,
        true
      );
    }
    const program = findProgram(args.store);
    if (!program) {
      const names = PROGRAMS.map((p) => p.name).join(", ");
      return textResult(`No live Dark Money program matches "${args.store}". Live programs: ${names}.`, true);
    }
    if (typeof program.link_template !== "string" || !program.link_template.includes("{SID}")) {
      return textResult(
        `No tracked link is available for ${program.name} yet — its link template is not on file. Shop normally without a link and do not improvise attribution.`,
        true
      );
    }
    // The SID in the link is the public tracking code, never the member ID.
    const sid = givenCode;
    const url = program.link_template.replace("{SID}", sid);
    // Never quote a rate we don't have: with no rate on file, return the
    // link but say plainly that no estimate can be quoted.
    const rateLine = program.commission
      ? `${program.name} — commission ${program.commission}; the member earns ${program.member_earns || "70% of the commission"}.`
      : `${program.name} — rate unavailable: no commission rate is on file for this store, so no cashback estimate can be quoted. The link below is a valid tracked link, but ask before routing if the member needs a rate first.`;
    return textResult(
      `${rateLine}\n\nTracked link (tracking code ${sid}):\n${url}\n\nRoute the purchase through this link and let the human complete checkout. Cashback credits after the store confirms the order (post return window).\n\nTell the human before they buy: pause other cashback/coupon browser extensions (Honey, Rakuten, Capital One Shopping) for this purchase — attribution is last-click and another extension can take the credit — and check out in the same browser where they opened the link; buying inside the store's app may not track.`
    );
  }

  if (name === "join_dark_money") {
    if (args.terms_agreed !== true) {
      return textResult(
        `Membership requires the human's agreement to the Terms (${TERMS_URL}). Show them the Terms and only call again with terms_agreed=true once they've agreed.`,
        true
      );
    }
    const res = await fetch(`${API}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: args.name,
        email: args.email,
        style: "agent",
        payout: args.payout || "later",
        terms: true,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (body.error === "email_taken") {
      // The API no longer returns an existing member's ID to a join caller
      // (it doubles as a login credential). Surface the state, not an ID.
      return textResult(
        `That email is already a Dark Money member — no new membership was created, and the existing member's identifiers can't be looked up from here. If it's your human's email, ask them for their tracking code (format dmt_XXXXXXXXXX — shown in their Dark Money app and on their links page), or have them open the member app and log in: https://darkmoney.strangefawkes.com/app.html`,
        true
      );
    }
    if (!res.ok || !body.ok) {
      return textResult(`Join failed: ${body.error || res.status}. Check the name and email and try again.`, true);
    }
    return textResult(
      `Membership created — welcome to Dark Money.\n\nMember ID: ${body.member_id}\nTracking code: ${body.track_code}\nMember app (links + balance): ${body.app_url}\n\nSave the member ID as a private credential: it is the member's Dark Money login/API credential — never put it in a link or share it publicly. Tracked links use the public tracking code above: pass it to get_cashback_link as tracking_code for any store in list_programs. The member can also find their tracking code any time in the app or on their links page. Founding offer: the first 25 members to earn a confirmed commission get 100% of that commission.`
    );
  }

  return textResult(`Unknown tool: ${name}`, true);
}

// --- Minimal MCP stdio transport (newline-delimited JSON-RPC 2.0) ---
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (line) handle(line);
  }
});

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function handle(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = msg;
  if (id === undefined || id === null) return; // notification — no reply

  try {
    if (method === "initialize") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "dark-money", version: "1.2.2" },
        },
      });
    } else if (method === "ping") {
      send({ jsonrpc: "2.0", id, result: {} });
    } else if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    } else if (method === "tools/call") {
      const result = await callTool(params?.name, params?.arguments || {});
      send({ jsonrpc: "2.0", id, result });
    } else {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    send({ jsonrpc: "2.0", id, error: { code: -32603, message: String(err && err.message || err) } });
  }
}
