import type { LineQuickReplyAction } from "../_shared/lineMessaging.ts";
import type { CompletionContext } from "./lineCompletionReport.ts";
import { readShoppingListReply } from "./lineShoppingList.ts";

const LIST = "買い物(?:リスト)?";
const ADD = /(?:を|は)?[、,]?(?:追加(?:して(?:おいて|ください|下さい)?|しといて|をお願い(?:します)?)?|(?:入れて|足して)(?:おいて|ください|下さい)?)$/u;
const REMOVE = /(?:を|は)?[、,]?(?:(?:消して|外して|削除して)(?:も?いい(?:です|よ)?|おいて|ください|下さい)?|削除(?:でお願いします|をお願い(?:します)?)|(?:もう)?(?:いらない|要らない|不要)(?:です)?)$/u;
const LIST_CUE = new RegExp(`${LIST}(?:に|へ|から|の)`, "u");
const LIST_POSITION = new RegExp(`(?:を)?${LIST}(?:に|へ|から|の)`, "gu");
const LIST_REPLY: LineQuickReplyAction = { type: "message", label: "買い物リスト", text: "買い物リスト" };

type ShoppingEdit = { add: string[]; remove: string[] };

export function parseShoppingEdit(text: string): ShoppingEdit | "clarify" | null {
  const raw = text.normalize("NFKC").trim();
  // Only explicit shopping-list removals use this route. An add alone retains
  // the normal quick-add flow and its undo button.
  if (!LIST_CUE.test(raw) || !/(?:消して|削除|外して|いらない|要らない|不要)/u.test(raw)) return null;
  if (raw.length > 500 || /[?？「」『』]|(?:消して|削除して|外して)(?:は|も)?(?:だめ|駄目)|(?:しない|なくていい|ないで)/u.test(raw)) return "clarify";
  const edit: ShoppingEdit = { add: [], remove: [] };
  const clauses = raw.split(/[。!！\n]+|[、,](?=(?:それと|あと|それから))/u).map((clause) => clause.trim()).filter(Boolean);
  for (const clause of clauses) {
    const value = clause.replace(/^(?:それと|あと|それから)[、,\s]*/u, "");
    const add = value.match(ADD);
    const remove = value.match(REMOVE);
    const verb = add ?? remove;
    if (!verb || verb.index === undefined) return "clarify";
    const name = value.slice(0, verb.index).replace(LIST_POSITION, "").trim();
    if (!name || name.length > 120 || /(?:追加|消して|削除|外して|いらない|不要|買った|買って)/u.test(name)
      || /^(?:全部|すべて|全て|これ|それ)$/u.test(name)) return "clarify";
    if (add) edit.add.push(name);
    else edit.remove.push(name);
  }
  if (edit.remove.length === 0 || edit.add.length > 10 || edit.remove.length > 10) return "clarify";
  return { add: [...new Set(edit.add)], remove: [...new Set(edit.remove)] };
}

export async function handleShoppingEdit(ctx: CompletionContext, edit: ShoppingEdit | "clarify"): Promise<void> {
  if (edit === "clarify") {
    await ctx.reply("買い物リストで追加・削除する品を確認したいです。「牛乳を買い物に追加。あとパンは消して」のように送ってください。", [LIST_REPLY]);
    return;
  }
  const { data, error } = await ctx.client.rpc("server_tx_edit_line_shopping_list", {
    p_actor_id: ctx.actorId,
    p_operation_id: await ctx.operationId("line-shopping-list-edit", ctx.eventId),
    p_add: edit.add,
    p_remove: edit.remove,
  });
  if (error || !data || !["needs_item", "updated"].includes(data.status)) {
    await ctx.reply("買い物リストの更新結果を確認できませんでした。リストを開いて確認してください。", [LIST_REPLY]);
  } else if (data.status === "needs_item") {
    await ctx.reply(`「${data.unresolved.join("」「")}」をリストで特定できませんでした。今回は変更していません。`, [LIST_REPLY]);
  } else if (data.status === "updated") {
    const lines = [data.added.length ? `追加しました\n${data.added.map((title: string) => `・${title}`).join("\n")}` : "",
      `リストから外しました\n${data.removed.map((title: string) => `・${title}`).join("\n")}`];
    const list = await readShoppingListReply(ctx, "any").catch(() => null);
    await ctx.reply([...lines, list].filter(Boolean).join("\n\n"), [LIST_REPLY]);
  }
}
