import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { parseShoppingEdit } from "./lineShoppingEdit.ts";

const REPORT = "買い物にサランラップ追加しておいて。\nあとジョアンといいビールは、消していいです";
Deno.test("combined shopping accepts both operations and keeps uncertain requests out of mutations", () => {
  assertEquals(parseShoppingEdit(REPORT), { add: ["サランラップ"], remove: ["ジョアンといいビール"] });
  assertEquals(parseShoppingEdit("買い物からジョアンといいビール消して"), { add: [], remove: ["ジョアンといいビール"] });
  assertEquals(parseShoppingEdit("サランラップを買い物に追加。あとジョアンを買い物リストから消して"), { add: ["サランラップ"], remove: ["ジョアン"] });
  assertEquals(parseShoppingEdit("買い物ではなくカレンダーの予定を消して"), null);
  assertEquals(parseShoppingEdit("牛乳を買い物に追加して"), null);
  for (const text of ["買い物からパンを消していい？", "買い物からパンを消してはだめ", "買い物から全部消して", "買い物からパン消して、あと麦茶買ったよ"]) {
    assertEquals(parseShoppingEdit(text), "clarify", text);
  }
});

Deno.test("LINE worker answers the production sentence with one combined receipt and reply", async () => {
  const environment = { SUPABASE_URL: "https://shopping-edit.example", SUPABASE_SERVICE_ROLE_KEY: "fixture", LINE_CHANNEL_ACCESS_TOKEN: "fixture", CRON_WORKER_TOKEN: "worker-fixture" };
  const originalEnvironment = Object.fromEntries(Object.keys(environment).map((key) => [key, Deno.env.get(key)]));
  for (const [key, value] of Object.entries(environment)) Deno.env.set(key, value);
  const serve = Object.getOwnPropertyDescriptor(Deno, "serve")!;
  const fetchBefore = globalThis.fetch;
  let handler: (request: Request) => Promise<Response>;
  Object.defineProperty(Deno, "serve", { configurable: true, value: (fn: typeof handler) => { handler = fn; } });
  const calls: Array<{ rpc: string; body: Record<string, unknown> }> = [];
  const replies: unknown[] = [];
  const unexpected: string[] = [];
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (url.hostname === "api.line.me") { replies.push(body); return Promise.resolve(Response.json({})); }
    if (url.pathname.endsWith("/shopping_items")) {
      assertEquals(url.searchParams.get("household_id"), "eq.household");
      return Promise.resolve(Response.json([
        { title: "ペーパータオル1箱", status: "wanted", assignee_id: null },
        { title: "サランラップ", status: "wanted", assignee_id: null },
      ]));
    }
    if (url.pathname.endsWith("/household_members")) return Promise.resolve(Response.json([]));
    const rpc = url.pathname.split("/rpc/")[1];
    calls.push({ rpc, body });
    switch (rpc) {
      case "server_tx_claim_webhook_inbox_batch": return Promise.resolve(Response.json([{
        id: "fixture-inbox", provider_event_id: "fixture-event", source_external_user_id: "fixture-line", attempts: 1, lease_token: "lease",
        payload: { type: "message", replyToken: "reply", message: { type: "text", text: REPORT } },
      }]));
      case "server_tx_resolve_line_actor": return Promise.resolve(Response.json({ user_id: "actor", household_id: "household" }));
      case "server_read_line_nursery_child_context":
      case "server_tx_line_request_context":
      case "server_tx_log_line_turn": return Promise.resolve(Response.json(null));
      case "server_tx_complete_webhook_inbox_item": return Promise.resolve(Response.json({ ok: true }));
      case "server_tx_edit_line_shopping_list": return Promise.resolve(Response.json({ status: "updated", added: ["サランラップ"], removed: ["ジョアン", "いいビール"] }));
      default: unexpected.push(url.toString()); return Promise.resolve(Response.json(null));
    }
  };
  try {
    await import("./index.ts");
    const run = () => handler(new Request("https://worker.example/process-line-inbox", { method: "POST", headers: { "X-Family-Ops-Worker-Token": environment.CRON_WORKER_TOKEN }, body: "{}" }));
    for (let i = 0; i < 2; i += 1) assertEquals(await (await run()).json(), { claimed: 1, succeeded: 1, failed: 0 });
    assertEquals(unexpected, []);
    const writes = calls.filter((call) => call.rpc === "server_tx_edit_line_shopping_list");
    assertEquals(writes.length, 2);
    assertEquals(writes[0], writes[1]);
    assertEquals(writes[0].body.p_add, ["サランラップ"]);
    assertEquals(writes[0].body.p_remove, ["ジョアンといいビール"]);
    assertEquals(replies.length, 2);
    assertStringIncludes(JSON.stringify(replies[0]), "追加しました\\n・サランラップ\\n\\nリストから外しました\\n・ジョアン\\n・いいビール");
    assertStringIncludes(JSON.stringify(replies[0]), "買い物リスト（2件）\\n・ペーパータオル1箱\\n・サランラップ");
  } finally {
    globalThis.fetch = fetchBefore;
    Object.defineProperty(Deno, "serve", serve);
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) Deno.env.delete(key); else Deno.env.set(key, value);
    }
  }
});
